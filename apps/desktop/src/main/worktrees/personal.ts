import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { scanForSecrets } from '@tboat/protocol'
import type {
  PersonalWorktree,
  PersonalWorktreeOptions,
  PersonalWorktreePreview
} from '../../shared/types.js'
import { getMainLocale } from '../i18n.js'
import { runGit } from './manager.js'

const baseRef = 'refs/worktree/tboat-base'
const diffFlags = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color']
const protectedDir = /(?:^|\/)(?:\.ssh|\.aws|\.gnupg)(?:\/|$)/i
const safeEnvTemplateFile = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/i
const protectedFile =
  /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(?:rsa|ed25519|ecdsa)|credentials(?:\.json)?|[^/]+\.(?:pem|p12|pfx|key|keystore|jks))$/i

export function protectedWorktreePath(file: string): boolean {
  const normalized = file.replace(/\\/g, '/')
  if (protectedDir.test(normalized)) return true
  if (safeEnvTemplateFile.test(normalized)) return false
  return protectedFile.test(normalized)
}

function message(zh: string, en: string): string {
  return getMainLocale().startsWith('zh') ? zh : en
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await runGit(cwd, args)).stdout.trimEnd()
}

async function paths(cwd: string, ...args: string[]): Promise<string[]> {
  return (await runGit(cwd, args)).stdout.split('\0').filter(Boolean)
}

async function rootOf(cwd: string): Promise<string> {
  return realpath(await git(cwd, 'rev-parse', '--show-toplevel'))
}

async function commonDir(cwd: string): Promise<string> {
  return realpath(path.resolve(cwd, await git(cwd, 'rev-parse', '--git-common-dir')))
}

export async function localBranches(cwd: string): Promise<string[]> {
  await git(cwd, 'rev-parse', '--verify', 'HEAD^{commit}')
  return (await git(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/')).split('\n').filter(Boolean)
}

// A temporary index represents working files including untracked text. It never
// stages the user's files or changes either checkout's real index.
async function workingTree(cwd: string, base: string) {
  const changed = await paths(cwd, 'diff', ...diffFlags, '--name-only', '-z', base, '--')
  const untracked = await paths(cwd, 'ls-files', '--others', '--exclude-standard', '-z')
  const excluded: string[] = []
  const entries: string[] = []
  const nullHash = '0'.repeat(base.length)

  for (const file of new Set([...changed, ...untracked])) {
    const absolute = path.resolve(cwd, file)
    if (!absolute.startsWith(cwd + path.sep) || protectedWorktreePath(file)) {
      excluded.push(file)
      continue
    }
    const info = await lstat(absolute).catch((err) => {
      if (err.code === 'ENOENT') return null
      throw err
    })
    if (!info) {
      entries.push(`0 ${nullHash}\t${file}\0`)
      continue
    }
    if (!info.isFile() || info.size > 4 * 1024 * 1024 || (await realpath(absolute)) !== absolute) {
      excluded.push(file)
      continue
    }
    const content = await readFile(absolute)
    if (content.includes(0) || scanForSecrets(content.toString('utf8')).length > 0) {
      excluded.push(file)
      continue
    }
    const { stdout } = await runGit(cwd, ['hash-object', '-w', '--stdin'], 20_000, { input: content })
    entries.push(`${info.mode & 0o111 ? '100755' : '100644'} ${stdout.trim()}\t${file}\0`)
  }

  if (!entries.length) return { tree: base, excluded }
  const dir = await mkdtemp(path.join(tmpdir(), 'tboat-worktree-'))
  try {
    const index = path.join(dir, 'index')
    await runGit(cwd, ['read-tree', base], 20_000, { index })
    await runGit(cwd, ['update-index', '-z', '--index-info'], 20_000, { index, input: entries.join('') })
    const result = await runGit(cwd, ['write-tree'], 20_000, { index })
    return { tree: result.stdout.trim(), excluded }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function patchBetween(cwd: string, from: string, to: string): Promise<string> {
  return (await runGit(cwd, ['diff', ...diffFlags, '--binary', '--full-index', from, to, '--'])).stdout
}

async function applyPatch(cwd: string, patch: string): Promise<void> {
  const args = ['apply', '--whitespace=nowarn']
  await runGit(cwd, [...args, '--check'], 20_000, { input: patch })
  await runGit(cwd, args, 20_000, { input: patch })
}

export class PersonalWorktrees {
  private readonly directory: string

  constructor(worktreesRoot: string) {
    this.directory = path.join(worktreesRoot, 'sessions')
  }

  private async resolveBaseCommit(source: string, baseBranch?: string): Promise<string> {
    if (!baseBranch) {
      return git(source, 'rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}')
    }
    const trimmed = baseBranch.trim()
    if (
      !trimmed ||
      trimmed.startsWith('-') ||
      trimmed.includes('..') ||
      /[\s\0~^:?*[\]\\]/.test(trimmed) ||
      trimmed.includes('@{')
    ) {
      throw new Error(message('无效的基础分支名称。', `Invalid base branch "${baseBranch}".`))
    }
    const candidates =
      trimmed.startsWith('refs/heads/') || trimmed.startsWith('refs/remotes/')
        ? [trimmed]
        : [`refs/heads/${trimmed}`, `refs/remotes/${trimmed}`]
    for (const ref of candidates) {
      try {
        return await git(source, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)
      } catch {
        // Try next candidate ref
      }
    }
    throw new Error(message(`找不到基础分支：${trimmed}`, `Base branch "${trimmed}" was not found.`))
  }

  private async startingSnapshot(source: string, options: PersonalWorktreeOptions) {
    const commit = await this.resolveBaseCommit(source, options.baseBranch)
    const initial = await git(source, 'rev-parse', `${commit}^{tree}`)
    const snapshot = options.copyChanges && !options.baseBranch
      ? await workingTree(source, initial)
      : { tree: initial, excluded: [] }
    return { commit, initial, snapshot }
  }

  async canReuse(item: PersonalWorktree, options: PersonalWorktreeOptions): Promise<boolean> {
    if (!item.startingPoint || item.startingPoint.baseBranch !== options.baseBranch ||
        Boolean(item.startingPoint.copyChanges) !== Boolean(options.copyChanges)) return false

    // An empty chat can still have a changed checkout, or its source branch may have moved.
    const source = await this.validate(item)
    if (item.sourceWorktreeBranch && await git(source, 'symbolic-ref', '--short', 'HEAD') !== item.sourceWorktreeBranch) return false
    const { commit, snapshot } = await this.startingSnapshot(source, options)
    if (snapshot.tree !== item.base || await git(item.root, 'rev-parse', 'HEAD') !== commit ||
        await git(item.root, 'rev-parse', '--verify', baseRef) !== item.base) return false
    const current = await workingTree(item.root, item.base)
    return current.tree === item.base && !current.excluded.length &&
      !(await git(item.root, 'diff', '--cached', '--name-only', 'HEAD', '--'))
  }

  async create(folder: string, options: PersonalWorktreeOptions, parent?: PersonalWorktree, sourceBranch?: string | null): Promise<PersonalWorktree> {
    const source = await rootOf(folder)
    const sourceWorktreeBranch = parent ? parent.sourceWorktreeBranch : sourceBranch || undefined
    if (!parent && sourceWorktreeBranch && (await git(source, 'symbolic-ref', '--short', 'HEAD')) !== sourceWorktreeBranch) {
      throw new Error(message('来源工作树已切换分支。', 'The source worktree has switched branches.'))
    }
    const { commit, initial, snapshot } = await this.startingSnapshot(source, options)
    const patch = await patchBetween(source, initial, snapshot.tree)
    const id = randomUUID()
    const branch = `tboat/session-${id.slice(0, 12)}`
    const root = path.join(this.directory, id)
    const workspacePath = path.join(root, path.relative(source, await realpath(folder)))
    await mkdir(this.directory, { recursive: true })
    await runGit(source, ['worktree', 'add', '--no-track', '-b', branch, root, commit], 30_000)
    try {
      if (patch) await applyPatch(root, patch)
      const target = await realpath(workspacePath)
      if (target !== root && !target.startsWith(root + path.sep)) {
        throw new Error(message('项目目录位于工作树外。', 'The project is outside its worktree.'))
      }
      // A sibling fork of a variant keeps its original baseline, so its edits
      // can also be reviewed against and applied to the original project.
      const base = parent && !options.baseBranch ? parent.base : snapshot.tree
      await git(root, 'update-ref', baseRef, base)
      return { root, branch, workspacePath, sourcePath: parent?.sourcePath ?? folder, sourceWorktreeBranch,
        startingPoint: parent ? undefined : options, base, skipped: snapshot.excluded }
    } catch (err) {
      // The checkout has never been handed to an agent. Only remove our fresh checkout.
      await runGit(source, ['worktree', 'remove', '--force', root]).catch(() => undefined)
      await runGit(source, ['branch', '-d', branch]).catch(() => undefined)
      throw err
    }
  }

  private async validate(item: PersonalWorktree) {
    const root = await rootOf(item.root)
    const original = await rootOf(item.sourcePath)
    if (root !== item.root || path.dirname(root) !== this.directory ||
        root === original || (await commonDir(root)) !== (await commonDir(original)) ||
        (await git(root, 'symbolic-ref', '--short', 'HEAD')) !== item.branch) {
      throw new Error(message('工作树位置或分支已变化，操作已取消。', 'The worktree or branch changed. Action cancelled.'))
    }
    return original
  }

  async compare(item: PersonalWorktree, peer?: PersonalWorktree | 'source'): Promise<PersonalWorktreePreview> {
    const original = await this.validate(item)
    const cwd = item.root
    const baseline = await git(cwd, 'rev-parse', '--verify', baseRef)
    const current = await workingTree(cwd, baseline)
    let before = baseline
    if (peer) {
      if (peer !== 'source' && (await this.validate(peer)) !== original) {
        throw new Error(message('只能比较同一仓库中的方案。', 'Only worktrees from the same repository can be compared.'))
      }
      const other = peer === 'source'
        ? await workingTree(original, await git(original, 'rev-parse', '--verify', 'HEAD^{tree}'))
        : await workingTree(peer.root, await git(peer.root, 'rev-parse', '--verify', baseRef))
      before = other.tree
      current.excluded.push(...other.excluded)
    }

    const [diff, files, status, ignored, staged, head] = await Promise.all([
      patchBetween(cwd, before, current.tree),
      paths(cwd, 'diff', ...diffFlags, '--name-only', '-z', before, current.tree),
      paths(cwd, 'status', '--porcelain=v1', '-z', '-uall', '--no-renames'),
      paths(cwd, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'),
      paths(cwd, 'diff', '--cached', '--name-only', '-z', 'HEAD', '--'),
      git(cwd, 'rev-parse', 'HEAD')
    ])
    const revision = createHash('sha256')
      .update(JSON.stringify([before, current.tree, head, current.excluded, status, staged, ignored]))
      .digest('hex')
    return {
      revision,
      paths: files,
      diff,
      excluded: [...new Set(current.excluded)],
      dirty: status.map(line => line.slice(3)),
      removalBlocked: Boolean(ignored.length || staged.length || current.excluded.length),
      applied: before !== item.base
    }
  }

  async finish(item: PersonalWorktree, action: 'apply' | 'remove', revision: string): Promise<void> {
    const view = await this.compare(item)
    if (view.revision !== revision) {
      throw new Error(message('工作树已改变，请刷新后再确认。', 'The worktree changed. Refresh and review it again.'))
    }
    const original = await this.validate(item)
    if (action === 'apply' && view.diff && !view.excluded.length) {
      if (item.sourceWorktreeBranch && (await git(original, 'symbolic-ref', '--short', 'HEAD')) !== item.sourceWorktreeBranch) {
        throw new Error(message('来源工作树已切换分支，无法合入。', 'The source worktree has switched branches. Apply cancelled.'))
      }
      const from = await git(item.root, 'rev-parse', '--verify', baseRef)
      const next = await workingTree(item.root, from)
      if (next.excluded.length || (await patchBetween(item.root, from, next.tree)) !== view.diff) {
        throw new Error(message('工作树已改变，请刷新。', 'The worktree changed. Refresh the preview.'))
      }
      await applyPatch(original, view.diff)
      await git(item.root, 'update-ref', baseRef, next.tree, from)
    } else if (action === 'remove' && !view.removalBlocked) {
      await runGit(original, ['worktree', 'remove', ...(view.dirty.length ? ['--force'] : []), item.root])
    } else {
      throw new Error(message('请先处理跳过的文件或暂存区。', 'Resolve excluded files or staged changes first.'))
    }
  }
}
