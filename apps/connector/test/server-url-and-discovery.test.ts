import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { CURRENT_PROTOCOL_VERSION } from '@tboat/protocol';
import { ConnectorApiClient, ConnectorApiError } from '../src/daemon/api-client.js';
import {
  adoptCanonicalServerUrl,
  getServerStorageKey,
  normalizeConnectorConfig,
  resolveSafeServerEndpoint,
} from '../src/daemon/config.js';

describe('Connector URL canonicalization & server-info discovery', () => {
  it('normalizes schemeless domains, strips pasted suffixes/query/hash, and preserves path prefixes', () => {
    const rootCfg = normalizeConnectorConfig({
      serverUrl: 'tboat.acme.com/admin/?lang=zh-CN#members',
      nodeId: 'node-1',
      teamId: 'team-1',
      nodeToken: 'tbn_1234567890abcdef',
      nodeName: 'dev-mac',
    });
    assert.equal(rootCfg.serverUrl, 'https://tboat.acme.com');
    assert.equal(rootCfg.mcpUrl, 'https://tboat.acme.com/mcp');

    const pathCfg = normalizeConnectorConfig({
      serverUrl: 'https://App.TBoat.App/acme/mcp/board?foo=1#bar',
      nodeId: 'node-2',
      teamId: 'team-2',
      nodeToken: 'tbn_1234567890abcdef',
      nodeName: 'dev-mac',
    });
    assert.equal(pathCfg.serverUrl, 'https://app.tboat.app/acme');
    assert.equal(pathCfg.mcpUrl, 'https://app.tboat.app/acme/mcp');

    const localCfg = normalizeConnectorConfig({
      serverUrl: 'localhost:3100/api/v1/',
      nodeId: 'node-3',
      teamId: 'team-3',
      nodeToken: 'tbn_1234567890abcdef',
      nodeName: 'dev-mac',
    });
    assert.equal(localCfg.serverUrl, 'http://localhost:3100');
    assert.equal(localCfg.mcpUrl, 'http://localhost:3100/mcp');

    // Reverse-proxy subpath under /admin/tboat must NOT be greedily truncated to root
    const proxyCfg = normalizeConnectorConfig({
      serverUrl: 'https://intra.corp.com/admin/tboat',
      nodeId: 'node-4',
      teamId: 'team-4',
      nodeToken: 'tbn_1234567890abcdef',
      nodeName: 'dev-mac',
    });
    assert.equal(proxyCfg.serverUrl, 'https://intra.corp.com/admin/tboat');
    assert.equal(proxyCfg.mcpUrl, 'https://intra.corp.com/admin/tboat/mcp');

    const proxyWithAdminSuffix = normalizeConnectorConfig({
      serverUrl: 'https://intra.corp.com/admin/tboat/admin/login',
      nodeId: 'node-5',
      teamId: 'team-5',
      nodeToken: 'tbn_1234567890abcdef',
      nodeName: 'dev-mac',
    });
    assert.equal(proxyWithAdminSuffix.serverUrl, 'https://intra.corp.com/admin/tboat');
  });

  it('produces uniform lowercase storage keys and adopts canonical URL casing safely', () => {
    assert.equal(
      getServerStorageKey('https://App.TBoat.App/ACME/admin/'),
      getServerStorageKey('https://app.tboat.app/acme'),
    );
    assert.equal(
      adoptCanonicalServerUrl('https://App.TBoat.App/ACME', 'https://app.tboat.app/acme'),
      'https://app.tboat.app/acme',
    );
    // Do not redirect away from an ephemeral/tunnel host:port when PUBLIC_SERVER_URL differs
    assert.equal(
      adoptCanonicalServerUrl('http://127.0.0.1:49123/acme', 'http://localhost:3100'),
      'http://127.0.0.1:49123/acme',
    );
    // Reverse-proxied server misconfigured with PUBLIC_SERVER_URL=http://localhost:3100 must not hijack /mcp
    assert.equal(
      resolveSafeServerEndpoint('https://tboat.acme.com', 'http://localhost:3100/mcp', '/mcp'),
      'https://tboat.acme.com/mcp',
    );
    assert.equal(
      resolveSafeServerEndpoint('https://app.tboat.app/acme', 'https://app.tboat.app/acme/mcp', '/mcp'),
      'https://app.tboat.app/acme/mcp',
    );
    // Strictly forbid silent HTTPS -> HTTP downgrade on same host (default or explicit port)
    assert.equal(
      adoptCanonicalServerUrl('https://tboat.acme.com', 'http://tboat.acme.com'),
      'https://tboat.acme.com',
    );
    assert.equal(
      adoptCanonicalServerUrl('https://tboat.acme.com:8443', 'http://tboat.acme.com:8443'),
      'https://tboat.acme.com:8443',
    );
    assert.equal(
      resolveSafeServerEndpoint('https://tboat.acme.com', 'http://tboat.acme.com/mcp', '/mcp'),
      'https://tboat.acme.com/mcp',
    );
    // Allow same-host default-port HTTP -> HTTPS upgrade
    assert.equal(
      adoptCanonicalServerUrl('http://tboat.acme.com/acme', 'https://tboat.acme.com/acme'),
      'https://tboat.acme.com/acme',
    );
    assert.equal(
      resolveSafeServerEndpoint('http://tboat.acme.com/acme', 'https://tboat.acme.com/acme/mcp', '/mcp'),
      'https://tboat.acme.com/acme/mcp',
    );
  });

  it('queries path-prefixed /api/v1/server-info with protocol headers and falls back cleanly on legacy v1 404', async () => {
    const requests: Array<{ url: string; method: string; proto: string | undefined }> = [];
    const server = http.createServer((req, res) => {
      requests.push({
        url: req.url || '',
        method: req.method || '',
        proto: typeof req.headers['x-tboat-protocol-version'] === 'string'
          ? req.headers['x-tboat-protocol-version']
          : undefined,
      });

      if (req.url === '/acme/api/v1/server-info') {
        const host = req.headers.host || '127.0.0.1';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            canonicalUrl: `http://${host}/acme`,
            mode: 'single_company',
            initialized: true,
            companyName: 'Acme Corp',
            company: { id: 'team_acme', name: 'Acme Corp', companyCode: 'acme' },
            serverVersion: '0.1.0',
            protocolVersion: CURRENT_PROTOCOL_VERSION,
            minClientVersion: '0.1.0',
            capabilities: ['server_info', 'single_company_bootstrap', 'member_approval'],
            endpoints: {
              api: `http://${host}/acme/api/v1`,
              admin: `http://${host}/acme/admin/`,
              mcp: `http://${host}/acme/mcp`,
            },
            registration: {
              policy: 'approval_required',
              requireInviteCode: false,
              allowedEmailDomains: ['acme.com'],
              enforceEmailDomainForRegistration: false,
            },
          }),
        );
        return;
      }

      if (req.url === '/legacy/api/v1/server-info') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ statusCode: 404, error: 'Not Found', message: 'Route not found' }));
        return;
      }

      if (req.url === '/legacy/api/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'tboat-server' }));
        return;
      }

      if (req.url === '/non-tboat-html/api/v1/server-info' || req.url === '/non-tboat-html/api/v1/health') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body>Corporate Homepage</body></html>');
        return;
      }

      if (req.url === '/suspended/api/v1/server-info') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'tenant_suspended', message: 'Workspace suspended' }));
        return;
      }

      if (req.url === '/unknown/api/v1/server-info') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'tenant_not_found', message: 'Unknown company code' }));
        return;
      }

      if (req.url === '/acme/api/v1/connector/register' && req.method === 'POST') {
        const host = req.headers.host || '127.0.0.1';
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            teamId: 'team_acme',
            nodeToken: 'tbn_1234567890abcdef1234567890',
            mcpUrl: `http://${host}/acme/mcp`,
            node: {
              id: 'node_1',
              teamId: 'team_acme',
              ownerUserId: 'usr_owner',
              name: 'ci-runner',
              kind: 'team_headless',
              hostname: 'ci-host',
              platform: 'linux-x64',
              connectorVersion: '0.1.0',
              status: 'online',
              installedAgents: [],
              workspaces: [],
              lastHeartbeatAt: new Date().toISOString(),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Path-prefixed v2 server discovery (with pasted /admin/ suffix)
      const info = await ConnectorApiClient.fetchServerInfo(`${base}/acme/admin/`);
      assert.ok(info);
      assert.equal(info.companyName, 'Acme Corp');
      assert.equal(info.endpoints.mcp, `${base}/acme/mcp`);
      assert.equal(requests[0]?.url, '/acme/api/v1/server-info');
      assert.equal(requests[0]?.proto, String(CURRENT_PROTOCOL_VERSION));

      // 2. Path-prefixed register preserves /acme
      const reg = await ConnectorApiClient.register(`${base}/acme/mcp`, {
        code: 'code-123',
        name: 'ci-runner',
        kind: 'team_headless',
        hostname: 'ci-host',
        platform: 'linux-x64',
        connectorVersion: '0.1.0',
        installedAgents: [],
        workspaces: [],
      });
      assert.equal(reg.mcpUrl, `${base}/acme/mcp`);
      assert.equal(requests[1]?.url, '/acme/api/v1/connector/register');
      assert.equal(requests[1]?.proto, String(CURRENT_PROTOCOL_VERSION));

      // 3. Legacy v1 server confirmed by /api/v1/health returns null cleanly
      const legacy = await ConnectorApiClient.fetchServerInfo(`${base}/legacy`);
      assert.equal(legacy, null);

      // 4. Non-TBoat 404 or HTML 200 URLs are rejected as not_tboat_server
      await assert.rejects(
        () => ConnectorApiClient.fetchServerInfo(`${base}/not-tboat-404`),
        (err: unknown) =>
          err instanceof ConnectorApiError &&
          (err.body as { error?: string })?.error === 'not_tboat_server',
      );
      await assert.rejects(
        () => ConnectorApiClient.fetchServerInfo(`${base}/non-tboat-html`),
        (err: unknown) =>
          err instanceof ConnectorApiError &&
          (err.body as { error?: string })?.error === 'not_tboat_server',
      );

      // 5. Suspended tenant returns 403 tenant_suspended
      await assert.rejects(
        () => ConnectorApiClient.fetchServerInfo(`${base}/suspended`),
        (err: unknown) =>
          err instanceof ConnectorApiError &&
          err.status === 403 &&
          (err.body as { error?: string })?.error === 'tenant_suspended',
      );

      // 6. Unknown cloud tenant 404 throws ConnectorApiError
      await assert.rejects(
        () => ConnectorApiClient.fetchServerInfo(`${base}/unknown`),
        (err: unknown) =>
          err instanceof ConnectorApiError &&
          err.status === 404 &&
          (err.body as { error?: string })?.error === 'tenant_not_found',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
