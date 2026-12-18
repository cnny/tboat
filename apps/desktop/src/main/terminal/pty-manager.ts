import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { buildAugmentedEnv, getStandaloneCodexHome } from '@tboat/connector'
import type {
  AppSettings,
  TboatMcpEnv,
  TerminalCreateInput,
  TerminalCreateResult,
  TerminalDataEvent,
  TerminalExitEvent
} from '../../shared/types.js'

interface NodePtyProcess {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
  onData(cb: (data: string) => void): void
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void
}

interface ManagedTerminal {
  id: string
  backend: 'node-pty' | 'script' | 'pipe'
  write: (data: string) => void
  resize: (cols: number, rows: number) => void
  kill: () => void
  exited: Promise<void>
}

const dynamicImport = new Function('name', 'return import(name)') as (
  name: string
) => Promise<{
  spawn?: (
    file: string,
    args: string[],
    options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }
  ) => NodePtyProcess
}>

// Real kernel PTY bridge using macOS/Linux system python3 (zero native C++ compile, supports live SIGWINCH resize via fd 3).
const PYTHON_PTY_BRIDGE = `
import fcntl, os, pty, select, signal, struct, sys, termios

cols, rows = int(sys.argv[1]), int(sys.argv[2])
login = sys.argv[3] == 'login'
shell = sys.argv[4]
shell_args = sys.argv[5:]
pid, master_fd = pty.fork()
if pid == 0:
    os.execvp(shell, [shell] + shell_args)

def apply_size(r, c):
    try:
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
        os.kill(pid, signal.SIGWINCH)
    except OSError:
        pass

apply_size(rows, cols)

def on_term(*_):
    try:
        if login:
            os.killpg(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        else:
            os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    sys.exit(0)

signal.signal(signal.SIGTERM, on_term)
signal.signal(signal.SIGINT, on_term)

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
ctl_fd = 3
has_ctl = True
try:
    os.fstat(ctl_fd)
except OSError:
    has_ctl = False

ctl_buf = b""
while True:
    watch = [master_fd, stdin_fd] + ([ctl_fd] if has_ctl else [])
    try:
        ready, _, _ = select.select(watch, [], [])
    except InterruptedError:
        continue
    if master_fd in ready:
        try:
            data = os.read(master_fd, 4096)
            if not data:
                break
            os.write(stdout_fd, data)
        except OSError:
            break
    if stdin_fd in ready:
        try:
            data = os.read(stdin_fd, 4096)
            if not data:
                break
            os.write(master_fd, data)
        except OSError:
            break
    if has_ctl and ctl_fd in ready:
        try:
            chunk = os.read(ctl_fd, 256)
            if not chunk:
                has_ctl = False
            else:
                ctl_buf += chunk
                while b"\\n" in ctl_buf:
                    line, ctl_buf = ctl_buf.split(b"\\n", 1)
                    parts = line.decode("utf-8", "ignore").strip().split()
                    if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                        apply_size(int(parts[0]), int(parts[1]))
        except OSError:
            has_ctl = False

try:
    _, status = os.waitpid(pid, 0)
    if os.WIFEXITED(status):
        sys.exit(os.WEXITSTATUS(status))
    elif os.WIFSIGNALED(status):
        sys.exit(128 + os.WTERMSIG(status))
    sys.exit(0)
except ChildProcessError:
    sys.exit(0)
`

function resolvePython3Binary(): string | null {
  for (const candidate of ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3']) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

export interface TerminalBrowserEnv {
  baseUrl: string
  token: string
  binDir?: string
}

export interface TerminalComputerEnv {
  baseUrl: string
  token: string
  binDir?: string
}

function prependDirToPath(currentPath: string | undefined, binDir: string): string {
  const normalizedBin = binDir.trim()
  if (!normalizedBin) return currentPath ?? ''
  const parts = (currentPath ?? '')
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p !== normalizedBin)
  return [normalizedBin, ...parts].join(path.delimiter)
}

export class LazyTerminalManager {
  private readonly terminals = new Map<string, ManagedTerminal>()
  private readonly getMcpEnv: () => TboatMcpEnv | null
  private readonly getIsolatedCodexHome: () => string
  private readonly getSettings?: () => AppSettings
  private browserEnvProvider?: () => TerminalBrowserEnv | null
  private computerEnvProvider?: () => TerminalComputerEnv | null
  private readonly onData: (event: TerminalDataEvent) => void
  private readonly onExit: (event: TerminalExitEvent) => void

  constructor(options: {
    getMcpEnv: () => TboatMcpEnv | null
    getIsolatedCodexHome?: () => string
    getSettings?: () => AppSettings
    browserEnvProvider?: () => TerminalBrowserEnv | null
    computerEnvProvider?: () => TerminalComputerEnv | null
    onData: (event: TerminalDataEvent) => void
    onExit: (event: TerminalExitEvent) => void
  }) {
    this.getMcpEnv = options.getMcpEnv
    this.getIsolatedCodexHome = options.getIsolatedCodexHome ?? getStandaloneCodexHome
    this.getSettings = options.getSettings
    this.browserEnvProvider = options.browserEnvProvider
    this.computerEnvProvider = options.computerEnvProvider
    this.onData = options.onData
    this.onExit = options.onExit
  }

  public setBrowserEnvProvider(provider?: () => TerminalBrowserEnv | null): void {
    this.browserEnvProvider = provider
  }

  public setComputerEnvProvider(provider?: () => TerminalComputerEnv | null): void {
    this.computerEnvProvider = provider
  }

  public async create(
    input: TerminalCreateInput,
    loginCodexHome?: string,
    executable?: { file: string; args: string[] }
  ): Promise<TerminalCreateResult> {
    const cwd =
      input.cwd?.trim() && existsSync(path.resolve(input.cwd.trim()))
        ? path.resolve(input.cwd.trim())
        : os.homedir()
    const cols = Math.max(
      20,
      Math.min(400, Math.round(Number.isFinite(input.cols) ? (input.cols as number) : 80))
    )
    const rows = Math.max(
      6,
      Math.min(200, Math.round(Number.isFinite(input.rows) ? (input.rows as number) : 24))
    )
    const customShell = this.getSettings?.().terminalShell?.trim()
    const command = input.command?.trim() || ''
    const isWin = process.platform === 'win32'
    // Account sign-in runs the exact CLI without loading a shell profile that could override its account.
    const shellBin = executable?.file ?? (isWin
      ? 'powershell.exe'
      : customShell && existsSync(customShell)
        ? customShell
        : process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'))
    const shellArgs = executable?.args ?? (command
      ? isWin
        ? ['-NoLogo', '-Command', command]
        : ['-ilc', command]
      : isWin
        ? ['-NoLogo']
        : ['-i'])

    const mcpEnv = this.getMcpEnv()
    const browserEnv = this.browserEnvProvider?.() ?? null
    const computerEnv = this.computerEnvProvider?.() ?? null
    const rawEnv = buildAugmentedEnv({
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      TERM_PROGRAM: 'TBoat',
      LANG: process.env.LANG || 'en_US.UTF-8',
      LC_CTYPE: process.env.LC_CTYPE || 'UTF-8',
      ...(mcpEnv
        ? {
            TBOAT_MCP_URL: mcpEnv.TBOAT_MCP_URL,
            TBOAT_MCP_TOKEN: mcpEnv.TBOAT_MCP_TOKEN
          }
        : {}),
      ...(browserEnv
        ? {
            TBOAT_BROWSER_URL: browserEnv.baseUrl,
            TBOAT_BROWSER_TOKEN: browserEnv.token
          }
        : {}),
      ...(computerEnv
        ? {
            TBOAT_COMPUTER_URL: computerEnv.baseUrl,
            TBOAT_COMPUTER_TOKEN: computerEnv.token
          }
        : {}),
      ...input.extraEnv,
      // Only the main-process account manager can override the current space for sign-in.
      CODEX_HOME: loginCodexHome ?? this.getIsolatedCodexHome()
    })
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawEnv)) {
      if (typeof v === 'string') env[k] = v
    }
    const pathKey = isWin && !('PATH' in env) && 'Path' in env ? 'Path' : 'PATH'
    if (browserEnv?.binDir?.trim()) {
      env[pathKey] = prependDirToPath(env[pathKey], browserEnv.binDir)
    }
    if (computerEnv?.binDir?.trim()) {
      env[pathKey] = prependDirToPath(env[pathKey], computerEnv.binDir)
    }

    const ptyId = randomUUID()
    let resolveExit!: () => void
    const exited = new Promise<void>(resolve => { resolveExit = resolve })
    const finish = (exitCode: number | null, signal: string | null) => {
      resolveExit()
      const wasRunning = this.terminals.delete(ptyId)
      // The Python bridge exits 0 on SIGTERM. A stopped login never counts as success.
      if (executable && (!wasRunning || (signal && signal !== '0'))) exitCode = 130
      this.onExit({ ptyId, exitCode, signal })
    }

    // 1. Try optional node-pty if installed
    try {
      const nodePty = await dynamicImport('node-pty')
      if (typeof nodePty.spawn === 'function') {
        const proc = nodePty.spawn(shellBin, shellArgs, {
          name: 'xterm-256color',
          cols,
          rows,
          cwd,
          env
        })
        proc.onData((data) => this.onData({ ptyId, data }))
        proc.onExit(({ exitCode, signal }) => void finish(exitCode, signal !== undefined ? String(signal) : null))
        this.terminals.set(ptyId, {
          id: ptyId,
          backend: 'node-pty',
          exited,
          write: (data) => proc.write(data),
          resize: (c, r) =>
            proc.resize(
              Math.max(20, Math.min(400, Math.round(Number.isFinite(c) ? c : 80))),
              Math.max(6, Math.min(200, Math.round(Number.isFinite(r) ? r : 24)))
            ),
          kill: () => proc.kill()
        })
        return { ok: true, ptyId, cwd, backend: 'node-pty' }
      }
    } catch {
      // Fall through to zero-C++ kernel PTY bridge
    }

    // 2. Real kernel PTY via system python3 (macOS/Linux, supports live resize & full xterm colors)
    const python3 = !isWin ? resolvePython3Binary() : null
    try {
      let child: ChildProcess
      let backend: 'script' | 'pipe' = 'pipe'
      let ctlStream: Writable | null = null

      if (python3) {
        backend = 'script'
        child = spawn(
          python3,
          ['-u', '-c', PYTHON_PTY_BRIDGE, String(cols), String(rows), executable ? 'login' : 'shell', shellBin, ...shellArgs],
          {
            cwd,
            env,
            stdio: ['pipe', 'pipe', 'pipe', 'pipe']
          }
        )
        ctlStream = (child.stdio[3] as Writable | null) ?? null
      } else {
        child = spawn(shellBin, shellArgs, {
          cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe']
        })
      }

      const stdout = child.stdout as Readable | null
      const stderr = child.stderr as Readable | null
      const stdin = child.stdin as Writable | null

      stdout?.setEncoding('utf8')
      stderr?.setEncoding('utf8')
      stdout?.on('data', (data: string) => this.onData({ ptyId, data }))
      stderr?.on('data', (data: string) => this.onData({ ptyId, data }))
      child.on('error', () => finish(1, null))
      child.on('exit', (exitCode, signal) => void finish(exitCode, signal))

      this.terminals.set(ptyId, {
        id: ptyId,
        backend,
        exited,
        write: (data) => {
          if (!child.killed && stdin?.writable) {
            stdin.write(data)
          }
        },
        resize: (c, r) => {
          if (!child.killed && ctlStream?.writable) {
            const safeCols = Math.max(20, Math.min(400, Math.round(Number.isFinite(c) ? c : 80)))
            const safeRows = Math.max(6, Math.min(200, Math.round(Number.isFinite(r) ? r : 24)))
            ctlStream.write(`${safeRows} ${safeCols}\n`)
          }
        },
        kill: () => {
          try {
            ctlStream?.end()
          } catch {
            // ignore
          }
          try {
            child.kill('SIGTERM')
          } catch {
            // ignore
          }
        }
      })

      return { ok: true, ptyId, cwd, backend }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  public write(ptyId: string, data: string): { ok: boolean } {
    const term = this.terminals.get(ptyId)
    if (!term) return { ok: false }
    term.write(data)
    return { ok: true }
  }

  public resize(ptyId: string, cols: number, rows: number): { ok: boolean } {
    const term = this.terminals.get(ptyId)
    if (!term) return { ok: false }
    term.resize(cols, rows)
    return { ok: true }
  }

  public kill(ptyId: string): { ok: boolean }
  public kill(ptyId: string, waitForExit: true): Promise<{ ok: boolean }>
  public kill(ptyId: string, waitForExit = false): { ok: boolean } | Promise<{ ok: boolean }> {
    const term = this.terminals.get(ptyId)
    if (!term) return waitForExit ? Promise.resolve({ ok: false }) : { ok: false }
    this.terminals.delete(ptyId)
    term.kill()
    return waitForExit ? term.exited.then(() => ({ ok: true })) : { ok: true }
  }

  public disposeAll(): void {
    for (const term of this.terminals.values()) {
      term.kill()
    }
    this.terminals.clear()
  }
}
