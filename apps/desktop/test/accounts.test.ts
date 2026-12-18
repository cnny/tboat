import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  AgentAccountManager,
  parseCodexAuthIdentityFromJson
} from '../src/main/agents/accounts.js'
import {
  decodeGoKeyringValue,
  encodeGoKeyringBase64,
  parseAgyCredential,
  type AgyNativeCredentialBackend,
  type ParsedAgyCredential,
  type SecretSealer
} from '../src/main/agents/agy-credentials.js'
import { QuotaManager } from '../src/main/agents/quota.js'
import { DEFAULT_APP_SETTINGS } from '../src/main/settings/store.js'
import type { LazyTerminalManager } from '../src/main/terminal/pty-manager.js'
import type { AgentKind, TerminalCreateInput } from '../src/shared/types.js'

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

function makeCodexAuthPayload(opts: {
  email: string
  accountId: string
  planType?: string
  orgName?: string
  expSec?: number
  refreshToken?: string
}): string {
  const exp = opts.expSec ?? Math.floor(Date.now() / 1000) + 3600
  const idToken = makeJwt({
    email: opts.email,
    exp,
    'https://api.openai.com/auth': {
      chatgpt_account_id: opts.accountId,
      chatgpt_plan_type: opts.planType ?? 'plus',
      ...(opts.orgName ? { organization_name: opts.orgName } : {})
    }
  })
  const accessToken = makeJwt({
    email: opts.email,
    exp,
    'https://api.openai.com/auth': {
      chatgpt_account_id: opts.accountId,
      chatgpt_plan_type: opts.planType ?? 'plus'
    }
  })
  return JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      access_token: accessToken,
      id_token: idToken,
      refresh_token: opts.refreshToken ?? `rt-${opts.accountId}`,
      account_id: opts.accountId
    }
  })
}

function makeAgyCredentialPayload(opts: {
  email?: string | null
  sub?: string | null
  accessToken: string
  refreshToken: string
  includeIdToken?: boolean
}): string {
  const idToken =
    opts.includeIdToken !== false && opts.sub
      ? makeJwt({
          iss: 'https://accounts.google.com',
          sub: opts.sub,
          email: opts.email ?? undefined,
          email_verified: true
        })
      : undefined
  return JSON.stringify({
    auth_method: 'oauth-personal',
    ...(idToken ? { id_token: idToken } : {}),
    ...(opts.email ? { id_token_email: opts.email } : {}),
    token: {
      access_token: opts.accessToken,
      token_type: 'Bearer',
      refresh_token: opts.refreshToken,
      expiry: new Date(Date.now() + 3600_000).toISOString()
    }
  })
}

function createMockSealer(): SecretSealer {
  return {
    isAvailable: () => true,
    encrypt: (plaintext: string) => `SEALED:${Buffer.from(plaintext, 'utf8').toString('base64')}`,
    decrypt: (ciphertext: string) => {
      assert.ok(ciphertext.startsWith('SEALED:'), 'expected sealed ciphertext prefix')
      return Buffer.from(ciphertext.slice('SEALED:'.length), 'base64').toString('utf8')
    }
  }
}

function createMemoryAgyBackend(initialRaw: string | null): {
  backend: AgyNativeCredentialBackend
  getRaw: () => string | null
  setRaw: (next: string | null) => void
  writeCount: () => number
} {
  let raw = initialRaw
  let writes = 0
  return {
    getRaw: () => raw,
    setRaw: (next) => {
      raw = next
    },
    writeCount: () => writes,
    backend: {
      kind: 'macos-keychain',
      async read(): Promise<ParsedAgyCredential | null> {
        return raw ? parseAgyCredential(raw) : null
      },
      async write(nextContents: string, expectedPreviousContents: string | null): Promise<void> {
        if ((raw ?? null) !== (expectedPreviousContents ?? null)) {
          throw new Error(
            'The native Antigravity credential changed during selection; refresh before retrying.'
          )
        }
        parseAgyCredential(nextContents)
        raw = nextContents
        writes += 1
      }
    }
  }
}

test('parseCodexAuthIdentityFromJson parses ChatGPT OAuth JWTs, workspaces, API keys, and missing auth', () => {
  const raw = JSON.parse(
    makeCodexAuthPayload({
      email: 'alice@company.com',
      accountId: 'acct-alice',
      planType: 'team',
      orgName: 'Acme Corp'
    })
  )
  const parsed = parseCodexAuthIdentityFromJson(raw)
  assert.equal(parsed.hasAuth, true)
  assert.equal(parsed.authKind, 'oauth')
  assert.equal(parsed.email, 'alice@company.com')
  assert.equal(parsed.providerAccountId, 'acct-alice')
  assert.equal(parsed.planType, 'Team')
  assert.equal(parsed.workspaceLabel, 'Acme Corp')
  assert.equal(parsed.needsSignIn, false)

  const apiKeyParsed = parseCodexAuthIdentityFromJson({
    auth_mode: 'apikey',
    OPENAI_API_KEY: 'sk-test-123'
  })
  assert.equal(apiKeyParsed.hasAuth, true)
  assert.equal(apiKeyParsed.authKind, 'api-key')
  assert.equal(apiKeyParsed.planType, 'API Key')
  assert.equal(apiKeyParsed.needsSignIn, false)

  const emptyParsed = parseCodexAuthIdentityFromJson({})
  assert.equal(emptyParsed.hasAuth, false)
  assert.equal(emptyParsed.needsSignIn, true)
})

test('go-keyring base64/hex codec and parseAgyCredential round-trip losslessly', () => {
  const payload = makeAgyCredentialPayload({
    email: 'dev@gmail.com',
    sub: 'google-sub-123',
    accessToken: 'ya29.test-access',
    refreshToken: '1//test-refresh'
  })

  const encodedB64 = encodeGoKeyringBase64(payload)
  assert.ok(encodedB64.startsWith('go-keyring-base64:'))
  assert.equal(decodeGoKeyringValue(encodedB64), payload)

  const encodedHex = `go-keyring-encoded:${Buffer.from(payload, 'utf8').toString('hex')}`
  assert.equal(decodeGoKeyringValue(encodedHex), payload)
  assert.equal(decodeGoKeyringValue(payload), payload)

  const parsed = parseAgyCredential(payload)
  assert.equal(parsed.contents, payload)
  assert.equal(parsed.authMethod, 'oauth-personal')
  assert.equal(parsed.identity?.subject, 'google-sub-123')
  assert.equal(parsed.identity?.email, 'dev@gmail.com')
  assert.equal(parsed.accessToken, 'ya29.test-access')
  assert.equal(parsed.refreshToken, '1//test-refresh')
})

test('AgentAccountManager Codex lifecycle: add, deduplicate, switch with refreshed token write-back, reauth, rename, remove, and inactive quotas', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-accounts-test-'))
  try {
    const userDataPath = path.join(tmpRoot, 'user-data')
    const homeDir = path.join(tmpRoot, 'home')
    const spaceCodexHome = path.join(tmpRoot, 'space-codex-home')
    await mkdir(path.join(homeDir, '.codex'), { recursive: true })
    await mkdir(spaceCodexHome, { recursive: true })

    // System default (~/.codex/auth.json)
    await writeFile(
      path.join(homeDir, '.codex', 'auth.json'),
      makeCodexAuthPayload({
        email: 'sys@example.com',
        accountId: 'acct-sys',
        planType: 'plus'
      }),
      'utf8'
    )

    const terminalCalls: Array<{
      input: TerminalCreateInput
      loginCodexHome?: string
      executable?: { file: string; args: string[] }
    }> = []
    const killedPtys: string[] = []
    const mockTerminal = {
      create: async (
        input: TerminalCreateInput,
        loginCodexHome?: string,
        executable?: { file: string; args: string[] }
      ) => {
        terminalCalls.push({ input, loginCodexHome, executable })
        return { ok: true, ptyId: `pty-${terminalCalls.length}`, cwd: input.cwd ?? homeDir, backend: 'script' as const }
      },
      kill: (ptyId: string) => {
        killedPtys.push(ptyId)
        return true
      }
    } as unknown as LazyTerminalManager

    const switchedEvents: AgentKind[] = []
    const whamRequests: string[] = []
    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const acct = headers['ChatGPT-Account-Id'] ?? 'unknown'
      whamRequests.push(acct)
      const usedPct = acct === 'acct-sys' ? 22 : acct === 'acct-work' ? 68 : 10
      return new Response(
        JSON.stringify({
          plan_type: acct === 'acct-work' ? 'pro' : 'plus',
          rate_limit: {
            primary_window: {
              used_percent: usedPct,
              limit_window_seconds: 18_000,
              reset_at: Math.floor(Date.now() / 1000) + 3600
            },
            secondary_window: {
              used_percent: Math.min(100, usedPct + 12),
              limit_window_seconds: 604_800,
              reset_at: Math.floor(Date.now() / 1000) + 86_400
            }
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }

    const manager = new AgentAccountManager({
      userDataPath,
      homeDir,
      getSettings: () => DEFAULT_APP_SETTINGS,
      getSpaceCodexHomeDirs: () => [spaceCodexHome],
      terminalManager: mockTerminal,
      sealer: createMockSealer(),
      agyBackend: createMemoryAgyBackend(null).backend,
      fetchImpl: mockFetch,
      onAccountSwitched: (provider) => {
        switchedEvents.push(provider)
      }
    })

    await manager.init()

    // 1. Initial list shows System Default active
    const initial = await manager.listAccounts()
    assert.equal(initial.providers.codex.activeAccountId, null)
    assert.equal(initial.providers.codex.systemDefault?.hasAuth, true)
    assert.equal(initial.providers.codex.systemDefault?.email, 'sys@example.com')
    assert.equal(initial.providers.codex.systemDefault?.active, true)
    assert.equal(manager.getActiveCodexAccountKeySync(), 'system')

    // 2. Add managed Codex account via interactive login
    const startAdd = await manager.addAccount({ provider: 'codex', mode: 'login' })
    assert.equal(startAdd.ok, true)
    assert.ok(startAdd.loginSessionId)
    assert.ok(startAdd.ptyId)
    const loginCodexHome = terminalCalls[0]?.loginCodexHome
    assert.ok(loginCodexHome, 'expected isolated CODEX_HOME for codex login')
    assert.equal(terminalCalls[0]?.input.extraEnv?.CODEX_HOME, undefined)
    assert.deepEqual(terminalCalls[0]?.executable?.args, ['login'])

    // Simulate `codex login` writing auth.json into loginCodexHome
    await writeFile(
      path.join(loginCodexHome!, 'auth.json'),
      makeCodexAuthPayload({
        email: 'work@company.com',
        accountId: 'acct-work',
        planType: 'pro',
        orgName: 'WorkOrg'
      }),
      'utf8'
    )

    const finishAdd = await manager.finishLogin({
      provider: 'codex',
      loginSessionId: startAdd.loginSessionId!
    })
    assert.equal(finishAdd.ok, true)
    assert.equal(finishAdd.switched, true)
    const workAccountId = finishAdd.accountId!
    assert.ok(workAccountId)
    assert.equal(finishAdd.state.providers.codex.activeAccountId, workAccountId)
    assert.equal(finishAdd.state.providers.codex.accounts.length, 1)
    assert.equal(finishAdd.state.providers.codex.accounts[0]?.email, 'work@company.com')
    assert.equal(finishAdd.state.providers.codex.accounts[0]?.planType, 'Pro')
    assert.equal(manager.getActiveCodexAccountKeySync(), `managed:${workAccountId}`)
    assert.equal(switchedEvents.at(-1), 'codex')

    // Verify space codex-home/auth.json now points to work account
    const bridgedWorkRaw = await readFile(path.join(spaceCodexHome, 'auth.json'), 'utf8')
    assert.ok(bridgedWorkRaw.includes('acct-work'))

    // 3. Simulate Codex refreshing token as a regular file inside spaceCodexHome, then switch to System Default
    await rm(path.join(spaceCodexHome, 'auth.json'), { force: true })
    await writeFile(
      path.join(spaceCodexHome, 'auth.json'),
      makeCodexAuthPayload({
        email: 'work@company.com',
        accountId: 'acct-work',
        planType: 'pro',
        refreshToken: 'rt-work-refreshed'
      }),
      'utf8'
    )
    const future = new Date(Date.now() + 60_000)
    await utimes(path.join(spaceCodexHome, 'auth.json'), future, future)

    const switchToSys = await manager.selectAccount({ provider: 'codex', accountId: null })
    assert.equal(switchToSys.ok, true)
    assert.equal(switchToSys.switched, true)
    assert.equal(switchToSys.state.providers.codex.activeAccountId, null)
    // Verify refreshed token was written back to work account's managed home
    const workAuthAfterSwitch = await readFile(path.join(loginCodexHome!, 'auth.json'), 'utf8')
    assert.ok(workAuthAfterSwitch.includes('rt-work-refreshed'))
    // Verify space codex-home now points to System Default
    const bridgedSysRaw = await readFile(path.join(spaceCodexHome, 'auth.json'), 'utf8')
    assert.ok(bridgedSysRaw.includes('acct-sys'))

    // 4. Refresh inactive account quotas (fetches WHAM for both System Default & Work account)
    const withQuotas = await manager.refreshInactiveQuotas({ provider: 'codex', force: true })
    assert.equal(withQuotas.providers.codex.systemDefault?.quota?.sessionUsedPercent, 22)
    assert.equal(withQuotas.providers.codex.accounts[0]?.quota?.sessionUsedPercent, 68)
    assert.ok(whamRequests.includes('acct-sys'))
    assert.ok(whamRequests.includes('acct-work'))

    // 5. Reauthenticate via staging home and cancel leaves original credentials intact & cleans up staging dir
    const startReauth = await manager.reauthenticateAccount({
      provider: 'codex',
      accountId: workAccountId
    })
    assert.equal(startReauth.ok, true)
    const stagingHome = terminalCalls[1]?.loginCodexHome!
    assert.ok(stagingHome.includes('reauth-staging-'))
    const cancelled = await manager.cancelLogin({
      provider: 'codex',
      loginSessionId: startReauth.loginSessionId
    })
    assert.equal(cancelled.ok, true)
    assert.ok(killedPtys.includes(startReauth.ptyId!))
    const stagingExists = await stat(stagingHome).then(() => true).catch(() => false)
    assert.equal(stagingExists, false)

    // 6. Rename managed account
    const renamed = await manager.renameAccount({
      provider: 'codex',
      accountId: workAccountId,
      displayName: 'Work Pro'
    })
    assert.equal(renamed.ok, true)
    assert.equal(renamed.state.providers.codex.accounts[0]?.label, 'Work Pro')
    assert.equal(renamed.state.providers.codex.accounts[0]?.displayName, 'Work Pro')

    // 7. Select managed account then remove it -> automatically falls back to System Default & deletes managed home
    await manager.selectAccount({ provider: 'codex', accountId: workAccountId })
    const removed = await manager.removeAccount({ provider: 'codex', accountId: workAccountId })
    assert.equal(removed.ok, true)
    assert.equal(removed.switched, true)
    assert.equal(removed.state.providers.codex.activeAccountId, null)
    assert.equal(removed.state.providers.codex.accounts.length, 0)
    const managedDirExists = await stat(path.dirname(loginCodexHome!)).then(() => true).catch(() => false)
    assert.equal(managedDirExists, false)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

test('AgentAccountManager Antigravity vault: encrypted storage, save-current with userinfo lookup, isolated login, space-token switching, and active-remove guard', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-agy-accounts-test-'))
  try {
    const userDataPath = path.join(tmpRoot, 'user-data')
    const homeDir = path.join(tmpRoot, 'home')
    const spaceAgyTokenPath = path.join(tmpRoot, 'space-agy', 'antigravity-cli', 'antigravity-oauth-token')
    await mkdir(homeDir, { recursive: true })

    // Account A has NO id_token, so Google userinfo lookup is exercised!
    const credA = makeAgyCredentialPayload({
      email: null,
      sub: null,
      accessToken: 'ya29.token-a',
      refreshToken: '1//refresh-a',
      includeIdToken: false
    })
    const credB = makeAgyCredentialPayload({
      email: 'bob@company.com',
      sub: 'sub-bob',
      accessToken: 'ya29.token-b',
      refreshToken: '1//refresh-b',
      includeIdToken: true
    })

    const agyStore = createMemoryAgyBackend(credA)
    const switchedEvents: AgentKind[] = []
    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (headers.Authorization === 'Bearer ya29.token-a') {
        return new Response(
          JSON.stringify({ sub: 'sub-alice', email: 'alice@gmail.com', email_verified: true }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('Unauthorized', { status: 401 })
    }
    const agyTerminalCalls: Array<{
      input: TerminalCreateInput
      executable?: { file: string; args: string[] }
    }> = []
    const mockTerminal = {
      create: async (
        input: TerminalCreateInput,
        _loginCodexHome?: string,
        executable?: { file: string; args: string[] }
      ) => {
        agyTerminalCalls.push({ input, executable })
        return {
          ok: true,
          ptyId: `pty-agy-${agyTerminalCalls.length}`,
          cwd: input.cwd ?? homeDir,
          backend: 'script' as const
        }
      },
      kill: () => true
    } as unknown as LazyTerminalManager

    const manager = new AgentAccountManager({
      userDataPath,
      homeDir,
      getSettings: () => DEFAULT_APP_SETTINGS,
      getSpaceAgyTokenPaths: () => [spaceAgyTokenPath],
      terminalManager: mockTerminal,
      sealer: createMockSealer(),
      agyBackend: agyStore.backend,
      fetchImpl: mockFetch,
      onAccountSwitched: (provider) => {
        switchedEvents.push(provider)
      }
    })

    await manager.init()

    // 1. Probing native detects unsaved Account A
    const probed = await manager.listAccounts({ provider: 'antigravity', probeNative: true })
    assert.equal(probed.providers.antigravity.accounts.length, 0)
    assert.ok(probed.providers.antigravity.unsavedNativeAccount)

    // 2. Explicit save-current imports native Account A into encrypted vault (resolving alice@gmail.com via userinfo)
    const savedA = await manager.addAccount({ provider: 'antigravity', mode: 'save-current' })
    assert.equal(savedA.ok, true)
    assert.equal(savedA.accountLabel, 'alice@gmail.com')
    assert.equal(savedA.state.providers.antigravity.accounts.length, 1)
    const aliceId = savedA.accountId!
    assert.equal(savedA.state.providers.antigravity.activeAccountId, aliceId)
    assert.equal(agyStore.writeCount(), 0, 'native Antigravity store must remain untouched')

    // Verify vault file on disk contains SEALED ciphertext and NEVER plaintext access_token
    const rawVaultDisk = await readFile(
      path.join(userDataPath, 'agent-accounts', 'antigravity-vault.json'),
      'utf8'
    )
    assert.ok(rawVaultDisk.includes('SEALED:'))
    assert.equal(rawVaultDisk.includes('ya29.token-a'), false)
    assert.equal(rawVaultDisk.includes('1//refresh-a'), false)

    // Verify space token path received Alice's credentials
    assert.deepEqual(JSON.parse(await readFile(spaceAgyTokenPath, 'utf8')), JSON.parse(credA))

    // 3. Start isolated login for Bob (must force file token storage in staging home without mutating native store)
    const startAdd = await manager.addAccount({ provider: 'antigravity', mode: 'login' })
    assert.equal(startAdd.ok, true)
    assert.ok(startAdd.loginSessionId)
    assert.ok(startAdd.ptyId)
    const stagingHome = agyTerminalCalls[0]?.input.extraEnv?.HOME
    assert.ok(stagingHome, 'expected isolated staging HOME for agy login')
    assert.equal(agyTerminalCalls[0]?.input.extraEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true')

    // Simulate user signing into Bob inside isolated `agy` terminal, then finishLogin
    const stagedTokenPath = path.join(stagingHome!, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    await mkdir(path.dirname(stagedTokenPath), { recursive: true })
    await writeFile(stagedTokenPath, credB, 'utf8')
    const finishB = await manager.finishLogin({
      provider: 'antigravity',
      loginSessionId: startAdd.loginSessionId!
    })
    assert.equal(finishB.ok, true)
    assert.equal(finishB.state.providers.antigravity.accounts.length, 2)
    const bobId = finishB.accountId!
    assert.equal(finishB.state.providers.antigravity.activeAccountId, bobId)
    assert.deepEqual(JSON.parse(await readFile(spaceAgyTokenPath, 'utf8')), JSON.parse(credB))
    const stagingExists = await stat(stagingHome!).then(() => true).catch(() => false)
    assert.equal(stagingExists, false)
    const genAfterAdd = manager.getActiveAgyAccountKeySync()

    // 4. Switch from Bob back to Alice -> space token is updated to Alice, native store stays untouched & generation bumps
    const switchedToAlice = await manager.selectAccount({
      provider: 'antigravity',
      accountId: aliceId
    })
    assert.equal(switchedToAlice.ok, true)
    assert.equal(switchedToAlice.switched, true)
    assert.deepEqual(JSON.parse(await readFile(spaceAgyTokenPath, 'utf8')), JSON.parse(credA))
    assert.equal(agyStore.getRaw(), credA)
    assert.equal(agyStore.writeCount(), 0)
    assert.notEqual(manager.getActiveAgyAccountKeySync(), genAfterAdd)
    assert.equal(switchedEvents.at(-1), 'antigravity')

    // 5. Removing currently active Alice is blocked (Orca safety rule)
    const removeActive = await manager.removeAccount({
      provider: 'antigravity',
      accountId: aliceId
    })
    assert.equal(removeActive.ok, false)
    assert.ok(removeActive.error)

    // 6. Removing inactive Bob succeeds
    const removeInactive = await manager.removeAccount({
      provider: 'antigravity',
      accountId: bobId
    })
    assert.equal(removeInactive.ok, true)
    assert.equal(removeInactive.state.providers.antigravity.accounts.length, 1)
    assert.equal(removeInactive.state.providers.antigravity.accounts[0]?.id, aliceId)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

test('QuotaManager.onAccountChanged resets only the switched provider and leaves the other provider intact', async () => {
  let codexCalls = 0
  let agyCalls = 0
  const qm = new QuotaManager({
    getSettings: () => DEFAULT_APP_SETTINGS,
    isWindowActive: () => true,
    readCodexRateLimits: async () => {
      codexCalls += 1
      return {
        account: { email: codexCalls === 1 ? 'a@test.com' : 'b@test.com', planType: 'plus' },
        rateLimits: {
          primary: { usedPercent: codexCalls === 1 ? 15 : 85, windowDurationMins: 300 },
          secondary: { usedPercent: codexCalls === 1 ? 25 : 40, windowDurationMins: 10080 }
        }
      }
    },
    probeAgyUsage: async () => {
      agyCalls += 1
      return {
        ok: true,
        binaryPath: '/usr/local/bin/agy',
        stdout: '{}',
        stderr: '',
        exitCode: 0,
        command: 'usage',
        parsedJson: {
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  buckets: [
                    {
                      id: 'gemini-5h',
                      name: 'Five Hour Limit Remaining',
                      window: '5h',
                      remaining_fraction: 0.7,
                      reset_time: new Date(Date.now() + 3600_000).toISOString()
                    }
                  ]
                }
              ]
            }
          }
        },
        checkedAt: Date.now(),
        error: null,
        failureKind: null
      }
    }
  })

  try {
    await qm.refresh({ force: true })
    assert.equal(codexCalls, 1)
    assert.equal(agyCalls, 1)
    assert.equal(qm.getState().providers.codex.accountLabel, 'a@test.com')
    assert.equal(qm.getState().providers.codex.session?.usedPercent, 15)
    assert.equal(qm.getState().providers.antigravity.status, 'ok')

    // Switch Codex account -> resets Codex snapshot, leaves Antigravity snapshot intact
    qm.onAccountChanged('codex')
    assert.equal(qm.getState().providers.codex.status, 'idle')
    assert.equal(qm.getState().providers.antigravity.status, 'ok')

    // Refresh Codex picks up Account B's quota without touching Antigravity
    await qm.refresh({ provider: 'codex', force: true })
    assert.equal(codexCalls, 2)
    assert.equal(agyCalls, 1)
    assert.equal(qm.getState().providers.codex.accountLabel, 'b@test.com')
    assert.equal(qm.getState().providers.codex.session?.usedPercent, 85)
    assert.equal(qm.getState().providers.antigravity.status, 'ok')
  } finally {
    qm.dispose()
  }
})
