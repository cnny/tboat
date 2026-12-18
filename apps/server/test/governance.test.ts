import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scanForSecrets } from '../src/governance/secret-scanner.js';
import { runDeterministicGate } from '../src/governance/structure-gate.js';
import {
  createScopedMcpToken,
  verifyScopedMcpToken,
} from '../src/lib/auth.js';
import {
  EMBEDDING_DIMENSIONS,
  cosineSimilarity,
  embedMemoryDocument,
  embedText,
  formatPgVector,
} from '../src/services/embedding.js';

describe('Deterministic Skill Governance (Zero-LLM)', () => {
  it('detects common API keys, tokens, PEM keys, and hardcoded passwords while redacting snippets', () => {
    const leakyContent = [
      '# Bad Skill',
      '## Config',
      'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      'ANTHROPIC=sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456',
      'GITHUB=ghp_1234567890abcdefghij1234567890abcd',
      'AWS=AKIAIOSFODNN7EXAMPLE',
      '-----BEGIN RSA PRIVATE KEY-----',
      'password = "superSecretProdPassword99"',
      'DATABASE_URL=postgres://admin:prodSecretPass99@db.example.com:5432/app',
    ].join('\n');

    const findings = scanForSecrets(leakyContent);
    const ruleIds = new Set(findings.map((f) => f.ruleId));

    assert.ok(ruleIds.has('openai_api_key'));
    assert.ok(ruleIds.has('anthropic_api_key'));
    assert.ok(ruleIds.has('github_token'));
    assert.ok(ruleIds.has('aws_access_key'));
    assert.ok(ruleIds.has('pem_private_key'));
    assert.ok(ruleIds.has('password_assignment'));
    assert.ok(ruleIds.has('remote_db_credential_url'));

    // Ensure raw full secrets are redacted in findings snippets
    for (const f of findings) {
      assert.ok(!f.snippet.includes('superSecretProdPassword99'));
      assert.ok(!f.snippet.includes('abcdefghijklmnopqrstuvwxyz123456'));
    }
  });

  it('allows safe placeholders and local dev URLs', () => {
    const safeContent = [
      '# Local Dev Guide',
      '## Steps',
      '1. Use `Authorization: Bearer <your-token>` in curl requests.',
      '2. Local DB: `postgres://tboat:tboat@127.0.0.1:5432/tboat`',
      '3. Set `password = "change-me-example"` in `.env.example`.',
    ].join('\n');

    const findings = scanForSecrets(safeContent);
    assert.equal(findings.length, 0);
  });

  it('passes structure gate for valid SKILL.md and fails for invalid slug or short unstructured text', () => {
    const good = runDeterministicGate({
      slug: 'prisma-migration-safe',
      name: 'Prisma 安全迁移规范',
      description: '生产环境数据库迁移前检查与回滚步骤',
      content: `# Prisma 安全迁移规范

## 检查步骤
1. 先在测试库执行 \`npx prisma migrate deploy\`。
2. 禁止在单次发布中直接删除旧列，采用双写兼容策略。
`,
    });

    assert.equal(good.passed, true);
    assert.equal(good.secretScanPassed, true);
    assert.equal(good.structureGatePassed, true);

    const bad = runDeterministicGate({
      slug: 'Invalid Slug!',
      name: 'A',
      description: 'no',
      content: 'too short',
    });

    assert.equal(bad.passed, false);
    assert.equal(bad.secretScanPassed, true);
    assert.equal(bad.structureGatePassed, false);
    assert.ok(
      bad.structureChecks.some(
        (c) => c.checkId === 'min_length' && c.message.includes('too short'),
      ),
    );

    const badZh = runDeterministicGate(
      {
        slug: 'Invalid Slug!',
        name: 'A',
        description: 'no',
        content: 'too short',
      },
      'zh-CN',
    );
    assert.equal(badZh.passed, false);
    assert.ok(
      badZh.structureChecks.some(
        (c) => c.checkId === 'min_length' && c.message.includes('Skill 正文过短'),
      ),
    );
  });

  it('signs and verifies scoped MCP tokens and rejects tampering', () => {
    const token = createScopedMcpToken('test-secret', {
      teamId: 'team-1',
      userId: 'user-1',
      nodeId: 'node-1',
      nodeKind: 'personal',
      sessionId: 'sess-1',
      privateKnowledgeAllowed: false,
    });
    const parsed = verifyScopedMcpToken('test-secret', token);
    assert.ok(parsed);
    assert.equal(parsed.teamId, 'team-1');
    assert.equal(parsed.privateKnowledgeAllowed, false);

    assert.equal(verifyScopedMcpToken('wrong-secret', token), null);
    assert.equal(verifyScopedMcpToken('test-secret', `${token}tampered`), null);
  });

  it('produces deterministic L2-normalized 384d bilingual CJK+Latin embeddings with strong semantic separation', async () => {
    const v1 = await embedMemoryDocument({
      title: 'PostgreSQL 连接池最佳实践',
      content:
        '使用 postgres.js 时建议将 max 连接数设为 15，idle_timeout 设为 20 秒，避免连接泄漏。',
      tags: ['postgres', 'pool'],
    });
    const v2 = await embedMemoryDocument({
      title: 'PostgreSQL 连接池配置规范',
      content:
        '使用 postgres.js 时推荐将 max 连接数设为 15，idle_timeout 设为 20 秒，防止连接泄漏。',
      tags: ['postgres', 'pool'],
    });
    const vUnrelated = await embedMemoryDocument({
      title: '前端 Tailwind CSS 暗色主题配色',
      content: '使用 slate-900 背景和 emerald-500 按钮强调色，保持移动端响应式布局。',
      tags: ['css', 'ui'],
    });

    assert.equal(v1.length, EMBEDDING_DIMENSIONS);
    const norm = Math.sqrt(v1.reduce((acc, x) => acc + x * x, 0));
    assert.ok(Math.abs(norm - 1) < 1e-3, `Expected unit norm, got ${norm}`);

    // Deterministic across invocations
    const v1Again = await embedText('PostgreSQL 连接池最佳实践');
    const v1Again2 = await embedText('PostgreSQL 连接池最佳实践');
    assert.deepEqual(v1Again, v1Again2);

    const simRelated = cosineSimilarity(v1, v2);
    const simUnrelated = cosineSimilarity(v1, vUnrelated);
    assert.ok(
      simRelated >= 0.82,
      `Expected similar bilingual docs cosine >= 0.82, got ${simRelated}`,
    );
    assert.ok(
      simUnrelated < 0.3,
      `Expected unrelated docs cosine < 0.3, got ${simUnrelated}`,
    );

    const pgVecStr = formatPgVector(v1);
    assert.ok(pgVecStr.startsWith('[') && pgVecStr.endsWith(']'));
    assert.equal(pgVecStr.slice(1, -1).split(',').length, EMBEDDING_DIMENSIONS);
  });
});
