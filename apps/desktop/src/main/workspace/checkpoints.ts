import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildAugmentedEnv } from '@tboat/connector'
import type { FileCheckpoint, LocalMessageBlock, LocalSession, RewindOptions, RewindPreview } from '../../shared/types.js'
import { getMainIntlLocale } from '../i18n.js'

const run = promisify(execFile)
const maxBytes = 2 * 1024 * 1024
type Change = Extract<LocalMessageBlock, { type: 'file_change' }>
type FileState = { text: string | null; mode: number }
type Snapshot = { blob: string | null; mode: number; index: string | null }
type Rollback = { file: string; original: FileState; target: FileState; blocks: Change[] }

const conflict = () => new Error(getMainIntlLocale().startsWith('zh')
  ? '工作区或会话已变化，请重新查看还原预览。'
  : 'The workspace or conversation changed. Preview the restore again.')

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run('git', ['--no-optional-locks', '--literal-pathspecs', ...args], {
    cwd, env: buildAugmentedEnv(), timeout: 10_000, maxBuffer: 32 * 1024 * 1024
  })
  return result.stdout
}

function relativeFile(root: string, raw: string): string | null {
  const file = path.relative(root, path.resolve(root, raw))
  if (!file || path.isAbsolute(file) || file.split(path.sep).some(p => p === '..' || p.toLowerCase() === '.git')) return null
  return file
}

// A missing leaf is allowed, but never follow a symbolic link or a parent moved outside this workspace.
async function inspectFile(file: string): Promise<FileState> {
  if (await realpath(path.dirname(file)) !== path.dirname(file)) throw conflict()
  const info = await lstat(file).catch(err => {
    if (err.code === 'ENOENT') return null
    throw err
  })
  if (!info) return { text: null, mode: 0 }
  if (!info.isFile() || info.nlink > 1 || info.size > maxBytes) throw conflict()
  const bytes = await readFile(file)
  const text = bytes.toString('utf8')
  if (text.includes('\0') || !Buffer.from(text).equals(bytes)) throw conflict()
  return { text, mode: info.mode & 0o777 }
}

function blob(text: string | null, length = 40): string | null {
  if (text === null) return null
  return createHash(length === 64 ? 'sha256' : 'sha1')
    .update('blob ' + Buffer.byteLength(text) + '\0').update(text).digest('hex')
}

async function indexInfo(root: string, paths: string[] = []) {
  const [status, entries] = await Promise.all([
    git(root, 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-uno', '--', ...paths),
    git(root, 'ls-files', '--stage', '-z', '--', ...paths)
  ])
  const head = status.split('\n').filter(l => l.startsWith('# branch.oid ') || l.startsWith('# branch.head ')).join('\n')
  if (!head) throw conflict()
  const index = new Map<string, Snapshot | null>()
  for (const item of entries.split('\0')) {
    if (!item) continue
    const tab = item.indexOf('\t')
    const entry = item.slice(0, tab)
    const [mode, hash, stage] = entry.split(' ')
    index.set(item.slice(tab + 1), stage === '0' && (mode === '100644' || mode === '100755')
      ? { index: entry, blob: hash!, mode: mode === '100755' ? 0o755 : 0o644 } : null)
  }
  return { head, index }
}

// Keep Git's existing object IDs for clean files. Only dirty/untracked text needs a new digest.
// The transient map lives for the active turn. Only reported paths are attached to conversation blocks.
export async function startCheckpoint(sessionId: string, cwd: string) {
  const workspace = await realpath(cwd)
  const [{ head, index }, dirty] = await Promise.all([
    indexInfo(workspace),
    git(workspace, 'ls-files', '--modified', '--others', '--exclude-standard', '-z')
  ])
  const paths = Array.from(new Set(dirty.split('\0').filter(Boolean)))
  for (let i = 0; i < paths.length; i += 12) {
    await Promise.all(paths.slice(i, i + 12).map(async file => {
      const previous = index.get(file)
      if (previous === null) return
      try {
        const { text, mode } = await inspectFile(path.join(workspace, file))
        index.set(file, { index: previous?.index ?? null, blob: blob(text), mode })
      } catch {
        index.set(file, null)
      }
    }))
  }
  return (raw: string): FileCheckpoint | undefined => {
    const file = relativeFile(workspace, raw) ?? relativeFile(cwd, raw)
    if (!file) return undefined
    const state = index.get(file)
    if (state === null) return undefined
    return { sessionId, workspace, head, index: state?.index ?? null, blob: state?.blob ?? null, mode: state?.mode ?? 0 }
  }
}

function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

// Check every reported post-image line at the exact offset. Never fuzz-match another occurrence.
function reverseHunks(text: string, patch: string): string {
  const current = lines(text)
  const rows = lines(patch)
  const restored: string[] = []
  let cursor = 0
  let i = rows.findIndex(l => l.startsWith('@@ '))
  if (i < 0) throw conflict()
  while (i < rows.length) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(rows[i++]!)
    if (!header) throw conflict()
    const oldCount = Number(header[2] ?? 1)
    const newCount = Number(header[4] ?? 1)
    const offset = Number(header[3]) - (newCount ? 1 : 0)
    if (offset < cursor || offset > current.length) throw conflict()
    while (cursor < offset) restored.push(current[cursor++]!)
    let oldLines = 0
    while (i < rows.length && !rows[i]!.startsWith('@@ ')) {
      const row = rows[i++]!
      const sign = row[0]
      let content = row.slice(1)
      if (rows[i]?.startsWith('\\ No newline at end of file')) {
        content = content.replace(/\n$/, '')
        i++
      }
      if (sign !== '-' && sign !== '+' && sign !== ' ') throw conflict()
      if (sign !== '-' && current[cursor++] !== content) throw conflict()
      if (sign !== '+') { restored.push(content); oldLines++ }
    }
    if (oldLines !== oldCount || cursor - offset !== newCount) throw conflict()
  }
  return restored.join('') + current.slice(cursor).join('')
}

function reverseChange(text: string | null, change: Change): string | null {
  const patch = change.diff
  if (patch === undefined) throw conflict()
  if (change.kind === 'deleted') {
    if (text !== null) throw conflict()
    return patch.startsWith('@@ ') || (patch.startsWith('--- ') && patch.includes('\n@@ ')) ? reverseHunks('', patch) : patch
  }
  if (text === null) throw conflict()
  if (change.kind === 'added') {
    if (patch !== text && reverseHunks(text, patch) !== '') throw conflict()
    return null
  }
  return reverseHunks(text, patch)
}

export function textDelta(current: string | null, target: string | null, preview = false) {
  const old = lines(current ?? '')
  const next = lines(target ?? '')
  let start = 0
  let end = 0
  while (start < old.length && old[start] === next[start]) start++
  while (end < Math.min(old.length, next.length) - start && old[old.length - end - 1] === next[next.length - end - 1]) end++
  const section = (rows: string[], sign: string) => {
    const count = rows.length - end - start
    const take = preview ? Math.min(count, 80) : count
    return rows.slice(start, start + take).map(l => {
      if (preview && l.length > 400) return sign + l.slice(0, 400) + '…\n'
      return sign + l + (l.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')
    }).join('') + (count > take ? '…\n' : '')
  }
  const deletions = old.length - start - end
  const additions = next.length - start - end
  const diff = '@@ -' + (start + Number(deletions > 0)) + ',' + deletions +
    ' +' + (start + Number(additions > 0)) + ',' + additions + ' @@\n' + section(old, '-') + section(next, '+')
  return { diff, additions, deletions }
}

async function prepare(session: LocalSession, cut: number) {
  const files = new Map<string, Map<string, Change[]>>()
  const cwd = session.workspacePath
  const workspace = cwd && await realpath(cwd).catch(() => null)
  for (const msg of session.messages.slice(cut)) {
    for (const block of msg.blocks) {
      if (block.type !== 'file_change' || block.checkpoint?.restored) continue
      const file = (workspace && relativeFile(workspace, block.path)) || (cwd && relativeFile(cwd, block.path)) || block.path
      const turns = files.get(file) ?? new Map<string, Change[]>()
      const changes = turns.get(msg.id) ?? []
      if (!changes.some(c => c.id === block.id && c.diff === block.diff)) changes.push(block)
      turns.set(msg.id, changes)
      files.set(file, turns)
    }
  }
  const valid = [...files.keys()].filter(file => workspace && relativeFile(workspace, file) === file)
  const info = workspace && valid.length ? await indexInfo(workspace, valid).catch(() => null) : null
  const ready = new Map<string, Rollback>()
  const preview: RewindPreview = { revision: '', files: [] }
  const revision = createHash('sha256').update(session.id).update(session.messages.at(-1)?.id ?? '').update(String(cut))
  for (const [file, turns] of files) {
    const groups = [...turns.values()].reverse()
    const blocks = groups.flat()
    if (!workspace || !info || relativeFile(workspace, file) !== file ||
      blocks.some(b => b.checkpoint?.sessionId !== session.id || b.checkpoint.workspace !== workspace || b.diff === undefined)) {
      preview.files.push({ path: file, reason: 'unverified' })
      continue
    }
    try {
      const index = info.index.get(file)
      if (index === null) throw conflict()
      const filename = path.join(workspace, file)
      const original = await inspectFile(filename)
      let text = original.text
      let mode = original.mode
      for (const changes of groups) {
        const state = changes[0]!.checkpoint!
        if (info.head !== state.head || (index?.index ?? null) !== state.index) throw conflict()
        for (const change of [...changes].reverse()) text = reverseChange(text, change)
        if (blob(text, state.blob?.length) !== state.blob) throw conflict()
        if (text === null && !state.index) {
          const excluded = await git(workspace, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', file)
          if (excluded) throw conflict()
        }
        if (!mode || text === null) mode = state.mode
      }
      if (text === original.text) continue
      const target = { text, mode }
      ready.set(file, { file: filename, original, target, blocks })
      preview.files.push({ path: file, action: text === null ? 'delete' : original.text === null ? 'create' : 'modify',
        diff: textDelta(original.text, text, true).diff })
      revision.update(JSON.stringify([file, blob(original.text), blob(text), mode]))
    } catch {
      preview.files.push({ path: file, reason: 'changed' })
    }
  }
  preview.revision = revision.update(JSON.stringify(preview.files.map(f => [f.path, f.reason]))).digest('hex')
  return { preview, ready }
}

export async function previewCheckpoint(session: LocalSession, cut: number) {
  return (await prepare(session, cut)).preview
}

async function replaceFile(file: string, expected: FileState, target: FileState) {
  const tmp = path.join(path.dirname(file), '.tboat-' + randomUUID())
  let created = false
  try {
    if (target.text !== null && expected.text !== null) {
      if (await realpath(path.dirname(file)) !== path.dirname(file)) throw conflict()
      await writeFile(tmp, target.text, { flag: 'wx', mode: target.mode })
      created = true
      await chmod(tmp, target.mode)
    }
    const live = await inspectFile(file)
    if (live.text !== expected.text || live.mode !== expected.mode) throw conflict()
    if (target.text === null) await rm(file)
    else if (expected.text === null) await writeFile(file, target.text, { flag: 'wx', mode: target.mode })
    else await rename(tmp, file)
  } finally {
    if (created) await rm(tmp, { force: true }).catch(() => undefined)
  }
}

export async function restoreCheckpoint(session: LocalSession, cut: number, options: Exclude<RewindOptions, {mode: 'chat'}>,
  isCurrentSession: () => boolean) {
  const { preview, ready } = await prepare(session, cut)
  const paths = new Set(options.paths)
  if (preview.revision !== options.revision || !paths.size || [...paths].some(file => !ready.has(file))) throw conflict()
  if (options.mode === 'both' && paths.size !== preview.files.length) throw conflict()
  const written: Rollback[] = []
  try {
    for (const file of paths) {
      if (!isCurrentSession()) throw conflict()
      const rollback = ready.get(file)!
      await replaceFile(rollback.file, rollback.original, rollback.target)
      written.push(rollback)
    }
  } catch (err) {
    for (const item of written.reverse()) await replaceFile(item.file, item.target, item.original)
    throw err
  }
  for (const item of written) {
    for (const block of item.blocks) block.checkpoint!.restored = true
  }
  session.changedFiles = session.changedFiles.filter(change => {
    const file = relativeFile(session.workspacePath!, change.path)
    return !file || !paths.has(file)
  })
}
