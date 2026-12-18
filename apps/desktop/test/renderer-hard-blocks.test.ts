import assert from 'node:assert/strict'
import test from 'node:test'
import { extractAuthUrl, stripAnsi, unwrapSoftWrappedUrls } from '../src/renderer/lib/auth-url.ts'
import { isRecognizedSlashCommandInput, parseTypedSlashCommand } from '../src/renderer/lib/composer-slash.ts'
import {
  hasGroupMention,
  resolveActiveGroupMentions,
  shouldAutoAskGroupBot,
  tokenizeGroupMessageMentions
} from '../src/renderer/lib/group-mentions.ts'
import type { MessageMentionTarget, ServerSessionMember } from '../src/renderer/lib/utils.ts'

function member(userId: string, displayName: string): ServerSessionMember {
  return {
    userId,
    displayName,
    email: `${userId}@example.com`,
    role: 'member',
    joinedAt: '2026-01-01T00:00:00.000Z'
  }
}

const BOT = { displayName: '需求助手', handle: 'tboat' }

// ─── P0-10: Group chat CJK @mention boundaries & human-over-bot priority ───

test('group mentions: CJK text immediately following Chinese or ASCII nicknames is matched', () => {
  const members = [
    member('u-zs', '张三'),
    member('u-zsf', '张三丰'),
    member('u-li', 'Li'),
    member('u-lin', 'Lin')
  ]

  // Chinese immediately after Chinese nickname
  assert.equal(hasGroupMention('@张三帮我看下PR', '@张三'), true)
  const r1 = resolveActiveGroupMentions('@张三帮我看下PR', members, BOT)
  assert.deepEqual(r1.mentionedUserIds, ['u-zs'])
  assert.deepEqual(
    r1.mentionTargets.map((t) => `${t.kind}:${t.displayName}`),
    ['user:张三']
  )

  // Chinese immediately after ASCII nickname
  assert.equal(hasGroupMention('@Li的接口文档更新了吗', '@Li'), true)
  const r2 = resolveActiveGroupMentions('@Li的接口文档更新了吗', members, BOT)
  assert.deepEqual(r2.mentionedUserIds, ['u-li'])

  // Sentence-ending punctuation after ASCII nickname still works
  assert.equal(hasGroupMention('Please review @Li.', '@Li'), true)
  assert.equal(hasGroupMention('Wait @Li...', '@Li'), true)

  // ASCII prefix collision MUST still be blocked
  assert.equal(hasGroupMention('@Lin 帮我看下', '@Li'), false)
  assert.equal(hasGroupMention('@Li2 帮我看下', '@Li'), false)
  assert.equal(hasGroupMention('@Li_dev 帮我看下', '@Li'), false)
  assert.equal(hasGroupMention('@Li.wang 帮我看下', '@Li'), false)
  assert.equal(hasGroupMention('@Li-san 帮我看下', '@Li'), false)
  assert.equal(hasGroupMention('contact@Li.com', '@Li'), false)

  // Longest-first span consumption prevents `@张三` matching inside `@张三丰`
  const r3 = resolveActiveGroupMentions('@张三丰帮我看下', members, BOT)
  assert.deepEqual(r3.mentionedUserIds, ['u-zsf'])

  // `@Lin` resolves ONLY `Lin`, not `Li`
  const r4 = resolveActiveGroupMentions('@Lin帮我看下', members, BOT)
  assert.deepEqual(r4.mentionedUserIds, ['u-lin'])
})

test('group mentions: active human members take priority over generic bot keywords', () => {
  const members = [
    member('u-wang', '助手小王'),
    member('u-helper', '助手'),
    member('u-zs', '张三')
  ]

  // Human member named `助手小王` does NOT trigger bot
  const r1 = resolveActiveGroupMentions('@助手小王帮我看下这个接口', members, BOT)
  assert.deepEqual(r1.mentionedUserIds, ['u-wang'])
  assert.equal(
    r1.mentionTargets.some((t) => t.kind === 'bot'),
    false
  )

  // Human member literally named `助手` wins over generic bot keyword when not explicitly picked as bot
  const r2 = resolveActiveGroupMentions('@助手 帮我看下', members, BOT)
  assert.deepEqual(r2.mentionedUserIds, ['u-helper'])
  assert.equal(
    r2.mentionTargets.some((t) => t.kind === 'bot'),
    false
  )

  // Explicit bot pick overrides exact-collision human member
  const picked = new Map<string, MessageMentionTarget>([
    ['@助手', { kind: 'bot', displayName: BOT.displayName, handle: BOT.handle }]
  ])
  const r3 = resolveActiveGroupMentions('@助手 帮我看下', members, BOT, picked)
  assert.deepEqual(r3.mentionedUserIds, [])
  assert.equal(
    r3.mentionTargets.some((t) => t.kind === 'bot'),
    true
  )

  // Mentioning both human `助手小王` and `@tboat` resolves BOTH cleanly (including with leading emoji)
  const r4 = resolveActiveGroupMentions('🔥@助手小王 @tboat 请一起看下', members, BOT)
  assert.deepEqual(r4.mentionedUserIds, ['u-wang'])
  assert.equal(
    r4.mentionTargets.some((t) => t.kind === 'bot'),
    true
  )
})

test('tokenizeGroupMessageMentions: highlights CJK mentions and respects human-over-bot priority', () => {
  const members = [
    member('u-zs', '张三'),
    member('u-li', 'Li'),
    member('u-wang', '助手小王'),
    member('u-helper', '助手')
  ]

  const segs1 = tokenizeGroupMessageMentions('@张三帮我看下PR，@Li的接口文档呢', {
    members,
    botHandle: 'tboat',
    currentUserId: 'u-zs'
  })
  assert.deepEqual(segs1, [
    { text: '@张三', kind: 'mention_me', userId: 'u-zs' },
    { text: '帮我看下PR，', kind: 'text' },
    { text: '@Li', kind: 'mention_user', userId: 'u-li' },
    { text: '的接口文档呢', kind: 'text' }
  ])

  // Human named `助手小王` is highlighted as user, NOT split into `@助手` bot + `小王`
  const segs2 = tokenizeGroupMessageMentions('@助手小王帮我看下', {
    members,
    botHandle: 'tboat',
    currentUserId: 'u-zs'
  })
  assert.deepEqual(segs2, [
    { text: '@助手小王', kind: 'mention_user', userId: 'u-wang' },
    { text: '帮我看下', kind: 'text' }
  ])

  // Human named `助手` wins over generic bot token even if mentionTargets order had bot first
  const segs3 = tokenizeGroupMessageMentions('@tboat 请同步给 @助手', {
    members,
    botHandle: 'tboat',
    currentUserId: 'u-zs',
    mentionTargets: [
      { kind: 'bot', displayName: '助手', handle: 'tboat' },
      { kind: 'user', userId: 'u-helper', displayName: '助手', handle: '助手' }
    ]
  })
  assert.deepEqual(segs3, [
    { text: '@tboat', kind: 'mention_bot', userId: undefined },
    { text: ' 请同步给 ', kind: 'text' },
    { text: '@助手', kind: 'mention_user', userId: 'u-helper' }
  ])

  // Unknown CJK compound `@助手账号` does NOT falsely highlight `@助手` as bot when no such member exists
  const segs4 = tokenizeGroupMessageMentions('@助手账号怎么申请', {
    members: [member('u-zs', '张三')],
    botHandle: 'tboat',
    currentUserId: 'u-zs'
  })
  assert.deepEqual(segs4, [{ text: '@助手账号怎么申请', kind: 'text' }])

  // Legitimate CJK bot mention followed by punctuation or space DOES highlight as bot
  const segs5 = tokenizeGroupMessageMentions('@需求助手，帮我总结下', {
    members: [member('u-zs', '张三')],
    botHandle: 'tboat',
    currentUserId: 'u-zs'
  })
  assert.deepEqual(segs5, [
    { text: '@需求助手', kind: 'mention_bot', userId: undefined },
    { text: '，帮我总结下', kind: 'text' }
  ])
})

test('shouldAutoAskGroupBot: plain attachments with explicit human @mention do not force-inject @bot', () => {
  // User sends `@张三 看下截图` with an image attachment, without clicking Ask @bot or picking a skill
  assert.equal(
    shouldAutoAskGroupBot({
      askBotExplicit: false,
      hasAttachments: true,
      hasSkills: false,
      hasPromptMentions: false,
      hasHumanMentions: true,
      hasBotMention: false
    }),
    false
  )

  // Clicking Ask @bot explicitly DOES trigger bot even when human is mentioned
  assert.equal(
    shouldAutoAskGroupBot({
      askBotExplicit: true,
      hasAttachments: true,
      hasSkills: false,
      hasPromptMentions: false,
      hasHumanMentions: true,
      hasBotMention: false
    }),
    true
  )

  // Attaching a Skill DOES trigger bot even when human is mentioned
  assert.equal(
    shouldAutoAskGroupBot({
      askBotExplicit: false,
      hasAttachments: false,
      hasSkills: true,
      hasPromptMentions: false,
      hasHumanMentions: true,
      hasBotMention: false
    }),
    true
  )

  // Plain attachment with NO human mention continues to route to bot
  assert.equal(
    shouldAutoAskGroupBot({
      askBotExplicit: false,
      hasAttachments: true,
      hasSkills: false,
      hasPromptMentions: false,
      hasHumanMentions: false,
      hasBotMention: false
    }),
    true
  )

  // Plain attachment with BOTH human and bot mentioned triggers bot
  assert.equal(
    shouldAutoAskGroupBot({
      askBotExplicit: false,
      hasAttachments: true,
      hasSkills: false,
      hasPromptMentions: false,
      hasHumanMentions: true,
      hasBotMention: true
    }),
    true
  )
})

// ─── P0-12: ChatCanvas Steer slash command recognition ─────────────────────

test('composer-slash: Unix paths and API paths are NOT misclassified as slash commands', () => {
  const workbenchCommands = [
    { command: '/automation' },
    { command: '/clear' },
    { command: '/model' },
    { command: '/effort' },
    { command: '/export' }
  ]

  // Paths starting with `/` must remain steerable (NOT recognized as slash commands)
  assert.equal(
    isRecognizedSlashCommandInput({
      input: '/Users/foo/bar.ts 顺便改一下',
      matchedNative: null,
      workbenchCommands
    }),
    false
  )
  assert.equal(
    isRecognizedSlashCommandInput({
      input: '/api/v1/orders 缺字段',
      matchedNative: null,
      workbenchCommands
    }),
    false
  )
  assert.equal(
    isRecognizedSlashCommandInput({
      input: '/etc/nginx/nginx.conf',
      matchedNative: null,
      workbenchCommands
    }),
    false
  )

  // Real immediate & workbench commands ARE recognized
  assert.equal(
    isRecognizedSlashCommandInput({
      input: '/compact',
      matchedNative: null,
      workbenchCommands
    }),
    true
  )
  assert.equal(
    isRecognizedSlashCommandInput({
      input: '/fork',
      matchedNative: null,
      workbenchCommands
    }),
    true
  )
  assert.equal(
    isRecognizedSlashCommandInput({
      input: '/mcp',
      matchedNative: null,
      workbenchCommands
    }),
    true
  )
  assert.equal(
    isRecognizedSlashCommandInput({
      input: '/clear',
      matchedNative: null,
      workbenchCommands
    }),
    true
  )
  assert.equal(
    isRecognizedSlashCommandInput({
      input: '/automation every weekday at 9am',
      matchedNative: null,
      workbenchCommands
    }),
    true
  )

  // Matched native command (e.g. `/review check auth`) IS recognized
  assert.equal(
    isRecognizedSlashCommandInput({
      input: '/review check auth',
      matchedNative: { name: 'review' },
      workbenchCommands
    }),
    true
  )

  // Parse helper sanity check
  assert.deepEqual(parseTypedSlashCommand('  /Model  '), { name: 'model', restArgs: '' })
  assert.equal(parseTypedSlashCommand('plain text'), null)
})

// ─── P0-15: AI Account PTY Auth URL extraction ─────────────────────────────

test('extractAuthUrl: supports enterprise SSO/Okta/Keycloak/Feishu without narrow domain whitelist', () => {
  const keycloak =
    'Open browser: https://sso.acme.internal/realms/eng/protocol/openid-connect/auth?client_id=codex-cli&state=s123&code_challenge=abc'
  assert.equal(
    extractAuthUrl(keycloak),
    'https://sso.acme.internal/realms/eng/protocol/openid-connect/auth?client_id=codex-cli&state=s123&code_challenge=abc'
  )

  const okta =
    'Please sign in at https://acme.okta.com/oauth2/default/v1/authorize?client_id=0oa123&response_type=code&state=xyz.'
  assert.equal(
    extractAuthUrl(okta),
    'https://acme.okta.com/oauth2/default/v1/authorize?client_id=0oa123&response_type=code&state=xyz'
  )

  const feishu =
    '请打开飞书授权: https://passport.feishu.cn/suite/passport/oauth/authorize?app_id=cli_a1b2&state=st9'
  assert.equal(
    extractAuthUrl(feishu),
    'https://passport.feishu.cn/suite/passport/oauth/authorize?app_id=cli_a1b2&state=st9'
  )

  // Bespoke enterprise SSO URL without standard auth keywords still passes as fallback
  const bespoke = 'Sign in via corporate gateway: https://gate.internal.corp/enter/9f8a7b'
  assert.equal(extractAuthUrl(bespoke), 'https://gate.internal.corp/enter/9f8a7b')
})

test('extractAuthUrl: excludes help/docs/status/terms/privacy links and does not overwrite real auth URL', () => {
  const ptyOutput = [
    'Open this URL to sign in:',
    'https://auth.openai.com/oauth/authorize?client_id=app_123&code_challenge=xyz&state=abc',
    'Waiting for callback on http://127.0.0.1:1455/auth/callback',
    'Having trouble? See https://help.openai.com/en/articles/99999',
    'Docs: https://docs.openai.com/cli/login',
    'Status: https://status.openai.com/',
    'Terms: https://openai.com/policies/terms-of-use and https://openai.com/privacy',
    'Product page: https://openai.com/codex'
  ].join('\r\n')

  assert.equal(
    extractAuthUrl(ptyOutput),
    'https://auth.openai.com/oauth/authorize?client_id=app_123&code_challenge=xyz&state=abc'
  )

  // Pure doc/help/status/homepage output returns null
  assert.equal(
    extractAuthUrl(
      [
        'https://help.openai.com/en/articles/123',
        'https://docs.anthropic.com/en/docs',
        'https://status.openai.com/',
        'https://policies.google.com/privacy',
        'https://support.google.com/accounts/answer/123',
        'https://openai.com/'
      ].join('\n')
    ),
    null
  )
})

test('extractAuthUrl: rejoins soft-wrapped terminal URLs without gluing prose or device codes', () => {
  const wrapped = [
    '\x1b[36mOpen this URL in your browser:\x1b[0m',
    '\x1b[4mhttps://sso.acme.internal/realms/main/protocol/openid-connect/auth?client_id=tbo\x1b[0m',
    '\x1b[4mat-cli&response_type=code&scope=openid%20profile&code_challenge=XYZ12345&state=a\x1b[0m',
    '\x1b[4mbc987\x1b[0m',
    '',
    'Waiting for authentication...'
  ].join('\r\n')

  assert.equal(stripAnsi('\x1b[36mhello\x1b[0m'), 'hello')
  assert.equal(
    extractAuthUrl(wrapped),
    'https://sso.acme.internal/realms/main/protocol/openid-connect/auth?client_id=tboat-cli&response_type=code&scope=openid%20profile&code_challenge=XYZ12345&state=abc987'
  )

  // Short device URL followed immediately by prose or device code must NOT be corrupted
  const deviceFlow = [
    'Please visit:',
    'https://auth.openai.com/device',
    'Then enter code: ABCD-1234',
    'ABCD-1234'
  ].join('\r\n')
  assert.equal(extractAuthUrl(deviceFlow), 'https://auth.openai.com/device')

  // OAuth URL followed immediately by numbered step or hyphenated prose must NOT be corrupted
  const followedByProse = [
    'https://auth.corp.com/oauth2/authorize?client_id=abc&state=123',
    'One-time code: ABCD-1234',
    '2. Copy the code above'
  ].join('\n')
  assert.equal(
    extractAuthUrl(followedByProse),
    'https://auth.corp.com/oauth2/authorize?client_id=abc&state=123'
  )

  // Unfinished `=` before wrapped token with trailing prose joins ONLY the URL token
  const inlineWrapped = [
    'Visit https://corp.okta.com/oauth2/v1/authorize?client_id=abc&state=',
    'xyz123 to sign in.'
  ].join('\n')
  assert.equal(
    unwrapSoftWrappedUrls(inlineWrapped).includes(
      'https://corp.okta.com/oauth2/v1/authorize?client_id=abc&state=xyz123'
    ),
    true
  )
  assert.equal(
    extractAuthUrl(inlineWrapped),
    'https://corp.okta.com/oauth2/v1/authorize?client_id=abc&state=xyz123'
  )
})
