import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildAugmentedPath } from '@tboat/connector'
import type { AppSettings, CodexUpdateInfo, CodexUpdateState } from '../../shared/types.js'
import { parseVersionString, type ProviderManager } from './providers.js'

const run = promisify(execFile)
const stableVersion = /^\d+\.\d+\.\d+$/

function newer(candidate: string, current: string): boolean {
  return stableVersion.test(candidate) && stableVersion.test(current) &&
    candidate.localeCompare(current, 'en', { numeric: true }) > 0
}

// Keep npm outside the project directory and resolve it in the detected toolchain.
function executionOptions(binaryPath: string) {
  const searchPath = [path.dirname(binaryPath), buildAugmentedPath()].join(path.delimiter)
  return {
    cwd: os.homedir(),
    env: { ...process.env, PATH: searchPath },
    windowsHide: true,
    timeout: 5000
  }
}

async function versionOf(binaryPath: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await run(binaryPath, ['--version'], executionOptions(binaryPath))
    return parseVersionString(`${stdout}\n${stderr}`)
  } catch {
    return null
  }
}

// A bundled CLI belongs to its desktop app. Offer it as a path, never as an npm target.
async function bundledBinaries() {
  if (process.platform !== 'darwin') return []
  const paths = ['/Applications', path.join(os.homedir(), 'Applications')].flatMap((dir) => [
    path.join(dir, 'ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
    path.join(dir, 'Codex.app/Contents/Resources/codex')
  ])
  const results = await Promise.all(paths.map(async (binaryPath) => {
    const version = await versionOf(binaryPath)
    return version ? { binaryPath, version } : null
  }))
  return results.filter((entry) => entry !== null)
}

// Only manage a global npm executable if its actual target, package metadata and
// npm prefix agree. Other managers, npm links and Windows shims remain external.
async function npmPrefix(binaryPath: string, currentVersion: string): Promise<string | null> {
  if (process.platform === 'win32' || path.basename(binaryPath) !== 'codex') return null
  try {
    const bin = await realpath(path.dirname(binaryPath))
    const prefix = path.dirname(bin)
    const pkg = path.join(prefix, 'lib/node_modules/@openai/codex')
    if (bin !== path.join(prefix, 'bin') ||
        await realpath(binaryPath) !== path.join(pkg, 'bin/codex.js')) return null
    const manifest = JSON.parse(await readFile(path.join(pkg, 'package.json'), 'utf8'))
    if (manifest.name !== '@openai/codex' || manifest.version !== currentVersion) return null
    const { stdout } = await run('npm', ['prefix', '--global'], executionOptions(binaryPath))
    return await realpath(stdout.trim()) === prefix ? prefix : null
  } catch {
    return null
  }
}

async function inspect(binaryPath: string | null, customPath: boolean) {
  const [currentVersion, bundles] = await Promise.all([
    binaryPath ? versionOf(binaryPath) : null,
    bundledBinaries()
  ])
  const info: CodexUpdateInfo = {
    binaryPath,
    currentVersion,
    source: binaryPath ? 'external' : 'missing',
    latestVersion: null,
    canUpdate: false,
    updateAvailable: false,
    bundled: null,
    checkedAt: new Date().toISOString()
  }
  if (!binaryPath) return { info, prefix: null }
  const bundled = bundles.some((entry) => entry.binaryPath === binaryPath)
  if (bundled) info.source = 'bundled'
  else if (customPath || process.env.TBOAT_CODEX_BIN?.trim()) info.source = 'custom'
  if (!currentVersion || !stableVersion.test(currentVersion)) {
    info.error = 'version'
    return { info, prefix: null }
  }
  for (const entry of bundles) {
    if (newer(entry.version, info.bundled?.version ?? currentVersion)) info.bundled = entry
  }
  if (info.source !== 'external') return { info, prefix: null }

  const prefix = await npmPrefix(binaryPath, currentVersion)
  if (!prefix) return { info, prefix: null }
  info.source = 'npm'
  try {
    for (const dir of ['bin', 'lib/node_modules', 'lib/node_modules/@openai']) {
      await access(path.join(prefix, dir), constants.W_OK)
    }
  } catch {
    info.error = 'permission'
    return { info, prefix: null }
  }
  info.canUpdate = true
  try {
    const { stdout } = await run('npm', [
      'view', '@openai/codex@latest', 'version', '--json',
      '--prefer-online', '--fetch-retries=0', '--fetch-timeout=12000'
    ], { ...executionOptions(binaryPath), timeout: 15000 })
    const latest: unknown = JSON.parse(stdout)
    if (typeof latest !== 'string' || !stableVersion.test(latest)) throw new Error('registry')
    info.latestVersion = latest
    info.updateAvailable = newer(latest, currentVersion)
  } catch {
    info.error = 'registry'
  }
  return { info, prefix }
}

async function updateCodex(binaryPath: string, prefix: string, expectedVersion: string): Promise<string> {
  try {
    await run('npm', [
      'install', '--global', '--prefix', prefix, `@openai/codex@${expectedVersion}`,
      '--ignore-scripts', '--no-audit', '--no-fund', '--include=optional', '--fetch-retries=0'
    ], { ...executionOptions(binaryPath), timeout: 120_000 })
  } catch {
    // npm diagnostics may include local paths, private registries or credentials.
    throw new Error('install')
  }
  const installed = await versionOf(binaryPath)
  if (installed !== expectedVersion) throw new Error('verify')
  return installed
}

const CHECK_INTERVAL = 6 * 60 * 60 * 1000

/** The main process owns scheduling so closing Settings cannot stop or duplicate an update. */
export class CodexUpdates {
  private state: CodexUpdateState = { phase: 'idle', info: null }
  private timer?: NodeJS.Timeout
  private pending?: Promise<CodexUpdateState>
  private stopped = false

  constructor(private readonly options: {
    providers: ProviderManager
    settings: () => AppSettings
    busy: () => boolean
    installed: () => void
    notify: (state: CodexUpdateState) => void
  }) {}

  getState(): CodexUpdateState {
    return this.state
  }

  private publish(state: CodexUpdateState) {
    this.state = state
    this.options.notify(state)
    return state
  }

  schedule(delay = CHECK_INTERVAL): void {
    clearTimeout(this.timer)
    if (this.stopped || !this.options.settings().enabledAgents.codex) return
    this.timer = setTimeout(() => void this.check(), delay)
    this.timer.unref()
  }

  async stop() {
    this.stopped = true
    clearTimeout(this.timer)
    if (this.state.phase === 'updating') await this.pending
  }

  check(expectedVersion?: string): Promise<CodexUpdateState> {
    if (this.pending) return this.pending
    this.pending = this.run(expectedVersion).catch((err: unknown) => {
      const code = err instanceof Error ? err.message : ''
      const error = ['permission', 'registry', 'version', 'changed', 'install', 'verify'].includes(code)
        ? code : 'version'
      return this.publish({ phase: 'error', info: this.state.info, error })
    }).finally(() => {
      this.pending = undefined
      this.schedule(this.state.phase === 'deferred' && this.options.settings().autoUpdateCodex
        ? 60_000 : CHECK_INTERVAL)
    })
    return this.pending
  }

  private async run(expectedVersion?: string) {
    const { providers, settings, busy, installed } = this.options
    const previous = this.state.info
    const manual = expectedVersion !== undefined
    this.publish({ phase: 'checking', info: previous })
    const statuses = await providers.refresh({ agentType: 'codex', refresh: true, probeAuth: false })
    const provider = statuses.find(p => p.id === 'codex')
    const path = provider?.binaryPath ?? null
    const { info, prefix } = await inspect(path, Boolean(provider?.binaryOverride))
    if (info.error) return this.publish({ phase: 'error', info, error: info.error })
    if (manual && (!previous?.updateAvailable || previous.binaryPath !== path || previous.latestVersion !== expectedVersion ||
        info.latestVersion !== expectedVersion || !info.updateAvailable || !info.canUpdate)) {
      return this.publish({ phase: 'error', info, error: 'changed' })
    }
    const current = settings()
    if (!path || !prefix || !info.canUpdate || !info.updateAvailable || !info.latestVersion ||
        (!manual && !current.autoUpdateCodex)) return this.publish({ phase: 'idle', info })

    // Recheck after the registry lookup, immediately before changing the shared executable.
    if (this.stopped || !current.enabledAgents.codex || current.agentBinaryOverrides.codex ||
        process.env.TBOAT_CODEX_BIN?.trim() || providers.resolveDetectedBinarySync('codex') !== path) {
      return this.publish({ phase: 'error', info, error: 'changed' })
    }
    if (busy()) return this.publish({ phase: 'deferred', info })
    this.publish({ phase: 'updating', info })
    const version = await updateCodex(path, prefix, info.latestVersion)
    installed()
    await providers.refresh({ agentType: 'codex', refresh: true, probeAuth: false })
    return this.publish({
      phase: 'updated',
      info: { ...info, currentVersion: version, updateAvailable: false, bundled: null }
    })
  }
}
