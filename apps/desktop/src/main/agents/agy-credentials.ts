import { spawn } from 'node:child_process'
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const AGY_KEYCHAIN_SERVICE = 'gemini'
export const AGY_KEYCHAIN_ACCOUNT = 'antigravity'
export const AGY_GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo'
const MAX_AGY_CREDENTIAL_BYTES = 65_536
const MACOS_SECURITY_CMD_LIMIT_BYTES = 4096
const MACOS_KEYCHAIN_PROMPT_TIMEOUT_MS = 60_000
const LINUX_SECRET_TOOL_LIMIT_BYTES = 8191
const GOOGLE_USERINFO_TIMEOUT_MS = 10_000

export interface AgyIdentity {
  issuer: string
  subject: string
  email: string | null
}

export interface ParsedAgyCredential {
  /** Exact raw JSON string for lossless round-trip restoration into agy's native store. */
  contents: string
  authMethod: string
  identity: AgyIdentity | null
  /** Fallback email found in payload (e.g. id_token_email) even when subject isn't in id_token. */
  hintEmail: string | null
  accessToken: string
  refreshToken: string | null
  accessTokenExpiresAt: number | null
}

export interface AgyNativeCredentialBackend {
  readonly kind: 'macos-keychain' | 'linux-secret-tool' | 'token-file' | 'unsupported'
  read(): Promise<ParsedAgyCredential | null>
  /**
   * Compare-and-swap write: verifies the current native credential matches expectedPreviousContents
   * before overwriting, then verifies the updated credential reads back identically.
   */
  write(nextContents: string, expectedPreviousContents: string | null): Promise<void>
}

export interface SecretSealer {
  isAvailable(): boolean
  encrypt(plaintext: string): string
  decrypt(ciphertext: string): string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function decodeStrictUtf8(buf: Buffer): string {
  const decoded = buf.toString('utf8')
  if (!Buffer.from(decoded, 'utf8').equals(buf)) {
    throw new Error('Antigravity credentials could not be decoded as valid UTF-8.')
  }
  return decoded
}

/**
 * Decodes values stored by zalando/go-keyring (used by `agy` CLI):
 * - `go-keyring-base64:<base64>`
 * - `go-keyring-encoded:<hex>`
 * - raw UTF-8 string
 */
export function decodeGoKeyringValue(raw: string): string {
  if (Buffer.byteLength(raw, 'utf8') > MAX_AGY_CREDENTIAL_BYTES) {
    throw new Error('Antigravity credentials exceed maximum supported size.')
  }
  const trimmed = raw.trim()
  if (trimmed.startsWith('go-keyring-base64:')) {
    const b64 = trimmed.slice('go-keyring-base64:'.length)
    const buf = Buffer.from(b64, 'base64')
    if (!b64 || buf.toString('base64') !== b64) {
      throw new Error('Antigravity credentials could not be decoded.')
    }
    return decodeStrictUtf8(buf)
  }
  if (trimmed.startsWith('go-keyring-encoded:')) {
    const hex = trimmed.slice('go-keyring-encoded:'.length)
    if (!/^(?:[\da-f]{2})+$/i.test(hex)) {
      throw new Error('Antigravity credentials could not be decoded.')
    }
    return decodeStrictUtf8(Buffer.from(hex, 'hex'))
  }
  return trimmed
}

/**
 * Encodes a credential JSON payload in the exact `go-keyring-base64:` wire format
 * expected by `agy` on macOS Keychain.
 */
export function encodeGoKeyringBase64(contents: string): string {
  if (Buffer.byteLength(contents, 'utf8') > MAX_AGY_CREDENTIAL_BYTES) {
    throw new Error('Antigravity credentials exceed maximum supported size.')
  }
  return `go-keyring-base64:${Buffer.from(contents, 'utf8').toString('base64')}`
}

function parseGoogleIdentityClaims(raw: unknown): AgyIdentity | null {
  if (!isRecord(raw)) return null
  const sub = typeof raw.sub === 'string' ? raw.sub.trim() : ''
  if (!sub) return null
  const emailVerified = raw.email_verified === true
  const rawEmail = typeof raw.email === 'string' ? raw.email.trim() : ''
  return {
    issuer: 'https://accounts.google.com',
    subject: sub,
    email: emailVerified && rawEmail ? rawEmail : rawEmail || null
  }
}

export function decodeGoogleIdToken(idToken: unknown): AgyIdentity | null {
  if (typeof idToken !== 'string') return null
  const parts = idToken.split('.')
  if (parts.length !== 3 || !parts[1] || !/^[\w-]+$/.test(parts[1])) return null
  try {
    const payload = JSON.parse(decodeStrictUtf8(Buffer.from(parts[1], 'base64url'))) as unknown
    if (!isRecord(payload)) return null
    const iss = String(payload.iss ?? '')
    if (iss !== 'accounts.google.com' && iss !== 'https://accounts.google.com') {
      return null
    }
    return parseGoogleIdentityClaims(payload)
  } catch {
    return null
  }
}

function parseExpiryMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

/**
 * Parses raw `agy` OAuth credential JSON (either wrapped `{ auth_method, token: { ... } }`
 * or flat `{ access_token, refresh_token, expiry }`) while preserving `contents` verbatim.
 */
export function parseAgyCredential(rawContents: string): ParsedAgyCredential {
  if (Buffer.byteLength(rawContents, 'utf8') > MAX_AGY_CREDENTIAL_BYTES) {
    throw new Error('Antigravity credentials exceed maximum supported size.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawContents)
  } catch {
    throw new Error('Antigravity credentials could not be decoded.')
  }
  if (!isRecord(parsed)) {
    throw new Error('Antigravity credentials could not be decoded.')
  }

  const tokenObj =
    !('token' in parsed) && !('auth_method' in parsed) ? parsed : parsed.token
  const authMethod = parsed.auth_method ?? ''
  if (
    typeof authMethod !== 'string' ||
    !isRecord(tokenObj) ||
    typeof tokenObj.access_token !== 'string' ||
    !tokenObj.access_token.trim()
  ) {
    throw new Error('Antigravity credentials could not be decoded.')
  }

  const idToken = parsed.id_token ?? tokenObj.id_token
  const identity = decodeGoogleIdToken(idToken)
  const hintEmail =
    typeof parsed.id_token_email === 'string' && parsed.id_token_email.trim()
      ? parsed.id_token_email.trim()
      : identity?.email ?? null

  return {
    contents: rawContents,
    authMethod,
    identity,
    hintEmail,
    accessToken: tokenObj.access_token.trim(),
    refreshToken:
      typeof tokenObj.refresh_token === 'string' && tokenObj.refresh_token.trim()
        ? tokenObj.refresh_token
        : null,
    accessTokenExpiresAt: parseExpiryMs(tokenObj.expiry)
  }
}

/**
 * Queries Google's OpenID Connect userinfo endpoint when `agy`'s OAuth token lacks an embedded `id_token`.
 */
export async function fetchGoogleUserInfo(
  accessToken: string,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<AgyIdentity> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), GOOGLE_USERINFO_TIMEOUT_MS)
  timer.unref?.()
  try {
    const res = await fetchImpl(AGY_GOOGLE_USERINFO_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json'
      },
      redirect: 'error',
      signal: controller.signal
    })
    if (!res.ok) {
      if (res.status === 401) {
        throw new Error(
          'Google rejected the current Antigravity credential. Run agy once to refresh it, then try again.'
        )
      }
      throw new Error(`Google did not confirm the signed-in Antigravity account (HTTP ${res.status}).`)
    }
    const json = (await res.json()) as unknown
    const identity = parseGoogleIdentityClaims(json)
    if (!identity) {
      throw new Error('Google did not return a valid account identity.')
    }
    return identity
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Google ')) {
      throw err
    }
    throw new Error('Could not reach Google to identify the Antigravity account.')
  } finally {
    clearTimeout(timer)
  }
}

interface ExecResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

function runCommandWithStdin(
  program: string,
  args: string[],
  options: { input?: string; timeoutMs: number; env?: NodeJS.ProcessEnv }
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: options.env ?? process.env
    })

    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
    }, options.timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_AGY_CREDENTIAL_BYTES * 2) {
        stdout += chunk.toString('utf8')
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 32_768) {
        stderr += chunk.toString('utf8')
      }
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })

    if (options.input !== undefined) {
      child.stdin?.end(options.input, 'utf8')
    } else {
      child.stdin?.end()
    }
  })
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    const st = await stat(targetPath)
    return st.isFile()
  } catch {
    return false
  }
}

function createTokenFileBackend(tokenFilePath: string): AgyNativeCredentialBackend {
  return {
    kind: 'token-file',
    async read(): Promise<ParsedAgyCredential | null> {
      try {
        const raw = await readFile(tokenFilePath, 'utf8')
        if (!raw.trim()) return null
        return parseAgyCredential(raw)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') return null
        throw err
      }
    },
    async write(nextContents: string, expectedPreviousContents: string | null): Promise<void> {
      parseAgyCredential(nextContents)
      const current = await this.read()
      if ((current?.contents ?? null) !== (expectedPreviousContents ?? null)) {
        throw new Error(
          'The native Antigravity credential changed during selection; refresh before retrying.'
        )
      }
      await mkdir(path.dirname(tokenFilePath), { recursive: true, mode: 0o700 })
      const tmp = `${tokenFilePath}.tboat-tmp.${process.pid}.${Date.now()}`
      await writeFile(tmp, nextContents, { encoding: 'utf8', mode: 0o600 })
      await chmod(tmp, 0o600).catch(() => undefined)
      await rename(tmp, tokenFilePath)
      const verified = await this.read()
      if (verified?.contents !== nextContents) {
        throw new Error('The Antigravity credential file update could not be verified.')
      }
    }
  }
}

function classifyMacKeychainError(res: ExecResult): Error {
  if (res.timedOut || res.code === 36) {
    return new Error('The macOS Keychain did not answer in time. Unlock it and try again.')
  }
  if (res.code === 51 || res.code === 128) {
    return new Error(
      'TBoat was denied access to agy credentials in macOS Keychain. Allow access when prompted to view or switch accounts.'
    )
  }
  return new Error('The Antigravity macOS Keychain credential could not be accessed.')
}

async function readMacKeychainCredential(): Promise<ParsedAgyCredential | null> {
  const res = await runCommandWithStdin(
    '/usr/bin/security',
    ['find-generic-password', '-s', AGY_KEYCHAIN_SERVICE, '-a', AGY_KEYCHAIN_ACCOUNT, '-w'],
    { timeoutMs: MACOS_KEYCHAIN_PROMPT_TIMEOUT_MS }
  )
  if (!res.timedOut && res.code === 44) {
    return null
  }
  if (!res.timedOut && res.code === 0) {
    const decoded = decodeGoKeyringValue(res.stdout)
    return parseAgyCredential(decoded)
  }
  throw classifyMacKeychainError(res)
}

async function writeMacKeychainCredential(nextContents: string): Promise<void> {
  parseAgyCredential(nextContents)
  const encoded = encodeGoKeyringBase64(nextContents)
  const cmd = `add-generic-password -U -s "${AGY_KEYCHAIN_SERVICE}" -a "${AGY_KEYCHAIN_ACCOUNT}" -w ${encoded}\n`
  if (Buffer.byteLength(cmd, 'utf8') > MACOS_SECURITY_CMD_LIMIT_BYTES) {
    throw new Error('Antigravity credentials exceed the macOS Keychain command size limit.')
  }
  const res = await runCommandWithStdin('/usr/bin/security', ['-i'], {
    input: cmd,
    timeoutMs: MACOS_KEYCHAIN_PROMPT_TIMEOUT_MS
  })
  if (res.timedOut || res.code !== 0) {
    throw classifyMacKeychainError(res)
  }
  const verified = await readMacKeychainCredential()
  if (verified?.contents !== nextContents) {
    throw new Error('The Antigravity macOS Keychain update could not be verified.')
  }
}

async function readLinuxSecretToolCredential(): Promise<ParsedAgyCredential | null> {
  try {
    const res = await runCommandWithStdin(
      'secret-tool',
      ['lookup', 'service', AGY_KEYCHAIN_SERVICE, 'username', AGY_KEYCHAIN_ACCOUNT],
      { timeoutMs: 15_000 }
    )
    if (res.timedOut) throw new Error('The Linux keyring timed out.')
    if (res.code === 0 && res.stdout) {
      return parseAgyCredential(decodeGoKeyringValue(res.stdout))
    }
    if (res.code === 1 && !res.stdout && !res.stderr.trim()) {
      return null
    }
    throw new Error('The Antigravity Linux keyring could not be read.')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return null
    throw err
  }
}

async function writeLinuxSecretToolCredential(nextContents: string): Promise<void> {
  parseAgyCredential(nextContents)
  if (Buffer.byteLength(nextContents, 'utf8') > LINUX_SECRET_TOOL_LIMIT_BYTES) {
    throw new Error('Antigravity credentials exceed the Linux keyring limit.')
  }
  const res = await runCommandWithStdin(
    'secret-tool',
    [
      'store',
      `--label=Password for '${AGY_KEYCHAIN_ACCOUNT}' on '${AGY_KEYCHAIN_SERVICE}'`,
      'service',
      AGY_KEYCHAIN_SERVICE,
      'username',
      AGY_KEYCHAIN_ACCOUNT
    ],
    { input: nextContents, timeoutMs: 15_000 }
  )
  if (res.timedOut || res.code !== 0) {
    throw new Error('The Antigravity Linux keyring could not be updated.')
  }
  const verified = await readLinuxSecretToolCredential()
  if (verified?.contents !== nextContents) {
    throw new Error('The Antigravity Linux keyring update could not be verified.')
  }
}

function shouldForceFileKeyring(env: NodeJS.ProcessEnv): boolean {
  const force = env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE?.trim().toLowerCase()
  if (force === '1' || force === 'true') return true
  const v1 = env.AGY_USE_FILE_KEYRING?.trim().toLowerCase()
  const v2 = env.GEMINI_FORCE_FILE_STORAGE?.trim().toLowerCase()
  return v1 === '1' || v1 === 'true' || v2 === '1' || v2 === 'true'
}

export function createAgyNativeCredentialBackend(options?: {
  homeDir?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}): AgyNativeCredentialBackend {
  const homeDir = options?.homeDir ?? os.homedir()
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const agyCliDir = path.join(homeDir, '.gemini', 'antigravity-cli')
  const tokenFilePath = path.join(agyCliDir, 'antigravity-oauth-token')
  const fallbackMarkerPath = path.join(agyCliDir, 'cache', 'antigravity-keyring-unavailable')
  const fileBackend = createTokenFileBackend(tokenFilePath)

  if (shouldForceFileKeyring(env)) {
    return fileBackend
  }

  if (platform === 'darwin') {
    return {
      kind: 'macos-keychain',
      async read(): Promise<ParsedAgyCredential | null> {
        if (await fileExists(fallbackMarkerPath)) {
          return fileBackend.read()
        }
        const fromKeychain = await readMacKeychainCredential()
        if (fromKeychain) return fromKeychain
        return fileBackend.read()
      },
      async write(nextContents: string, expectedPreviousContents: string | null): Promise<void> {
        parseAgyCredential(nextContents)
        if (await fileExists(fallbackMarkerPath)) {
          await fileBackend.write(nextContents, expectedPreviousContents)
          return
        }
        const current = await this.read()
        if ((current?.contents ?? null) !== (expectedPreviousContents ?? null)) {
          throw new Error(
            'The native Antigravity credential changed during selection; refresh before retrying.'
          )
        }
        const fromKeychain = await readMacKeychainCredential()
        if (fromKeychain) {
          if (fromKeychain.contents !== expectedPreviousContents) {
            throw new Error(
              'The native Antigravity credential changed during selection; refresh before retrying.'
            )
          }
          await writeMacKeychainCredential(nextContents)
          return
        }
        // If no keychain entry exists yet, check whether file backend holds the credential; otherwise write to Keychain.
        const fromFile = await fileBackend.read()
        if (fromFile) {
          await fileBackend.write(nextContents, expectedPreviousContents)
          return
        }
        await writeMacKeychainCredential(nextContents)
      }
    }
  }

  if (platform === 'linux') {
    return {
      kind: 'linux-secret-tool',
      async read(): Promise<ParsedAgyCredential | null> {
        if (await fileExists(fallbackMarkerPath)) {
          return fileBackend.read()
        }
        const fromKeyring = await readLinuxSecretToolCredential()
        if (fromKeyring) return fromKeyring
        return fileBackend.read()
      },
      async write(nextContents: string, expectedPreviousContents: string | null): Promise<void> {
        parseAgyCredential(nextContents)
        if (await fileExists(fallbackMarkerPath)) {
          await fileBackend.write(nextContents, expectedPreviousContents)
          return
        }
        const current = await this.read()
        if ((current?.contents ?? null) !== (expectedPreviousContents ?? null)) {
          throw new Error(
            'The native Antigravity credential changed during selection; refresh before retrying.'
          )
        }
        const fromKeyring = await readLinuxSecretToolCredential()
        if (fromKeyring) {
          await writeLinuxSecretToolCredential(nextContents)
          return
        }
        await fileBackend.write(nextContents, expectedPreviousContents)
      }
    }
  }

  // Windows: support file-based credential store if present; native Windows Credential Manager
  // requires a native addon not bundled in TBoat yet.
  return {
    kind: 'token-file',
    async read(): Promise<ParsedAgyCredential | null> {
      return fileBackend.read()
    },
    async write(nextContents: string, expectedPreviousContents: string | null): Promise<void> {
      await fileBackend.write(nextContents, expectedPreviousContents)
    }
  }
}

export function createPlaintextFallbackSealer(): SecretSealer {
  return {
    isAvailable: () => true,
    encrypt: (plaintext: string) => Buffer.from(plaintext, 'utf8').toString('base64'),
    decrypt: (ciphertext: string) => Buffer.from(ciphertext, 'base64').toString('utf8')
  }
}
