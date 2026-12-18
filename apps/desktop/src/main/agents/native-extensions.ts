import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, symlink } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildAugmentedEnv } from '@tboat/connector'
import type { ExtensionItem, ExtensionList, ExtensionRequest } from '../../shared/native-extensions.js'
import type { SpacePaths } from '../spaces/manager.js'
import { getMainLocale } from '../i18n.js'
import { JsonRpcStdioClient } from './jsonrpc-stdio.js'

interface NativeContext {
  paths: SpacePaths
  command: string
  extraEnv: Record<string, string>
  openOAuth: (url: string) => Promise<void>
}

const execute = promisify(execFile)
const message = (cn: string, en: string) => getMainLocale().startsWith('zh') ? cn : en
const invalid = () => new Error(message('请检查名称和参数。', 'Check the name and arguments.'))

// agy acp accepts --gemini-dir. Its mcp and plugin subcommands only understand
// HOME/.gemini. Keep that alias inside this account and verify its destination.
async function agyHome(gemini: string) {
  const home = path.dirname(gemini)
  const alias = path.join(home, '.gemini')
  await mkdir(gemini, { recursive: true })
  try {
    await symlink(gemini, alias, 'dir')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
  if (await realpath(alias) !== await realpath(gemini)) throw invalid()
  return home
}

const INTERNAL_MCP_NAME_RE =
  /^(?:tboat|tboat[-_]browser|tboat[-_]computer|tboat[-_]workbench|tboat[-_]memory|tboat[-_]skill|tboat[-_]board|tboat[-_]subagent)$/i

async function readAgyServers(dir: string): Promise<ExtensionItem[]> {
  let raw: string
  try {
    raw = await readFile(path.join(dir, 'config', 'mcp_config.json'), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const trimmed = raw.trim()
  if (!trimmed) return []
  const config = JSON.parse(trimmed) as { mcpServers?: Record<string, { disabled?: boolean; command?: string }> }
  return Object.entries(config.mcpServers ?? {})
    .filter(([name]) => !INTERNAL_MCP_NAME_RE.test(name))
    .map(([name, server]) => ({
      name, enabled: !server.disabled, transport: server.command ? 'stdio' : 'http'
    }))
}

async function updateCodex(
  ctx: NativeContext, env: NodeJS.ProcessEnv, input: Exclude<ExtensionRequest, { action: 'list' }>
) {
  let finish!: (ok: boolean) => void
  const done = new Promise<boolean>(resolve => { finish = resolve })
  const client = new JsonRpcStdioClient({
    command: ctx.command,
    args: ['app-server'],
    cwd: ctx.paths.scratchDir,
    env,
    onNotification: ({ method, params }) => {
      if (method !== 'mcpServer/oauthLogin/completed') return
      const event = params as { name: string; success: boolean }
      if (event.name === input.name) finish(event.success)
    },
    onExit: () => finish(false)
  })
  let timer: NodeJS.Timeout | undefined
  try {
    await client.request('initialize', { clientInfo: { name: 'tboat', version: '0.1.0' } }, 15_000)
    client.notify('initialized')
    if (input.action === 'login') {
      const { authorizationUrl } = await client.request<{ authorizationUrl: string }>(
        'mcpServer/oauth/login', { name: input.name, timeoutSecs: 180 }
      )
      const url = new URL(authorizationUrl)
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw invalid()
      timer = setTimeout(() => finish(false), 180_000)
      await ctx.openOAuth(url.href)
      if (!await done) throw invalid()
    } else {
      const section = input.kind === 'mcp' ? 'mcp_servers' : 'plugins'
      const result = await client.request<{ status: string }>('config/value/write', {
        keyPath: section + '.' + JSON.stringify(input.name) + '.enabled',
        value: input.action === 'enable',
        mergeStrategy: 'replace'
      })
      if (result.status !== 'ok') throw invalid()
    }
  } finally {
    if (timer) clearTimeout(timer)
    await client.dispose()
  }
}

export async function manageExtensions(ctx: NativeContext, input: ExtensionRequest): Promise<ExtensionList> {
  const { paths } = ctx
  const codex = input.agent === 'codex'
  if (!['codex', 'antigravity'].includes(input.agent) || !['mcp', 'plugin'].includes(input.kind)) throw invalid()
  const mcp = input.kind === 'mcp'
  const home = codex ? paths.codexHomeDir : paths.agyGeminiDir
  const root = await realpath(paths.agentRuntimeDir)
  const accountHome = await realpath(home)
  if (accountHome !== path.join(root, path.relative(paths.agentRuntimeDir, home))) throw invalid()
  const scope = createHash('sha256').update(home).digest('hex')
  if (input.action !== 'list' && input.scope !== scope) {
    throw new Error(message('账号或空间已切换，请刷新列表。', 'Account or space changed. Reload this list.'))
  }
  const useAgyCli = !codex && (!mcp || input.action !== 'list')
  const env = buildAugmentedEnv({
    ...ctx.extraEnv,
    ...(codex ? { CODEX_HOME: home } : useAgyCli ? { HOME: await agyHome(home), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {})
  })
  const cli = async (args: string[]) => {
    const { stdout } = await execute(ctx.command, [input.kind, ...args], {
      cwd: paths.scratchDir, env, timeout: 90_000, maxBuffer: 8 * 1024 * 1024
    })
    return stdout
  }
  const list = async (): Promise<ExtensionItem[]> => {
    if (!codex && mcp) return readAgyServers(home)
    const result = JSON.parse(await cli(['list', '--json']))
    if (mcp) {
      return result.map((server: {name: string; enabled: boolean; transport?: { type: string }; auth_status?: string}) => ({
        name: server.name, enabled: server.enabled !== false, transport: server.transport?.type === 'stdio' ? 'stdio' : 'http',
        auth: server.auth_status
      }))
    }
    const plugins: { name: string; pluginId?: string; enabled?: boolean; disabled?: boolean }[] =
      codex ? result.installed : result
    return plugins.map(plugin => ({
      name: codex ? plugin.pluginId! : plugin.name,
      enabled: plugin.enabled ?? !plugin.disabled
    })).filter(item => typeof item.name === 'string' && !!item.name)
  }

  if (input.action !== 'list') {
    const { action, name } = input
    if (!/^[\w][\w.-]*(?:@[\w.-]+)?$/.test(name) || (mcp && INTERNAL_MCP_NAME_RE.test(name))) throw invalid()
    const existing = (await list()).find(item => item.name === name)
    if (action === 'add') {
      if (existing) throw new Error(message('同名配置已存在。', 'This entry already exists.'))
      if (mcp) {
        const target = input.target?.trim()
        if (!target || target.startsWith('-')) throw invalid()
        if (input.transport === 'http') {
          if (!URL.canParse(target)) throw invalid()
          const url = new URL(target)
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw invalid()
          await cli(codex ? ['add', name, '--url', target] : ['add', '--type', 'http', name, target])
        } else if (input.transport === 'stdio') {
          await cli(['add', name, '--', target, ...(input.args ?? [])])
        } else throw invalid()
      } else {
        await cli([codex ? 'add' : 'install', name])
      }
    } else {
      if (!existing) throw invalid()
      if (action === 'remove') await cli([mcp || codex ? 'remove' : 'uninstall', name])
      else if (action === 'enable' || action === 'disable') {
        if (codex) await updateCodex(ctx, env, input)
        else await cli([action, name])
      } else if (codex && mcp && existing.transport === 'http' && action === 'login') {
        await updateCodex(ctx, env, input)
      } else if (codex && mcp && action === 'logout') await cli(['logout', name])
      else throw invalid()
    }
  }
  return { scope, items: await list() }
}
