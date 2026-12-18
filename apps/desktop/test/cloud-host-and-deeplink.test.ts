import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_CLOUD_BASE_DOMAIN,
  buildCloudConsoleUrl,
  buildCloudWorkspaceUrl,
  extractCloudCompanyCode,
  extractTboatDeepLinkFromArgv,
  parseTboatDeepLink,
  resolveCloudHostingConfig
} from '../src/shared/cloud-host.js'

test('resolveCloudHostingConfig defaults to tboat.work and supports custom or white-label disabled overrides', () => {
  assert.equal(DEFAULT_CLOUD_BASE_DOMAIN, 'tboat.work')

  assert.deepEqual(resolveCloudHostingConfig({}), {
    enabled: true,
    baseDomain: 'tboat.work',
    consoleUrl: 'https://console.tboat.work',
    protocol: 'https'
  })

  assert.deepEqual(
    resolveCloudHostingConfig({
      TBOAT_CLOUD_BASE_DOMAIN: '  MyTeam.Example.COM  '
    }),
    {
      enabled: true,
      baseDomain: 'myteam.example.com',
      consoleUrl: 'https://console.myteam.example.com',
      protocol: 'https'
    }
  )

  assert.deepEqual(
    resolveCloudHostingConfig({
      TBOAT_CLOUD_BASE_DOMAIN: 'tboat.local:3100',
      TBOAT_CLOUD_PROTOCOL: 'http',
      TBOAT_CLOUD_CONSOLE_URL: 'http://portal.tboat.local:3100/'
    }),
    {
      enabled: true,
      baseDomain: 'tboat.local:3100',
      consoleUrl: 'http://portal.tboat.local:3100',
      protocol: 'http'
    }
  )

  // Unsafe console URL overrides fall back to the derived console URL
  assert.deepEqual(
    resolveCloudHostingConfig({
      TBOAT_CLOUD_BASE_DOMAIN: 'tboat.work',
      TBOAT_CLOUD_CONSOLE_URL: 'javascript:alert(1)'
    }),
    {
      enabled: true,
      baseDomain: 'tboat.work',
      consoleUrl: 'https://console.tboat.work',
      protocol: 'https'
    }
  )
  assert.deepEqual(
    resolveCloudHostingConfig({
      TBOAT_CLOUD_BASE_DOMAIN: 'tboat.work',
      TBOAT_CLOUD_CONSOLE_URL: 'https://user:pass@console.tboat.work'
    }),
    {
      enabled: true,
      baseDomain: 'tboat.work',
      consoleUrl: 'https://console.tboat.work',
      protocol: 'https'
    }
  )

  // White-label OSS builds can cleanly disable hosted cloud entry
  for (const disabledVal of ['', '   ', 'none', 'NONE', 'disabled', 'Disabled', 'false', 'off']) {
    assert.deepEqual(
      resolveCloudHostingConfig({ TBOAT_CLOUD_BASE_DOMAIN: disabledVal }),
      {
        enabled: false,
        baseDomain: null,
        consoleUrl: null
      },
      `expected "${disabledVal}" to disable cloud hosting`
    )
  }

  // Malformed domains fail safe as disabled
  for (const badDomain of ['https://tboat.work/path', 'bad domain', '192.168.1.10', 'user@tboat.work']) {
    assert.deepEqual(
      resolveCloudHostingConfig({ TBOAT_CLOUD_BASE_DOMAIN: badDomain }),
      {
        enabled: false,
        baseDomain: null,
        consoleUrl: null
      },
      `expected malformed domain "${badDomain}" to fail safe`
    )
  }
})

test('buildCloudWorkspaceUrl validates company codes and builds hosted workspace URLs', () => {
  assert.equal(buildCloudWorkspaceUrl('acme', 'tboat.work'), 'https://acme.tboat.work')
  assert.equal(buildCloudWorkspaceUrl('  Acme-Team-01  ', 'tboat.work'), 'https://acme-team-01.tboat.work')
  assert.equal(
    buildCloudWorkspaceUrl('acme', 'tboat.local:3100', 'http'),
    'http://acme.tboat.local:3100'
  )

  // Invalid formats rejected
  for (const invalid of ['', 'a', 'ab', '-acme', 'acme-', 'ac--me', 'ac_me', 'a.b', 'a'.repeat(33)]) {
    assert.throws(
      () => buildCloudWorkspaceUrl(invalid, 'tboat.work'),
      /Invalid company code/i,
      `expected "${invalid}" to be rejected`
    )
  }

  // Reserved company codes rejected
  for (const reserved of ['www', 'api', 'console', 'admin', 'status', 'tboat']) {
    assert.throws(
      () => buildCloudWorkspaceUrl(reserved, 'tboat.work'),
      /Reserved company code/i,
      `expected reserved code "${reserved}" to be rejected`
    )
  }

  assert.throws(() => buildCloudWorkspaceUrl('acme', 'bad domain'), /Invalid cloud base domain/i)
})

test('extractCloudCompanyCode matches valid single-label cloud subdomains only', () => {
  assert.equal(extractCloudCompanyCode('https://acme.tboat.work', 'tboat.work'), 'acme')
  assert.equal(extractCloudCompanyCode('https://ACME-Labs.tboat.work/admin/', 'tboat.work'), 'acme-labs')
  assert.equal(extractCloudCompanyCode('https://team01.tboat.work/mcp', 'tboat.work'), 'team01')
  assert.equal(extractCloudCompanyCode('acme.tboat.work', 'tboat.work'), 'acme')
  assert.equal(
    extractCloudCompanyCode('http://acme.tboat.local:3100', 'tboat.local:3100'),
    'acme'
  )

  // Non-matching, multi-label, reserved, subpath, or port-mismatched URLs return null
  assert.equal(extractCloudCompanyCode('https://tboat.work', 'tboat.work'), null)
  assert.equal(extractCloudCompanyCode('https://console.tboat.work', 'tboat.work'), null)
  assert.equal(extractCloudCompanyCode('https://www.tboat.work', 'tboat.work'), null)
  assert.equal(extractCloudCompanyCode('https://api.tboat.work', 'tboat.work'), null)
  assert.equal(extractCloudCompanyCode('https://sub.acme.tboat.work', 'tboat.work'), null)
  assert.equal(extractCloudCompanyCode('https://acme.tboat.work/custom-path', 'tboat.work'), null)
  assert.equal(extractCloudCompanyCode('https://acme.tboat.work:8443', 'tboat.work'), null)
  assert.equal(extractCloudCompanyCode('https://tboat.company.com', 'tboat.work'), null)
  assert.equal(extractCloudCompanyCode('https://acme.not-tboat.work', 'tboat.work'), null)
  assert.equal(extractCloudCompanyCode('', 'tboat.work'), null)
})

test('buildCloudConsoleUrl safely appends query params and rejects unsafe URLs', () => {
  assert.equal(
    buildCloudConsoleUrl('https://console.tboat.work', { source: 'desktop' }),
    'https://console.tboat.work/?source=desktop'
  )
  assert.equal(
    buildCloudConsoleUrl('https://console.tboat.work/signup?ref=nav', { source: 'desktop' }),
    'https://console.tboat.work/signup?ref=nav&source=desktop'
  )
  assert.equal(buildCloudConsoleUrl('javascript:alert(1)', { source: 'desktop' }), null)
  assert.equal(buildCloudConsoleUrl('https://user:pass@console.tboat.work', { source: 'desktop' }), null)
})

test('parseTboatDeepLink accepts valid cloud and self-hosted links and rejects unsafe inputs', () => {
  // Valid cloud deep link with email
  assert.deepEqual(
    parseTboatDeepLink('tboat://connect?url=https%3A%2F%2Facme.tboat.work&email=alice%40acme.com'),
    {
      serverUrl: 'https://acme.tboat.work',
      email: 'alice@acme.com'
    }
  )

  // Case-insensitive scheme + endpoint suffix normalization
  assert.deepEqual(
    parseTboatDeepLink('TBOAT://CONNECT/?url=https%3A%2F%2FACME.tboat.work%2Fadmin%2F&email=Bob%40Acme.com'),
    {
      serverUrl: 'https://acme.tboat.work',
      email: 'Bob@Acme.com'
    }
  )

  // Valid self-hosted URL with subpath and no email
  assert.deepEqual(
    parseTboatDeepLink('tboat://connect?url=https%3A%2F%2Ftboat.company.com%2Fteam%2F'),
    {
      serverUrl: 'https://tboat.company.com/team',
      email: null
    }
  )

  // Valid self-hosted HTTP localhost URL
  assert.deepEqual(parseTboatDeepLink('tboat://connect?url=http%3A%2F%2Flocalhost%3A3100'), {
    serverUrl: 'http://localhost:3100',
    email: null
  })

  // Malformed or empty email falls back to null without breaking valid serverUrl
  assert.deepEqual(
    parseTboatDeepLink('tboat://connect?url=https%3A%2F%2Facme.tboat.work&email=not-an-email'),
    {
      serverUrl: 'https://acme.tboat.work',
      email: null
    }
  )
  assert.deepEqual(parseTboatDeepLink('tboat://connect?url=https%3A%2F%2Facme.tboat.work&email='), {
    serverUrl: 'https://acme.tboat.work',
    email: null
  })

  // Malicious schemes, embedded credentials, wrong actions, and malformed URLs MUST be rejected
  const rejected = [
    '',
    'https://acme.tboat.work',
    'tboat://other?url=https://acme.tboat.work',
    'tboat://connect/extra?url=https://acme.tboat.work',
    'tboat://connect',
    'tboat://connect?url=',
    'tboat://connect?url=acme.tboat.work',
    'tboat://connect?url=not-a-url',
    'tboat://connect?url=http://',
    'tboat://connect?url=javascript:alert(1)',
    'tboat://connect?url=javascript:123',
    'tboat://connect?url=JAVASCRIPT:alert(1)',
    'tboat://connect?url=file:///etc/passwd',
    'tboat://connect?url=file:/etc/passwd',
    'tboat://connect?url=data:text/html,%3Cscript%3Ealert(1)%3C/script%3E',
    'tboat://connect?url=ftp://files.example.com',
    'tboat://connect?url=https://user:pass@acme.tboat.work',
    'tboat://connect?url=https://user@acme.tboat.work',
    'tboat://connect?url=https://:secret@acme.tboat.work',
    'tboat://connect?url=https://@acme.tboat.work',
    'tboat://connect?url=https%3A%2F%2Fevil.com%5C%40acme.tboat.work',
    'tboat://user:pass@connect?url=https://acme.tboat.work',
    'tboat://connect:8080?url=https://acme.tboat.work'
  ]
  for (const bad of rejected) {
    assert.equal(parseTboatDeepLink(bad), null, `expected deep link to be rejected: ${bad}`)
  }
})

test('extractTboatDeepLinkFromArgv extracts the first valid deep link from argv', () => {
  assert.deepEqual(
    extractTboatDeepLinkFromArgv([
      '/Applications/TBoat.app/Contents/MacOS/TBoat',
      '--allow-file-access-from-files',
      'tboat://connect?url=javascript:alert(1)',
      'tboat://connect?url=https%3A%2F%2Facme.tboat.work&email=alice%40acme.com'
    ]),
    {
      serverUrl: 'https://acme.tboat.work',
      email: 'alice@acme.com'
    }
  )

  assert.equal(
    extractTboatDeepLinkFromArgv(['/usr/bin/tboat', '--hidden', 'tboat://unknown?foo=bar']),
    null
  )
})
