import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CURRENT_PROTOCOL_VERSION,
  DEFAULT_UPDATE_MANIFEST_URL,
  SERVER_CAPABILITIES,
  ServerCapabilitySchema,
  ServerInfoResponseSchema,
  TBOAT_FEATURES,
  UpdateManifestSchema,
  evaluateAllFeatures,
  evaluateFeatureAccess,
  evaluateUpdateAvailability,
  getMissingServerCapabilities,
  hasAllServerCapabilities,
  hasServerCapability,
  type FeatureRequirement,
  type ServerInfoResponse,
  type UpdateManifest,
} from '../src/index.js';

function makeServerInfo(
  overrides: Partial<ServerInfoResponse> = {},
): ServerInfoResponse {
  return {
    canonicalUrl: 'https://tboat.acme.com',
    mode: 'single_company',
    initialized: true,
    companyName: 'Acme Corp',
    company: {
      id: 'team_acme',
      name: 'Acme Corp',
      companyCode: 'acme',
    },
    serverVersion: '1.2.0',
    protocolVersion: CURRENT_PROTOCOL_VERSION,
    minClientVersion: '0.1.0',
    capabilities: [...SERVER_CAPABILITIES],
    endpoints: {
      api: 'https://tboat.acme.com/api/v1',
      admin: 'https://tboat.acme.com/admin/',
      mcp: 'https://tboat.acme.com/mcp',
    },
    registration: {
      policy: 'approval_required',
      requireInviteCode: false,
      allowedEmailDomains: [],
      enforceEmailDomainForRegistration: false,
    },
    ...overrides,
  };
}

test('SERVER_CAPABILITIES preserves legacy entries and adds granular v2 capabilities', () => {
  const expectedLegacy = [
    'server_info',
    'single_company_bootstrap',
    'member_approval',
    'invite_links',
    'tenant_pinning',
    'multi_tenant',
    'skill_bundles',
  ];
  const expectedNew = [
    'requirement_board',
    'team_memory',
    'notifications_ws',
    'update_status',
  ];

  for (const cap of [...expectedLegacy, ...expectedNew]) {
    assert.ok(
      (SERVER_CAPABILITIES as readonly string[]).includes(cap),
      `expected SERVER_CAPABILITIES to contain ${cap}`,
    );
    assert.equal(ServerCapabilitySchema.parse(cap), cap);
  }

  // Unknown future server capabilities must still parse safely via ServerInfoResponseSchema
  const futureInfo = ServerInfoResponseSchema.parse({
    ...makeServerInfo({
      capabilities: ['server_info', 'cap_b', 'cap_c', 'future_feature_2027'],
    }),
    futureTopLevelField: { enabled: true },
  });
  assert.ok(futureInfo.capabilities.includes('future_feature_2027'));
});

test('capability-driven 1.1 / 1.2 / 1.3 multi-version matrix with a single v1.3 client', () => {
  const featureA: FeatureRequirement = {
    id: 'feature_a_pure_frontend',
    requiredCapabilities: [],
    availableOffline: true,
  };
  const featureB: FeatureRequirement = {
    id: 'feature_b_v12_api',
    requiredCapabilities: ['cap_b'],
    availableOffline: false,
    minServerVersionHint: '1.2.0',
  };
  const featureC: FeatureRequirement = {
    id: 'feature_c_v13_reuses_v12_api',
    requiredCapabilities: ['cap_b'],
    availableOffline: false,
    minServerVersionHint: '1.2.0',
  };
  const featureD: FeatureRequirement = {
    id: 'feature_d_v13_only',
    requiredCapabilities: ['cap_b', 'cap_c'],
    availableOffline: false,
    minServerVersionHint: '1.3.0',
  };

  const server11 = makeServerInfo({
    serverVersion: '1.1.0',
    capabilities: ['server_info', 'single_company_bootstrap'],
  });
  const server12 = makeServerInfo({
    serverVersion: '1.2.0',
    capabilities: ['server_info', 'single_company_bootstrap', 'cap_b'],
  });
  const server13 = makeServerInfo({
    serverVersion: '1.3.0',
    capabilities: ['server_info', 'single_company_bootstrap', 'cap_b', 'cap_c'],
  });

  // Server 1.1: pure-frontend A enabled; B, C, D gated with missing_server_capability + hints
  assert.deepEqual(
    evaluateFeatureAccess(featureA, {
      serverInfo: server11,
      connectionState: 'online',
    }),
    {
      featureId: 'feature_a_pure_frontend',
      enabled: true,
      reason: 'ok',
      missingCapabilities: [],
      minServerVersionHint: null,
    },
  );
  assert.deepEqual(
    evaluateFeatureAccess(featureB, {
      serverInfo: server11,
      connectionState: 'online',
    }),
    {
      featureId: 'feature_b_v12_api',
      enabled: false,
      reason: 'missing_server_capability',
      missingCapabilities: ['cap_b'],
      minServerVersionHint: '1.2.0',
    },
  );
  assert.deepEqual(
    evaluateFeatureAccess(featureC, {
      serverInfo: server11,
      connectionState: 'online',
    }),
    {
      featureId: 'feature_c_v13_reuses_v12_api',
      enabled: false,
      reason: 'missing_server_capability',
      missingCapabilities: ['cap_b'],
      minServerVersionHint: '1.2.0',
    },
  );
  assert.deepEqual(
    evaluateFeatureAccess(featureD, {
      serverInfo: server11,
      connectionState: 'online',
    }),
    {
      featureId: 'feature_d_v13_only',
      enabled: false,
      reason: 'missing_server_capability',
      missingCapabilities: ['cap_b', 'cap_c'],
      minServerVersionHint: '1.3.0',
    },
  );

  // Server 1.2: A + B + C all enabled; D gated only on missing cap_c
  for (const feat of [featureA, featureB, featureC]) {
    const res = evaluateFeatureAccess(feat, {
      serverInfo: server12,
      connectionState: 'online',
    });
    assert.equal(res.enabled, true, `${feat.id} should be enabled on server 1.2`);
    assert.equal(res.reason, 'ok');
    assert.deepEqual(res.missingCapabilities, []);
  }
  assert.deepEqual(
    evaluateFeatureAccess(featureD, {
      serverInfo: server12,
      connectionState: 'online',
    }),
    {
      featureId: 'feature_d_v13_only',
      enabled: false,
      reason: 'missing_server_capability',
      missingCapabilities: ['cap_c'],
      minServerVersionHint: '1.3.0',
    },
  );

  // Server 1.3: A + B + C + D all enabled
  for (const feat of [featureA, featureB, featureC, featureD]) {
    const res = evaluateFeatureAccess(feat, {
      serverInfo: server13,
      connectionState: 'online',
    });
    assert.equal(res.enabled, true, `${feat.id} should be enabled on server 1.3`);
    assert.equal(res.reason, 'ok');
    assert.deepEqual(res.missingCapabilities, []);
  }

  // Gating relies strictly on capabilities, NOT serverVersion semver comparison
  const highVersionWithoutCap = makeServerInfo({
    serverVersion: '9.9.9',
    capabilities: ['server_info'],
  });
  assert.equal(
    evaluateFeatureAccess(featureB, {
      serverInfo: highVersionWithoutCap,
      connectionState: 'online',
    }).enabled,
    false,
  );
  const lowVersionWithCap = makeServerInfo({
    serverVersion: '0.9.0-custom',
    capabilities: ['server_info', 'cap_b'],
  });
  assert.equal(
    evaluateFeatureAccess(featureB, {
      serverInfo: lowVersionWithCap,
      connectionState: 'online',
    }).enabled,
    true,
  );
});

test('offline degradation keeps pure client features enabled and degrades server features cleanly', () => {
  const cachedServerInfo = makeServerInfo();

  const allOffline = evaluateAllFeatures({
    serverInfo: cachedServerInfo,
    connectionState: 'offline',
  });

  // Pure client features MUST stay enabled when offline
  assert.equal(allOffline.local_agent_workbench.enabled, true);
  assert.equal(allOffline.local_agent_workbench.reason, 'ok');
  assert.equal(allOffline.local_chat_and_files.enabled, true);
  assert.equal(allOffline.local_chat_and_files.reason, 'ok');
  assert.equal(allOffline.offline_cached_context.enabled, true);
  assert.equal(allOffline.offline_cached_context.reason, 'ok');
  assert.equal(allOffline.client_ui_enhancements.enabled, true);
  assert.equal(allOffline.client_ui_enhancements.reason, 'ok');

  // Server-backed features with availableOffline: false degrade cleanly
  assert.equal(allOffline.enterprise_mcp_gateway.enabled, false);
  assert.equal(allOffline.enterprise_mcp_gateway.reason, 'offline_degraded');
  assert.equal(allOffline.requirement_board.enabled, false);
  assert.equal(allOffline.requirement_board.reason, 'offline_degraded');
  assert.equal(allOffline.team_memory_sync.enabled, false);
  assert.equal(allOffline.team_memory_sync.reason, 'offline_degraded');
  assert.equal(allOffline.skill_bundles_sync.enabled, false);
  assert.equal(allOffline.skill_bundles_sync.reason, 'offline_degraded');
  assert.equal(allOffline.realtime_notifications.enabled, false);
  assert.equal(allOffline.realtime_notifications.reason, 'offline_degraded');

  // Pure client features remain enabled even when offline with no cached serverInfo
  assert.equal(
    evaluateFeatureAccess('local_agent_workbench', {
      serverInfo: null,
      connectionState: 'offline',
    }).enabled,
    true,
  );

  // A cached server-backed feature with availableOffline: true works offline if cached server had the capability
  const cachedFeature: FeatureRequirement = {
    id: 'cached_team_playbook',
    requiredCapabilities: ['team_memory'],
    availableOffline: true,
    minServerVersionHint: '0.1.0',
  };
  assert.equal(
    evaluateFeatureAccess(cachedFeature, {
      serverInfo: cachedServerInfo,
      connectionState: 'offline',
    }).enabled,
    true,
  );
  assert.equal(
    evaluateFeatureAccess(cachedFeature, {
      serverInfo: makeServerInfo({ capabilities: ['server_info'] }),
      connectionState: 'offline',
    }).reason,
    'missing_server_capability',
  );
  assert.equal(
    evaluateFeatureAccess(cachedFeature, {
      serverInfo: null,
      connectionState: 'offline',
    }).reason,
    'offline_degraded',
  );
});

test('personal space, unconfigured, auth_revoked, and legacy v1 server states', () => {
  // Personal space: pure client features stay enabled, enterprise features report unconfigured
  const personal = evaluateAllFeatures({
    serverInfo: makeServerInfo(),
    connectionState: 'online',
    isPersonalSpace: true,
  });
  assert.equal(personal.local_agent_workbench.enabled, true);
  assert.equal(personal.enterprise_mcp_gateway.enabled, false);
  assert.equal(personal.enterprise_mcp_gateway.reason, 'unconfigured');

  // Unconfigured enterprise space
  assert.equal(
    evaluateFeatureAccess('requirement_board', {
      serverInfo: null,
      connectionState: 'unconfigured',
    }).reason,
    'unconfigured',
  );
  assert.equal(
    evaluateFeatureAccess('local_chat_and_files', {
      serverInfo: null,
      connectionState: 'unconfigured',
    }).enabled,
    true,
  );

  // Auth revoked
  assert.equal(
    evaluateFeatureAccess('requirement_board', {
      serverInfo: makeServerInfo(),
      connectionState: 'auth_revoked',
    }).reason,
    'auth_revoked',
  );
  assert.equal(
    evaluateFeatureAccess('local_agent_workbench', {
      serverInfo: makeServerInfo(),
      connectionState: 'auth_revoked',
    }).enabled,
    true,
  );

  // Legacy v1 server (online without server-info response)
  const legacyReq = evaluateFeatureAccess('enterprise_onboarding_v2', {
    serverInfo: null,
    connectionState: 'online',
  });
  assert.equal(legacyReq.enabled, false);
  assert.equal(legacyReq.reason, 'legacy_server');
  assert.deepEqual(legacyReq.missingCapabilities, [
    'server_info',
    'single_company_bootstrap',
  ]);
  assert.equal(
    evaluateFeatureAccess('client_ui_enhancements', {
      serverInfo: null,
      connectionState: 'online',
    }).enabled,
    true,
  );

  // Built-in evaluateAllFeatures covers every key in TBOAT_FEATURES
  const onlineAll = evaluateAllFeatures({
    serverInfo: makeServerInfo(),
    connectionState: 'online',
  });
  assert.deepEqual(
    Object.keys(onlineAll).sort(),
    Object.keys(TBOAT_FEATURES).sort(),
  );
  for (const result of Object.values(onlineAll)) {
    assert.equal(result.enabled, true);
    assert.equal(result.reason, 'ok');
  }
});

test('capability helper utilities work with null and partial serverInfo', () => {
  assert.equal(hasServerCapability(null, 'server_info'), false);
  assert.equal(hasAllServerCapabilities(null, []), true);
  assert.equal(hasAllServerCapabilities(null, ['server_info']), false);
  assert.deepEqual(
    getMissingServerCapabilities(null, ['a', 'b', 'a']),
    ['a', 'b'],
  );

  const partial = makeServerInfo({ capabilities: ['server_info', 'team_memory'] });
  assert.equal(hasServerCapability(partial, 'team_memory'), true);
  assert.equal(hasServerCapability(partial, 'requirement_board'), false);
  assert.equal(
    hasAllServerCapabilities(partial, ['server_info', 'team_memory']),
    true,
  );
  assert.deepEqual(
    getMissingServerCapabilities(partial, [
      'server_info',
      'requirement_board',
      'update_status',
    ]),
    ['requirement_board', 'update_status'],
  );
});

test('UpdateManifestSchema parses valid & forward-compatible manifests and rejects unsafe URLs', () => {
  assert.equal(
    DEFAULT_UPDATE_MANIFEST_URL,
    'https://updates.tboat.work/manifest.json',
  );

  const rawFutureManifest = {
    schemaVersion: 2,
    publishedAt: '2026-12-18T00:00:00Z',
    futureRootNotice: 'ignored safely by old clients',
    desktop: {
      latestVersion: '1.4.0',
      minSupportedVersion: '1.1.0',
      releaseNotesUrl: 'https://github.com/tboat/tboat/releases/tag/v1.4.0',
      downloads: {
        'darwin-arm64': 'https://updates.tboat.work/tboat-1.4.0-arm64.dmg',
        'win32-x64': 'https://updates.tboat.work/tboat-1.4.0-x64.exe',
      },
      futureChecksumAlgorithm: 'sha512',
    },
    server: {
      latestVersion: '1.3.2',
      minClientVersion: '1.0.0',
      protocolVersion: 2,
      releaseNotesUrl: 'https://github.com/tboat/tboat/releases/tag/server-v1.3.2',
      securityAdvisory: true,
      futureDockerDigest: 'sha256:abcdef',
    },
    connector: {
      latestVersion: '1.3.0',
      releaseNotesUrl: 'https://github.com/tboat/tboat/releases/tag/connector-v1.3.0',
      futureField: 123,
    },
  };

  const parsed = UpdateManifestSchema.parse(rawFutureManifest);
  assert.equal(parsed.schemaVersion, 2);
  assert.equal(parsed.desktop.latestVersion, '1.4.0');
  assert.equal(parsed.server.securityAdvisory, true);
  assert.equal(parsed.connector?.latestVersion, '1.3.0');
  assert.equal(
    (parsed as Record<string, unknown>).futureRootNotice,
    'ignored safely by old clients',
  );

  // Rejects javascript: URLs and invalid schemaVersion
  assert.throws(() =>
    UpdateManifestSchema.parse({
      ...rawFutureManifest,
      desktop: {
        ...rawFutureManifest.desktop,
        releaseNotesUrl: 'javascript:alert(1)',
      },
    }),
  );
  assert.throws(() =>
    UpdateManifestSchema.parse({
      ...rawFutureManifest,
      schemaVersion: 0,
    }),
  );
});

test('evaluateUpdateAvailability compares semver, security advisories, and desktop download URLs', () => {
  const manifest: UpdateManifest = UpdateManifestSchema.parse({
    schemaVersion: 1,
    publishedAt: '2026-12-18T00:00:00Z',
    desktop: {
      latestVersion: '1.3.0',
      minSupportedVersion: '1.0.0',
      releaseNotesUrl: 'https://updates.tboat.work/releases/1.3.0',
      downloads: {
        'darwin-arm64': 'https://updates.tboat.work/tboat-1.3.0-arm64.dmg',
        'win32-x64': 'https://updates.tboat.work/tboat-1.3.0-x64.exe',
      },
    },
    server: {
      latestVersion: '1.2.1',
      minClientVersion: '1.0.0',
      protocolVersion: 2,
      releaseNotesUrl: 'https://updates.tboat.work/releases/server-1.2.1',
      securityAdvisory: true,
    },
  });

  // Desktop behind latest + explicit platformKey
  assert.deepEqual(
    evaluateUpdateAvailability('desktop', '1.2.0', manifest, {
      platformKey: 'darwin-arm64',
    }),
    {
      target: 'desktop',
      updateAvailable: true,
      currentVersion: '1.2.0',
      latestVersion: '1.3.0',
      securityAdvisory: false,
      releaseNotesUrl: 'https://updates.tboat.work/releases/1.3.0',
      downloadUrl: 'https://updates.tboat.work/tboat-1.3.0-arm64.dmg',
    },
  );

  // Desktop without platformKey when multiple OS downloads exist -> null (never guesses wrong OS)
  assert.equal(
    evaluateUpdateAvailability('desktop', '1.2.0', manifest).downloadUrl,
    null,
  );

  // Desktop up to date / ahead
  assert.equal(
    evaluateUpdateAvailability('desktop', 'v1.3.0', manifest).updateAvailable,
    false,
  );
  assert.equal(
    evaluateUpdateAvailability('desktop', '1.4.0', manifest).updateAvailable,
    false,
  );

  // Server behind latest with securityAdvisory
  assert.deepEqual(evaluateUpdateAvailability('server', '1.2.0', manifest), {
    target: 'server',
    updateAvailable: true,
    currentVersion: '1.2.0',
    latestVersion: '1.2.1',
    securityAdvisory: true,
    releaseNotesUrl: 'https://updates.tboat.work/releases/server-1.2.1',
    downloadUrl: null,
  });

  // Server already on patched version -> securityAdvisory must be false
  assert.deepEqual(evaluateUpdateAvailability('server', '1.2.1', manifest), {
    target: 'server',
    updateAvailable: false,
    currentVersion: '1.2.1',
    latestVersion: '1.2.1',
    securityAdvisory: false,
    releaseNotesUrl: 'https://updates.tboat.work/releases/server-1.2.1',
    downloadUrl: null,
  });

  // Optional connector omitted from manifest
  assert.deepEqual(evaluateUpdateAvailability('connector', '0.1.0', manifest), {
    target: 'connector',
    updateAvailable: false,
    currentVersion: '0.1.0',
    latestVersion: null,
    securityAdvisory: false,
    releaseNotesUrl: null,
    downloadUrl: null,
  });

  // Desktop with default download URL falls back cleanly
  const defaultDownloadManifest = UpdateManifestSchema.parse({
    ...manifest,
    desktop: {
      ...manifest.desktop,
      downloads: {
        default: 'https://updates.tboat.work/download',
        'darwin-arm64': 'https://updates.tboat.work/tboat-1.3.0-arm64.dmg',
      },
    },
  });
  assert.equal(
    evaluateUpdateAvailability('desktop', '1.2.0', defaultDownloadManifest)
      .downloadUrl,
    'https://updates.tboat.work/download',
  );
  assert.equal(
    evaluateUpdateAvailability('desktop', '1.2.0', defaultDownloadManifest, {
      platformKey: 'linux-x64',
    }).downloadUrl,
    'https://updates.tboat.work/download',
  );
});
