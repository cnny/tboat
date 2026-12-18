import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { tMain } from '../i18n.js'

export type JsonRpcId = number | string

export interface JsonRpcNotification {
  method: string
  params?: unknown
}

export interface JsonRpcServerRequest {
  id: JsonRpcId
  method: string
  params?: unknown
}

interface PendingCall {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer?: NodeJS.Timeout
}

export class JsonRpcError extends Error {
  public readonly code: number
  public readonly data: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'JsonRpcError'
    this.code = code
    this.data = data
  }
}

export interface JsonRpcStdioOptions {
  command: string
  args: string[]
  framing?: 'content-length'
  cwd: string
  env: NodeJS.ProcessEnv
  onNotification: (notification: JsonRpcNotification) => void
  onRequest?: (request: JsonRpcServerRequest) => Promise<unknown>
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void
}

export class JsonRpcStdioClient {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<JsonRpcId, PendingCall>()
  private readonly onNotification: (notification: JsonRpcNotification) => void
  private readonly onRequest?: (request: JsonRpcServerRequest) => Promise<unknown>
  private readonly onExit?: (info: {
    code: number | null
    signal: NodeJS.Signals | null
    stderr: string
  }) => void

  private nextId = 1
  private readonly framing: JsonRpcStdioOptions['framing']
  private stdoutBuffer = ''
  private stderrTail = ''
  private closed = false

  constructor(options: JsonRpcStdioOptions) {
    this.framing = options.framing
    this.onNotification = options.onNotification
    this.onRequest = options.onRequest
    this.onExit = options.onExit

    this.child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    if (this.framing === 'content-length') {
      // Copilot's headless SDK counts bytes, including any multi-byte characters.
      let buffer = Buffer.alloc(0)
      this.child.stdout.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        while (buffer.length) {
          const end = buffer.indexOf('\r\n\r\n')
          if (end < 0) return
          const length = /^Content-Length:\s*(\d+)/im.exec(buffer.toString('ascii', 0, end))
          if (!length) return this.failAllPending(new Error('Invalid JSON-RPC header'))
          const next = end + 4 + Number(length[1])
          if (buffer.length < next) return
          this.handleStdoutChunk(buffer.toString('utf8', end + 4, next) + '\n')
          buffer = buffer.subarray(next)
        }
      })
    } else {
      this.child.stdout.setEncoding('utf8')
      this.child.stdout.on('data', (chunk: string) => this.handleStdoutChunk(chunk))
    }

    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-8192)
    })

    this.child.on('error', (err) => {
      this.failAllPending(
        new Error(tMain('rpc.spawnFailed', { command: options.command, error: err.message }))
      )
    })

    this.child.on('exit', (code, signal) => {
      this.closed = true
      const detail = this.stderrTail.trim()
      const msg = detail
        ? tMain('rpc.exitedWithDetail', {
            code: code ?? 'null',
            signal: signal ?? 'null',
            detail: detail.slice(-400)
          })
        : tMain('rpc.exited', { code: code ?? 'null', signal: signal ?? 'null' })
      this.failAllPending(new Error(msg))
      try {
        this.onExit?.({ code, signal, stderr: this.stderrTail })
      } catch {
        // ignore callback errors
      }
    })
  }

  public get isAlive(): boolean {
    return !this.closed && this.child.exitCode === null && !this.child.killed
  }

  public get stderr(): string {
    return this.stderrTail
  }

  public request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = 60_000
  ): Promise<T> {
    if (!this.isAlive) {
      return Promise.reject(new Error(tMain('rpc.sendClosed', { method })))
    }

    const id = this.nextId++
    const payload =
      params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params }

    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs === 0 ? undefined : setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(tMain('rpc.timeout', { method, timeoutMs })))
      }, timeoutMs)
      timer?.unref?.()

      this.pending.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer
      })

      try {
        this.writeJson(payload)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  public notify(method: string, params?: unknown): void {
    if (!this.isAlive) return
    const payload =
      params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params }
    this.writeJson(payload)
  }

  public replyResult(id: JsonRpcId, result: unknown): void {
    if (!this.isAlive) return
    this.writeJson({ jsonrpc: '2.0', id, result })
  }

  public replyError(id: JsonRpcId, code: number, message: string): void {
    if (!this.isAlive) return
    this.writeJson({ jsonrpc: '2.0', id, error: { code, message } })
  }

  public async dispose(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.failAllPending(new Error(tMain('rpc.sessionClosed')))

    try {
      this.child.stdin.end()
    } catch {
      // ignore
    }

    if (this.child.exitCode !== null) return

    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          this.child.kill('SIGKILL')
        } catch {
          // ignore
        }
        resolve()
      }, 1500)
      killTimer.unref?.()

      this.child.once('exit', () => {
        clearTimeout(killTimer)
        resolve()
      })

      try {
        this.child.kill('SIGTERM')
      } catch {
        clearTimeout(killTimer)
        resolve()
      }
    })
  }

  private writeJson(obj: unknown): void {
    const json = JSON.stringify(obj)
    const line = this.framing === 'content-length'
      ? `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`
      : `${json}\n`
    this.child.stdin.write(line, 'utf8')
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk
    while (true) {
      const nlIdx = this.stdoutBuffer.indexOf('\n')
      if (nlIdx === -1) break
      const rawLine = this.stdoutBuffer.slice(0, nlIdx).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(nlIdx + 1)
      if (!rawLine || !rawLine.startsWith('{')) continue

      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(rawLine) as Record<string, unknown>
      } catch {
        continue
      }
      this.dispatchMessage(msg)
    }
  }

  private dispatchMessage(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null
    const hasMethod = typeof msg.method === 'string'

    if (hasId && !hasMethod) {
      // Response to our client->server request
      const id = msg.id as JsonRpcId
      const pending = this.pending.get(id)
      if (!pending) return
      this.pending.delete(id)
      clearTimeout(pending.timer)

      if (msg.error && typeof msg.error === 'object') {
        const err = msg.error as { code?: number; message?: string; data?: unknown }
        pending.reject(
          new JsonRpcError(err.code ?? -32000, err.message ?? `RPC error in ${pending.method}`, err.data)
        )
      } else {
        pending.resolve(msg.result)
      }
      return
    }

    if (hasId && hasMethod) {
      // Server->client request (e.g. approval request)
      const id = msg.id as JsonRpcId
      const method = msg.method as string
      if (!this.onRequest) {
        this.replyError(id, -32601, `Method not handled: ${method}`)
        return
      }
      void Promise.resolve(this.onRequest({ id, method, params: msg.params }))
        .then((result) => {
          this.replyResult(id, result)
        })
        .catch((err) => {
          this.replyError(id, -32000, err instanceof Error ? err.message : String(err))
        })
      return
    }

    if (hasMethod) {
      try {
        this.onNotification({ method: msg.method as string, params: msg.params })
      } catch {
        // Never allow notification handler failure to break reader
      }
    }
  }

  private failAllPending(error: Error): void {
    for (const [, call] of this.pending) {
      clearTimeout(call.timer)
      call.reject(error)
    }
    this.pending.clear()
  }
}
