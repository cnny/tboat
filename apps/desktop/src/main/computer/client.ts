import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net, { type Socket } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  COMPUTER_USE_MIN_MACOS_VERSION,
  KNOWN_COMPUTER_ERROR_CODES,
  isSupportedMacOsDarwinRelease
} from '../../shared/computer-tools.js'
import {
  ComputerControlError,
  type ComputerControlErrorCode,
  type ComputerHandshakeResult,
  type ComputerPermissionPane,
  type ComputerPermissionsStatus
} from './types.js'

const execFileAsync = promisify(execFile)

export const DEFAULT_HELPER_BUNDLE_ID = 'com.tboat.desktop.computer-use'
export const DEFAULT_STARTUP_TIMEOUT_MS = 10_000
export const DEFAULT_STARTUP_POLL_MS = 100
export const DEFAULT_RPC_TIMEOUT_MS = 60_000
export const DEFAULT_IDLE_SHUTDOWN_MS = 120_000
export const DEFAULT_SHUTDOWN_GRACE_MS = 2_000
export const EXPECTED_PROTOCOL_VERSION = 1

export interface ComputerHelperRuntimeState {
  running: boolean
  starting: boolean
  pid: number | null
  lastError: string | null
  handshake: ComputerHandshakeResult | null
}

export interface ComputerHelperClientOptions {
  resolveHelperPath: () => string | null
  getOverlayEnabled?: () => boolean
  startupTimeoutMs?: number
  startupPollMs?: number
  rpcTimeoutMs?: number
  idleShutdownMs?: number
  shutdownGraceMs?: number
  expectedProtocolVersion?: number
  requireDarwinKernel22?: boolean
  requireSupportedMacOs?: boolean
  onStateChange?: (state: ComputerHelperRuntimeState) => void
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: NodeJS.Timeout
  cleanupAbort?: () => void
}

interface ActiveHelperConnection {
  child: ChildProcess
  pid: number | null
  socket: Socket
  tmpDir: string
  sockPath: string
  tokenPath: string
  token: string
  buffer: string
  pending: Map<number, PendingRpc>
  handshake: ComputerHandshakeResult | null
  exited: boolean
  exitCode: number | null
  exitSignal: NodeJS.Signals | null
  closing: boolean
  teardownPromise: Promise<void> | null
}

function normalizeErrorCode(raw: unknown): ComputerControlErrorCode {
  if (typeof raw === 'string' && KNOWN_COMPUTER_ERROR_CODES.has(raw)) {
    return raw as ComputerControlErrorCode
  }
  return 'computer_internal_error'
}

function delayAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function isSupportedMacOsHost(): boolean {
  if (process.platform !== 'darwin') return false
  return isSupportedMacOsDarwinRelease(os.release())
}

export function parsePermissionStatusJson(raw: unknown): ComputerPermissionsStatus {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const accessibility = obj.accessibility === true || obj.accessibility === 'granted'
  const screenRecording =
    obj.screenRecording === true ||
    obj.screenRecording === 'granted' ||
    obj.screenshots === true ||
    obj.screenshots === 'granted'
  const screenLocked = Boolean(obj.screenLocked ?? obj.sessionLocked ?? false)
  const helperBundleId =
    typeof obj.helperBundleId === 'string' && obj.helperBundleId.trim()
      ? obj.helperBundleId.trim()
      : DEFAULT_HELPER_BUNDLE_ID

  return {
    accessibility,
    screenRecording,
    screenLocked,
    helperBundleId,
    error: typeof obj.error === 'string' ? obj.error : null
  }
}

export interface ProbeHelperPermissionsOptions {
  prompt?: ComputerPermissionPane
  promptAccessibility?: boolean
  promptScreenshots?: boolean
  timeoutMs?: number
}

/**
 * Runs `<helper> --permission-status [--prompt-accessibility] [--prompt-screenshots]` without
 * spinning up a long-lived Unix-socket session.
 */
export async function probeHelperPermissions(
  helperPath: string,
  options?: ProbeHelperPermissionsOptions
): Promise<ComputerPermissionsStatus> {
  const promptAccessibility =
    options?.promptAccessibility === true || options?.prompt === 'accessibility'
  const promptScreenshots =
    options?.promptScreenshots === true || options?.prompt === 'screen_recording'

  const args = ['--permission-status']
  if (promptAccessibility) {
    args.push('--prompt-accessibility')
  }
  if (promptScreenshots) {
    args.push('--prompt-screenshots')
  }

  const { stdout } = await execFileAsync(helperPath, args, {
    timeout: options?.timeoutMs ?? 10_000,
    maxBuffer: 256 * 1024,
    encoding: 'utf8'
  })

  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]!) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsePermissionStatusJson(parsed)
      }
    } catch {
      // Keep scanning backwards for JSON line.
    }
  }

  throw new ComputerControlError(
    'computer_internal_error',
    `Helper --permission-status did not emit valid JSON output.`
  )
}

function createSecureTempDir(): string {
  // Unix domain socket sun_path is capped at 104 bytes on macOS; fall back to /tmp if os.tmpdir() is too deep.
  const preferredParent = os.tmpdir()
  const candidate = path.join(preferredParent, 'tboat-computer-use-XXXXXX', 'provider.sock')
  const baseParent = candidate.length < 100 ? preferredParent : '/tmp'
  const dir = mkdtempSync(path.join(baseParent, 'tboat-computer-use-'))
  chmodSync(dir, 0o700)
  return dir
}

function connectUnixSocketOnce(
  sockPath: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Socket> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Socket connect attempt aborted.'))
  }
  return new Promise<Socket>((resolve, reject) => {
    const socket = net.createConnection({ path: sockPath })
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(new Error('Socket connect attempt aborted.'))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(new Error('Socket connect attempt timed out.'))
    }, Math.max(50, timeoutMs))

    signal?.addEventListener('abort', onAbort, { once: true })

    socket.once('connect', () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(socket)
    })
    socket.once('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(err)
    })
  })
}

function safeKillPid(pid: number | null, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return
  try {
    process.kill(pid, signal)
  } catch {
    // Process already exited.
  }
}

export class ComputerHelperClient {
  private readonly resolveHelperPath: () => string | null
  private readonly getOverlayEnabled: () => boolean
  private readonly startupTimeoutMs: number
  private readonly startupPollMs: number
  private readonly rpcTimeoutMs: number
  private readonly idleShutdownMs: number
  private readonly shutdownGraceMs: number
  private readonly expectedProtocolVersion: number
  private readonly requireSupportedMacOs: boolean
  private readonly onStateChange?: (state: ComputerHelperRuntimeState) => void

  private active: ActiveHelperConnection | null = null
  private starting = false
  private disposed = false
  private generation = 0
  private startupAbortController: AbortController | null = null
  private lastError: string | null = null
  private nextRequestId = 1
  private idleTimer: NodeJS.Timeout | null = null
  private queue: Promise<void> = Promise.resolve()
  private readonly activeTeardowns = new Set<Promise<void>>()

  constructor(options: ComputerHelperClientOptions) {
    this.resolveHelperPath = options.resolveHelperPath
    this.getOverlayEnabled = options.getOverlayEnabled ?? (() => true)
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    this.startupPollMs = options.startupPollMs ?? DEFAULT_STARTUP_POLL_MS
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
    this.idleShutdownMs = options.idleShutdownMs ?? DEFAULT_IDLE_SHUTDOWN_MS
    this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS
    this.expectedProtocolVersion = options.expectedProtocolVersion ?? EXPECTED_PROTOCOL_VERSION
    this.requireSupportedMacOs =
      options.requireSupportedMacOs ?? options.requireDarwinKernel22 ?? true
    this.onStateChange = options.onStateChange
  }

  isRunning(): boolean {
    return Boolean(
      this.active && !this.active.closing && !this.active.exited && !this.active.socket.destroyed
    )
  }

  getRuntimeState(): ComputerHelperRuntimeState {
    return {
      running: this.isRunning(),
      starting: this.starting,
      pid: this.active && !this.active.exited ? this.active.pid : null,
      lastError: this.lastError,
      handshake: this.active?.handshake ?? null
    }
  }

  clearError(): void {
    if (this.lastError !== null) {
      this.lastError = null
      this.emitState()
    }
  }

  private emitState(): void {
    this.onStateChange?.(this.getRuntimeState())
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (this.disposed) return
    if (!this.active || this.active.closing || this.active.exited) return
    if (this.idleShutdownMs <= 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      void this.shutdown()
    }, this.idleShutdownMs)
    this.idleTimer.unref?.()
  }

  private assertNotSuperseded(startGen: number): void {
    if (this.disposed) {
      throw new ComputerControlError(
        'computer_disabled',
        'Computer Use helper client has been disposed.'
      )
    }
    if (this.generation !== startGen) {
      throw new ComputerControlError(
        'helper_crashed',
        'Computer Use helper startup was cancelled by shutdown.'
      )
    }
  }

  /**
   * Serialized single-flight RPC invocation. Lazily starts and handshakes the helper on first call.
   */
  call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options?: { timeoutMs?: number }
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(
        new ComputerControlError(
          'computer_disabled',
          'Computer Use helper client has been disposed.'
        )
      )
    }
    const callGen = this.generation

    const run = async (): Promise<T> => {
      this.assertNotSuperseded(callGen)
      this.clearIdleTimer()
      try {
        const conn = await this.ensureConnected(callGen)
        this.assertNotSuperseded(callGen)
        if (method === 'handshake' && conn.handshake) {
          return conn.handshake as T
        }
        const timeoutMs = options?.timeoutMs ?? this.rpcTimeoutMs
        try {
          return (await this.sendRpcOnConnection(conn, method, params, timeoutMs)) as T
        } catch (err) {
          if (err instanceof ComputerControlError && err.code === 'action_timeout') {
            if (!this.disposed && this.generation === callGen) {
              this.lastError = err.message
            }
            await this.teardownConnection(conn, false)
          }
          throw err
        }
      } finally {
        if (!this.disposed) {
          this.armIdleTimer()
        }
      }
    }

    const resultPromise = this.queue.then(run, run)
    this.queue = resultPromise.then(
      () => undefined,
      () => undefined
    )
    return resultPromise
  }

  /**
   * Serialized single-flight RPC invocation that only executes if a helper connection is
   * already running. Never spawns a helper process when idle, closing, or disposed.
   */
  callIfRunning<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options?: { timeoutMs?: number }
  ): Promise<T | null> {
    if (this.disposed || !this.isRunning()) {
      return Promise.resolve(null)
    }
    const callGen = this.generation

    const run = async (): Promise<T | null> => {
      if (this.disposed || this.generation !== callGen) {
        return null
      }
      const conn = this.active
      if (!conn || conn.closing || conn.exited || conn.socket.destroyed) {
        return null
      }
      this.clearIdleTimer()
      try {
        const timeoutMs = options?.timeoutMs ?? this.rpcTimeoutMs
        return (await this.sendRpcOnConnection(conn, method, params, timeoutMs)) as T
      } finally {
        if (!this.disposed) {
          this.armIdleTimer()
        }
      }
    }

    const resultPromise = this.queue.then(run, run)
    this.queue = resultPromise.then(
      () => undefined,
      () => undefined
    )
    return resultPromise
  }

  /**
   * Ensures the helper is connected and handshaked, retrying once if protocolVersion mismatches.
   */
  async ensureHandshake(): Promise<ComputerHandshakeResult> {
    return await this.call<ComputerHandshakeResult>('handshake', {})
  }

  /**
   * Gracefully terminates the active helper process (and cancels any in-flight startup),
   * serialized through the lifecycle queue so concurrent calls cannot spawn duplicate helpers.
   */
  shutdown(): Promise<void> {
    this.generation += 1
    this.clearIdleTimer()
    this.startupAbortController?.abort()

    const currentActive = this.active
    if (currentActive && currentActive.pending.size > 0) {
      this.failPendingOnConnection(
        currentActive,
        new ComputerControlError('helper_crashed', 'Computer Use helper shut down.')
      )
    }

    const runShutdown = async (): Promise<void> => {
      this.clearIdleTimer()
      this.lastError = null
      const conn = this.active
      if (conn) {
        await this.teardownConnection(conn, true)
      }
      if (this.activeTeardowns.size > 0) {
        await Promise.allSettled(Array.from(this.activeTeardowns))
      }
      this.lastError = null
      this.emitState()
    }

    const promise = this.queue.then(runShutdown, runShutdown)
    this.queue = promise.then(
      () => undefined,
      () => undefined
    )
    return promise
  }

  /**
   * Permanently disposes the client, aborting any in-flight startup/RPCs and preventing future spawns.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.shutdown()
  }

  private async ensureConnected(startGen: number): Promise<ActiveHelperConnection> {
    this.assertNotSuperseded(startGen)

    if (this.active && !this.active.closing && !this.active.exited && !this.active.socket.destroyed) {
      return this.active
    }

    if (this.active) {
      await this.teardownConnection(this.active, false)
    }
    if (this.activeTeardowns.size > 0) {
      await Promise.allSettled(Array.from(this.activeTeardowns))
    }
    this.assertNotSuperseded(startGen)

    if (this.requireSupportedMacOs && !isSupportedMacOsHost()) {
      const err = new ComputerControlError(
        'unsupported_capability',
        `Computer Use requires macOS ${COMPUTER_USE_MIN_MACOS_VERSION} or later.`
      )
      this.lastError = err.message
      this.emitState()
      throw err
    }

    const helperPath = this.resolveHelperPath()
    if (!helperPath || !existsSync(helperPath)) {
      const err = new ComputerControlError(
        'helper_unavailable',
        helperPath
          ? `Computer Use helper binary not found at "${helperPath}".`
          : 'Computer Use helper binary path could not be resolved.'
      )
      this.lastError = err.message
      this.emitState()
      throw err
    }

    const abortController = new AbortController()
    this.startupAbortController = abortController
    this.starting = true
    this.lastError = null
    this.emitState()

    try {
      // Attempt startup + handshake; retry once after restart on protocolVersion mismatch.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        this.assertNotSuperseded(startGen)
        const conn = await this.spawnAndConnect(helperPath, startGen, abortController.signal)
        try {
          this.assertNotSuperseded(startGen)
          const handshake = (await this.sendRpcOnConnection(
            conn,
            'handshake',
            {},
            Math.min(this.rpcTimeoutMs, 15_000),
            false,
            abortController.signal
          )) as ComputerHandshakeResult

          if (this.disposed || this.generation !== startGen) {
            await this.teardownConnection(conn, true)
            this.assertNotSuperseded(startGen)
          }

          if (
            handshake &&
            typeof handshake === 'object' &&
            handshake.protocolVersion === this.expectedProtocolVersion
          ) {
            conn.handshake = handshake
            this.active = conn
            this.starting = false
            this.lastError = null
            this.emitState()
            return conn
          }

          const gotVersion =
            handshake && typeof handshake === 'object' ? handshake.protocolVersion : undefined
          await this.teardownConnection(conn, true)

          if (attempt === 0) {
            continue
          }
          throw new ComputerControlError(
            'provider_incompatible',
            `Computer Use helper protocol version mismatch: expected ${this.expectedProtocolVersion}, got ${String(gotVersion)}.`,
            { expectedProtocolVersion: this.expectedProtocolVersion, actualProtocolVersion: gotVersion }
          )
        } catch (err) {
          await this.teardownConnection(conn, false)
          throw err
        }
      }

      throw new ComputerControlError(
        'provider_incompatible',
        `Computer Use helper failed protocol version handshake.`
      )
    } catch (err) {
      this.starting = false
      if (!this.disposed && this.generation === startGen) {
        this.lastError = err instanceof Error ? err.message : String(err)
      }
      this.emitState()
      throw err
    } finally {
      if (this.startupAbortController === abortController) {
        this.startupAbortController = null
      }
    }
  }

  private async spawnAndConnect(
    helperPath: string,
    startGen: number,
    signal: AbortSignal
  ): Promise<ActiveHelperConnection> {
    if (signal.aborted || this.disposed || this.generation !== startGen) {
      this.assertNotSuperseded(startGen)
      throw new ComputerControlError(
        'helper_crashed',
        'Computer Use helper startup was cancelled by shutdown.'
      )
    }

    const tmpDir = createSecureTempDir()
    const sockPath = path.join(tmpDir, 'provider.sock')
    const tokenPath = path.join(tmpDir, 'provider.token')
    const token = randomUUID()

    try {
      writeFileSync(tokenPath, token, { encoding: 'utf8', mode: 0o600 })
      chmodSync(tokenPath, 0o600)
    } catch (err) {
      rmSync(tmpDir, { recursive: true, force: true })
      throw new ComputerControlError(
        'computer_internal_error',
        `Failed to write Computer Use helper token file: ${err instanceof Error ? err.message : String(err)}`
      )
    }

    const child = spawn(helperPath, ['--agent', sockPath, '--token-file', tokenPath], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        TBOAT_COMPUTER_OVERLAY_ENABLED: this.getOverlayEnabled() ? '1' : '0'
      }
    })
    child.unref()

    const procState: {
      exited: boolean
      exitCode: number | null
      exitSignal: NodeJS.Signals | null
      spawnError: Error | null
    } = {
      exited: false,
      exitCode: null,
      exitSignal: null,
      spawnError: null
    }

    let attachedConn: ActiveHelperConnection | null = null

    child.once('error', (err) => {
      procState.spawnError = err
      procState.exited = true
      if (attachedConn) {
        attachedConn.exited = true
      }
    })
    child.once('exit', (code, exitSignal) => {
      procState.exited = true
      procState.exitCode = code
      procState.exitSignal = exitSignal
      if (attachedConn) {
        attachedConn.exited = true
        attachedConn.exitCode = code
        attachedConn.exitSignal = exitSignal
        this.scheduleUnexpectedTeardown(
          attachedConn,
          `Computer Use helper exited unexpectedly (code=${String(code)}, signal=${String(exitSignal)}).`
        )
      }
    })

    const cleanupPreConnect = async (): Promise<void> => {
      if (!procState.exited && child.pid) {
        await this.terminateProcess(child, child.pid, () => procState.exited)
      }
      try {
        rmSync(tmpDir, { recursive: true, force: true })
      } catch {
        // Ignore cleanup errors.
      }
    }

    const deadline = Date.now() + this.startupTimeoutMs
    let socket: Socket | null = null
    let lastConnectErr: Error | null = null

    while (Date.now() < deadline) {
      if (signal.aborted || this.disposed || this.generation !== startGen) {
        await cleanupPreConnect()
        this.assertNotSuperseded(startGen)
        throw new ComputerControlError(
          'helper_crashed',
          'Computer Use helper startup was cancelled by shutdown.'
        )
      }
      if (procState.spawnError) {
        await cleanupPreConnect()
        throw new ComputerControlError(
          'helper_unavailable',
          `Failed to spawn Computer Use helper: ${procState.spawnError.message}`
        )
      }
      if (procState.exited) {
        await cleanupPreConnect()
        throw new ComputerControlError(
          'helper_crashed',
          `Computer Use helper exited during startup (code=${String(procState.exitCode)}, signal=${String(procState.exitSignal)}).`
        )
      }

      try {
        const remaining = Math.max(50, deadline - Date.now())
        socket = await connectUnixSocketOnce(sockPath, Math.min(remaining, 1_000), signal)
        break
      } catch (err) {
        if (signal.aborted || this.disposed || this.generation !== startGen) {
          await cleanupPreConnect()
          this.assertNotSuperseded(startGen)
          throw new ComputerControlError(
            'helper_crashed',
            'Computer Use helper startup was cancelled by shutdown.'
          )
        }
        lastConnectErr = err instanceof Error ? err : new Error(String(err))
        const sleepMs = Math.min(this.startupPollMs, Math.max(0, deadline - Date.now()))
        if (sleepMs > 0) {
          await delayAbortable(sleepMs, signal)
        }
      }
    }

    if (!socket) {
      await cleanupPreConnect()
      if (signal.aborted || this.disposed || this.generation !== startGen) {
        this.assertNotSuperseded(startGen)
        throw new ComputerControlError(
          'helper_crashed',
          'Computer Use helper startup was cancelled by shutdown.'
        )
      }
      throw new ComputerControlError(
        'action_timeout',
        `Timed out after ${this.startupTimeoutMs}ms waiting for Computer Use helper socket (${lastConnectErr?.message ?? 'no socket'}).`
      )
    }

    // Immediately unlink token file upon establishing the Unix socket connection.
    try {
      rmSync(tokenPath, { force: true })
    } catch {
      // Best-effort cleanup.
    }

    const conn: ActiveHelperConnection = {
      child,
      pid: child.pid ?? null,
      socket,
      tmpDir,
      sockPath,
      tokenPath,
      token,
      buffer: '',
      pending: new Map(),
      handshake: null,
      exited: procState.exited,
      exitCode: procState.exitCode,
      exitSignal: procState.exitSignal,
      closing: false,
      teardownPromise: null
    }
    attachedConn = conn

    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      this.handleSocketData(conn, chunk)
    })
    socket.on('error', (err) => {
      this.failPendingOnConnection(
        conn,
        new ComputerControlError('helper_crashed', `Computer Use helper socket error: ${err.message}`)
      )
    })
    socket.on('close', () => {
      this.scheduleUnexpectedTeardown(conn, 'Computer Use helper socket closed unexpectedly.')
    })

    if (conn.exited) {
      await this.teardownConnection(conn, false)
      throw new ComputerControlError(
        'helper_crashed',
        `Computer Use helper exited during startup (code=${String(conn.exitCode)}, signal=${String(conn.exitSignal)}).`
      )
    }

    if (signal.aborted || this.disposed || this.generation !== startGen) {
      await this.teardownConnection(conn, false)
      this.assertNotSuperseded(startGen)
      throw new ComputerControlError(
        'helper_crashed',
        'Computer Use helper startup was cancelled by shutdown.'
      )
    }

    return conn
  }

  private scheduleUnexpectedTeardown(conn: ActiveHelperConnection, reason: string): void {
    this.failPendingOnConnection(conn, new ComputerControlError('helper_crashed', reason))
    if (conn.closing || conn.teardownPromise) {
      return
    }
    void this.teardownConnection(conn, false)
  }

  private handleSocketData(conn: ActiveHelperConnection, chunk: string): void {
    conn.buffer += chunk
    let newlineIdx = conn.buffer.indexOf('\n')
    while (newlineIdx !== -1) {
      const line = conn.buffer.slice(0, newlineIdx).trim()
      conn.buffer = conn.buffer.slice(newlineIdx + 1)
      if (line.length > 0) {
        this.handleResponseLine(conn, line)
      }
      newlineIdx = conn.buffer.indexOf('\n')
    }
  }

  private handleResponseLine(conn: ActiveHelperConnection, line: string): void {
    let msg: Record<string, unknown>
    try {
      const parsed = JSON.parse(line) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      msg = parsed as Record<string, unknown>
    } catch {
      return
    }

    const id = typeof msg.id === 'number' ? msg.id : -1
    const pending = conn.pending.get(id)
    if (!pending) return

    conn.pending.delete(id)
    clearTimeout(pending.timer)
    pending.cleanupAbort?.()

    if (msg.ok === true) {
      pending.resolve(msg.result)
      return
    }

    const errObj =
      msg.error && typeof msg.error === 'object' && !Array.isArray(msg.error)
        ? (msg.error as Record<string, unknown>)
        : {}
    const code = normalizeErrorCode(errObj.code)
    const message =
      typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message
        : `Computer Use helper returned error "${code}".`
    const details =
      errObj.details && typeof errObj.details === 'object' && !Array.isArray(errObj.details)
        ? (errObj.details as Record<string, unknown>)
        : undefined
    pending.reject(new ComputerControlError(code, message, details))
  }

  private failPendingOnConnection(conn: ActiveHelperConnection, err: Error): void {
    if (conn.pending.size === 0) return
    for (const [id, pending] of conn.pending) {
      conn.pending.delete(id)
      clearTimeout(pending.timer)
      pending.cleanupAbort?.()
      pending.reject(err)
    }
  }

  private sendRpcOnConnection(
    conn: ActiveHelperConnection,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    allowWhileClosing = false,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(
        new ComputerControlError('helper_crashed', `Computer Use RPC "${method}" was cancelled.`)
      )
    }
    if ((!allowWhileClosing && conn.closing) || conn.exited || conn.socket.destroyed) {
      return Promise.reject(
        new ComputerControlError('helper_crashed', 'Computer Use helper connection is closed.')
      )
    }

    const id = this.nextRequestId++
    const frame = `${JSON.stringify({ id, method, params, token: conn.token })}\n`

    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        const p = conn.pending.get(id)
        if (!p) return
        conn.pending.delete(id)
        clearTimeout(p.timer)
        p.cleanupAbort?.()
        p.reject(
          new ComputerControlError('helper_crashed', `Computer Use RPC "${method}" was cancelled.`)
        )
      }
      const cleanupAbort = () => {
        signal?.removeEventListener('abort', onAbort)
      }

      const timer = setTimeout(() => {
        conn.pending.delete(id)
        cleanupAbort()
        reject(
          new ComputerControlError(
            'action_timeout',
            `Computer Use RPC "${method}" timed out after ${timeoutMs}ms.`,
            { method, timeoutMs }
          )
        )
      }, Math.max(10, timeoutMs))
      timer.unref?.()

      signal?.addEventListener('abort', onAbort, { once: true })
      conn.pending.set(id, { resolve, reject, timer, cleanupAbort })

      try {
        conn.socket.write(frame, 'utf8', (writeErr) => {
          if (writeErr) {
            const p = conn.pending.get(id)
            if (p) {
              conn.pending.delete(id)
              clearTimeout(p.timer)
              p.cleanupAbort?.()
              p.reject(
                new ComputerControlError(
                  'helper_crashed',
                  `Failed to write RPC "${method}" to helper socket: ${writeErr.message}`
                )
              )
            }
          }
        })
      } catch (err) {
        const p = conn.pending.get(id)
        if (p) {
          conn.pending.delete(id)
          clearTimeout(p.timer)
          p.cleanupAbort?.()
        }
        reject(
          new ComputerControlError(
            'helper_crashed',
            `Failed to write RPC "${method}": ${err instanceof Error ? err.message : String(err)}`
          )
        )
      }
    })
  }

  private teardownConnection(
    conn: ActiveHelperConnection,
    sendTerminate: boolean
  ): Promise<void> {
    if (conn.teardownPromise) {
      return conn.teardownPromise
    }
    conn.closing = true
    const promise = this.runTeardownConnection(conn, sendTerminate).finally(() => {
      this.activeTeardowns.delete(promise)
    })
    conn.teardownPromise = promise
    this.activeTeardowns.add(promise)
    return promise
  }

  private async runTeardownConnection(
    conn: ActiveHelperConnection,
    sendTerminate: boolean
  ): Promise<void> {
    const detachedActive = this.active === conn
    if (detachedActive) {
      this.active = null
    }
    this.clearIdleTimer()
    if (detachedActive) {
      this.emitState()
    }

    if (sendTerminate && !conn.exited && !conn.socket.destroyed && conn.socket.writable) {
      try {
        await this.sendRpcOnConnection(
          conn,
          'terminate',
          {},
          Math.min(500, this.shutdownGraceMs),
          true
        )
      } catch {
        // Proceed with socket close and signal escalation.
      }
    }

    this.failPendingOnConnection(
      conn,
      new ComputerControlError('helper_crashed', 'Computer Use helper shut down.')
    )

    try {
      conn.socket.end()
      conn.socket.destroy()
    } catch {
      // Ignore socket close error.
    }

    if (!conn.exited && conn.pid) {
      await this.terminateProcess(conn.child, conn.pid, () => conn.exited, sendTerminate)
    }

    try {
      rmSync(conn.tmpDir, { recursive: true, force: true })
    } catch {
      // Ignore tmpdir cleanup error.
    }

    this.emitState()
  }

  private async terminateProcess(
    child: ChildProcess,
    pid: number,
    hasExited: () => boolean,
    waitBrieflyBeforeSigterm = false
  ): Promise<void> {
    if (hasExited() || !pid) return

    const waitForExit = (timeoutMs: number): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (hasExited()) {
          resolve(true)
          return
        }
        const onExit = () => {
          clearTimeout(timer)
          resolve(true)
        }
        const timer = setTimeout(() => {
          child.off('exit', onExit)
          resolve(hasExited())
        }, Math.max(10, timeoutMs))
        child.once('exit', onExit)
      })

    if (waitBrieflyBeforeSigterm) {
      const exitedFromTerminateRpc = await waitForExit(Math.min(200, this.shutdownGraceMs))
      if (exitedFromTerminateRpc || hasExited()) {
        return
      }
    }

    safeKillPid(pid, 'SIGTERM')
    const exitedGracefully = await waitForExit(this.shutdownGraceMs)
    if (!exitedGracefully && !hasExited()) {
      safeKillPid(pid, 'SIGKILL')
      await waitForExit(1_000)
    }
  }
}
