import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  formatMemoryKnowledgeNetwork,
  generateShortMemoryId,
  GetMemoriesRequestSchema,
  isPersonalMemoryId,
  ListMemorySummariesRequestSchema,
  ListMemorySummariesResponseSchema,
  MEMORY_SUMMARY_MAX_CHARS,
  MemorySummaryItemSchema,
  normalizeMemorySummary,
  PERSONAL_MEMORY_ID_PREFIX,
  SHARED_MEMORY_ID_PREFIX,
  SHORT_MEMORY_ID_LENGTH,
} from '@tboat/protocol';
import { runDeterministicGate } from '../src/governance/structure-gate.js';
import {
  registerTeamMemoryMcpTools,
  TEAM_MEMORY_MCP_INSTRUCTIONS,
  type TeamKnowledgeToolContext,
} from '../src/mcp-gateway/team-knowledge-tools.js';
import { evaluatePublishConclusionSafety } from '../src/services/memory-governance.js';
import { evidenceBodyContainsQuote } from '../src/services/memory-sources.js';
import { extractCjkBigrams, tokenizeQuery } from '../src/services/memory-search.js';
import { inferLocaleFromRequirementContent } from '../src/services/requirement-group.js';
import { sanitizeCanonicalGitRemote } from '../src/services/project-resolver.js';
import { computeSkillReviewReasons } from '../src/services/skill-drafts.js';

describe('Hard-Gate Governance Unit Tests (P0-4, P0-9, P0-16, Decision #3)', () => {
  it('P0-4: evaluatePublishConclusionSafety allows docs URLs, code syntax, locators, empty quotes, and concise rules while blocking real leaks & long verbatim copies', () => {
    const base = {
      privateRefs: ['req-secret-12345678', 'sess-private-87654321'],
      sourceBody:
        'Full PRD paragraph discussing database pooling strategy in detail.\n' +
        'All production services must cap postgres.js pool max at 15 and idle_timeout at 20s to avoid exhausting RDS connections during rolling deploys.\n' +
        'Reference: https://docs.example.com/postgres-pool and apps/server/src/db/pool.ts.',
      evidenceQuote: 'cap postgres.js pool max at 15 and idle_timeout at 20s',
      rowScope: 'company',
      rowContent: 'Short summary',
      privateSource: false,
    };

    // 1. Ordinary docs URL, Markdown link, www., code arr[i](x), file locator, and short quote are ALLOWED
    assert.equal(
      evaluatePublishConclusionSafety({
        ...base,
        fields: [
          'Pool config for apps/server/src/db/pool.ts',
          'See [Postgres Docs](https://www.postgresql.org/docs/16/runtime-config.html) and www.example.com; call handlers[i](ctx) and cap postgres.js pool max at 15 and idle_timeout at 20s.',
          'backend-infra',
          'postgres',
        ],
        content:
          'See [Postgres Docs](https://www.postgresql.org/docs/16/runtime-config.html) and www.example.com; call handlers[i](ctx) and cap postgres.js pool max at 15 and idle_timeout at 20s.',
      }),
      null,
    );

    // 2. Empty quote does NOT trigger false positive (`"".includes("")` bug fixed)
    assert.equal(
      evaluatePublishConclusionSafety({
        ...base,
        evidenceQuote: '',
        fields: ['Concise rule', 'Use max=15 in apps/server/src/db/pool.ts'],
        content: 'Use max=15 in apps/server/src/db/pool.ts',
      }),
      null,
    );

    // 3. Short distilled rule (< 80 chars) matching a sentence in sourceBody is ALLOWED
    const shortRule = 'cap postgres.js pool max at 15 and idle_timeout at 20s';
    assert.equal(
      evaluatePublishConclusionSafety({
        ...base,
        fields: ['DB Pool Limit', shortRule],
        content: shortRule,
      }),
      null,
    );

    // 4. Long verbatim copy (>= 80 chars) straight from sourceBody is BLOCKED
    const verbatimParagraph =
      'All production services must cap postgres.js pool max at 15 and idle_timeout at 20s to avoid exhausting RDS connections during rolling deploys.';
    assert.equal(
      evaluatePublishConclusionSafety({
        ...base,
        fields: ['Raw copy', verbatimParagraph],
        content: verbatimParagraph,
      }),
      'verbatim_source_copy',
    );

    // 5. Long verbatim copy from private source is BLOCKED
    const longPrivate =
      'Private meeting notes from 1:1 discussion detailing internal rollout timeline, customer escalation contacts, and mitigation plan for Q4.';
    assert.equal(
      evaluatePublishConclusionSafety({
        ...base,
        sourceBody: undefined,
        evidenceQuote: '',
        rowScope: 'private',
        rowContent: longPrivate,
        privateSource: true,
        fields: ['Copied note', longPrivate],
        content: longPrivate,
      }),
      'verbatim_source_copy',
    );

    // 6. Private internal URLs with port, file:// URLs, and credential URLs are BLOCKED
    for (const unsafeUrl of [
      'Check http://192.168.1.50:8080/internal-admin for status',
      'Debug endpoint at http://127.0.0.1:9229/inspect',
      'Internal service http://10.0.2.15:5432/metrics',
      'Local file file:///Users/alice/secrets.env',
      'Clone https://alice:prodPass99@git.example.com/org/repo',
    ]) {
      const reason = evaluatePublishConclusionSafety({
        ...base,
        fields: ['Internal link', unsafeUrl],
        content: unsafeUrl,
      });
      assert.ok(
        reason === 'unsafe_internal_url' || reason === 'blocked_secret',
        `Expected unsafe URL to be blocked: ${unsafeUrl}, got ${reason}`,
      );
    }

    // 7. Private ID refs are BLOCKED
    assert.equal(
      evaluatePublishConclusionSafety({
        ...base,
        fields: ['Leaked ref', 'Derived from req-secret-12345678'],
        content: 'Derived from req-secret-12345678',
      }),
      'private_ref_leak',
    );

    // 8. Real secrets are BLOCKED
    assert.equal(
      evaluatePublishConclusionSafety({
        ...base,
        fields: ['Secret leak', `OPENAI_API_KEY=${'sk-proj-' + 'a'.repeat(32)}`],
        content: `OPENAI_API_KEY=${'sk-proj-' + 'a'.repeat(32)}`,
      }),
      'blocked_secret',
    );
  });

  it('P0-4: evidenceBodyContainsQuote rejects empty/whitespace quotes and tolerates CRLF & whitespace normalization', () => {
    const body = 'Line one:\r\n  Use max   connections = 15\r\n  and idle_timeout = 20s.';

    assert.equal(evidenceBodyContainsQuote(body, ''), false);
    assert.equal(evidenceBodyContainsQuote(body, '   \r\n\t  '), false);
    assert.equal(
      evidenceBodyContainsQuote(body, 'Line one:\nUse max connections = 15\nand idle_timeout = 20s.'),
      true,
    );
    assert.equal(
      evidenceBodyContainsQuote(body, 'Use max connections = 15 and idle_timeout = 20s.'),
      true,
    );
    assert.equal(evidenceBodyContainsQuote(body, 'Use max connections = 99'), false);
  });

  it('P0-9: tokenizeQuery retains single-char tokens and splits mixed Latin+CJK, while extractCjkBigrams builds CJK bigrams', () => {
    const tokensA = tokenizeQuery('A 方案');
    assert.ok(tokensA.includes('A'));
    assert.ok(tokensA.includes('方案'));

    const mixed = tokenizeQuery('PostgreSQL连接池 DB配置');
    assert.ok(mixed.includes('PostgreSQL'));
    assert.ok(mixed.includes('连接池'));
    assert.ok(mixed.includes('DB'));
    assert.ok(mixed.includes('配置'));

    const bigrams = extractCjkBigrams('数据库连接池超时', new Set(['数据库']));
    assert.ok(bigrams.includes('连接'));
    assert.ok(bigrams.includes('接池'));
    assert.ok(bigrams.includes('超时'));
  });

  it('P0-16: inferLocaleFromRequirementContent respects explicit locale, distinguishes Japanese, and avoids flipping English specs on stray Han chars', () => {
    // Explicit locale always wins
    assert.equal(
      inferLocaleFromRequirementContent({ title: '用户登录优化', prdContent: '中文内容' }, [], 'en'),
      'en',
    );
    assert.equal(
      inferLocaleFromRequirementContent({ title: 'Implement login', prdContent: 'English PRD', locale: 'ja' }),
      'ja',
    );

    // Japanese Hiragana / Katakana -> 'ja'
    assert.equal(
      inferLocaleFromRequirementContent({
        title: 'API エンドポイント追加',
        prdContent: 'ユーザーがログインした後にトークンを発行する。',
      }),
      'ja',
    );
    assert.equal(
      inferLocaleFromRequirementContent({ title: '認証の設計', prdContent: '' }),
      'ja',
    );

    // Predominantly English with 1-2 stray Han chars stays 'en'
    assert.equal(
      inferLocaleFromRequirementContent({
        title: 'Implement OAuth login flow for 北京 office users',
        prdContent: 'Support PKCE flow, token refresh, and session revocation across desktop clients.',
      }),
      'en',
    );
    assert.equal(
      inferLocaleFromRequirementContent({
        title: 'Fix payment webhook retry timeout (注)',
        prdContent: 'Ensure exponential backoff retries up to 5 times before dead-lettering.',
      }),
      'en',
    );

    // Genuine Chinese requirements (including technical mixed English/code) -> 'zh-CN'
    assert.equal(
      inferLocaleFromRequirementContent({
        title: '支持 OAuth2.0 登录与 JWT 刷新',
        prdContent: '```ts\nexport const tokenTtl = 3600;\n```\n用户登录后签发访问令牌并支持自动续期。',
      }),
      'zh-CN',
    );
    assert.equal(
      inferLocaleFromRequirementContent({
        title: '登录',
        prdContent: '',
      }),
      'zh-CN',
    );
  });

  it('Decision #3: computeSkillReviewReasons unifies high-risk, mandatory, company-wide & pre_compact policy', () => {
    const safeContent = '# Safe SOP\n\n## Steps\n1. Run smoke checks before deploy.\n2. Confirm health check returns 200.\n';
    const highRiskContent = '# Cleanup\n\n## Steps\n1. Run `sudo rm -rf /var/cache/app` carefully.\n2. Restart service.\n';

    // High-risk ALWAYS requires review (both Admin and Member!)
    const adminHighRisk = computeSkillReviewReasons({
      content: highRiskContent,
      enforcementMode: 'optional',
      departmentId: 'dept-1',
      isAdmin: true,
      requireAdminReviewForCompanySkills: false,
    });
    assert.ok(adminHighRisk.includes('destructive_rm_rf'));

    const memberHighRisk = computeSkillReviewReasons({
      content: highRiskContent,
      enforcementMode: 'optional',
      departmentId: 'dept-1',
      isAdmin: false,
      requireAdminReviewForCompanySkills: false,
    });
    assert.ok(memberHighRisk.includes('destructive_rm_rf'));

    // Mandatory: Admin can directly publish, Member requires review
    assert.deepEqual(
      computeSkillReviewReasons({
        content: safeContent,
        enforcementMode: 'mandatory',
        departmentId: null,
        isAdmin: true,
        requireAdminReviewForCompanySkills: true,
      }),
      [],
    );
    assert.deepEqual(
      computeSkillReviewReasons({
        content: safeContent,
        enforcementMode: 'mandatory',
        departmentId: null,
        isAdmin: false,
        requireAdminReviewForCompanySkills: true,
      }),
      ['mandatory_skill', 'company_wide_admin_review_required'],
    );

    // pre_compact company skill always lands in draft
    assert.deepEqual(
      computeSkillReviewReasons({
        content: safeContent,
        enforcementMode: 'optional',
        departmentId: null,
        isAdmin: true,
        requireAdminReviewForCompanySkills: false,
        source: 'pre_compact',
      }),
      ['company_wide_pre_compact'],
    );
  });

  it('Decision #3: runDeterministicGate honors precomputedSecretFindings without duplicate scanning', () => {
    const precomputed = [
      {
        ruleId: 'openai_api_key',
        label: 'OpenAI API Key',
        line: 3,
        snippet: 'sk-pro...3456',
      },
    ];
    const report = runDeterministicGate(
      {
        slug: 'single-pass-test',
        name: 'Single Pass Skill',
        description: 'Verifies precomputed secret findings are reused once',
        content: `# Single Pass Skill\n\n## Steps\n1. Token: ${'sk-proj-' + 'a'.repeat(32)}\n2. Do not scan twice.\n`,
      },
      'en',
      { precomputedSecretFindings: precomputed },
    );
    assert.equal(report.passed, false);
    assert.equal(report.secretScanPassed, false);
    assert.equal(report.secretFindings.length, 1);
  });

  it('Decision #3: sanitizeCanonicalGitRemote supports absolute-path SCP and self-hosted ports while rejecting local paths', () => {
    assert.equal(sanitizeCanonicalGitRemote('git@github.com:org/repo.git'), 'github.com/org/repo');
    assert.equal(sanitizeCanonicalGitRemote('git@git.internal:/org/repo.git'), 'git.internal/org/repo');
    assert.equal(sanitizeCanonicalGitRemote('git@corp-git:/team/sub/repo.git'), 'corp-git/team/sub/repo');
    assert.equal(sanitizeCanonicalGitRemote('ssh://git@git.corp.local:2222/org/repo.git'), 'git.corp.local/org/repo');
    assert.equal(sanitizeCanonicalGitRemote('https://git.corp.local:8443/org/repo.git'), 'git.corp.local/org/repo');
    assert.equal(sanitizeCanonicalGitRemote('gitlab.corp.local:8443/org/repo.git'), 'gitlab.corp.local/org/repo');
    assert.equal(sanitizeCanonicalGitRemote('github.com/org/repo'), 'github.com/org/repo');

    for (const local of [
      '/Users/alice/projects/repo',
      '~/projects/repo',
      'C:\\Users\\alice\\repo',
      'file:///Users/alice/repo',
      '../local/repo',
      'local-dir/repo',
    ]) {
      assert.equal(sanitizeCanonicalGitRemote(local), '', `Expected local/invalid remote rejected: ${local}`);
    }
  });

  it('Universality redline: tboat-memory MCP instructions & tool schemas balance proactive high-value capture with a sharp redline', async () => {
    const server = new McpServer(
      { name: 'tboat-memory', version: '0.4.0' },
      { instructions: TEAM_MEMORY_MCP_INSTRUCTIONS },
    );
    registerTeamMemoryMcpTools(server, {} as TeamKnowledgeToolContext);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.1.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const instructions = client.getInstructions() ?? '';
      assert.match(instructions, /Knowledge Network/i);
      assert.match(instructions, /list_memory_summaries/i);
      assert.match(instructions, /get_memories/i);
      assert.match(instructions, /durable, cross-task/i);
      assert.match(instructions, /save proactively/i);
      assert.match(instructions, /single-component edits/i);
      assert.match(instructions, /unmerged local previews\/WIP/i);
      assert.match(instructions, /仅本地验证/);
      assert.doesNotMatch(instructions, /default is not to save|0 save_memory calls|need 0 calls/i);

      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        ['list_memory_summaries', 'get_memories', 'search_memory', 'save_memory', 'update_memory'],
      );

      const listTool = tools.find((t) => t.name === 'list_memory_summaries');
      assert.match(listTool?.description ?? '', /<=15-char summaries/i);
      assert.match(listTool?.description ?? '', /1\+ required tags/i);
      const listProps = (listTool?.inputSchema.properties ?? {}) as Record<
        string,
        { description?: string; enum?: string[]; maximum?: number; minItems?: number; maxItems?: number }
      >;
      assert.deepEqual(listTool?.inputSchema.required, ['scope', 'tags']);
      assert.deepEqual(listProps.scope?.enum, ['project', 'department', 'company']);
      assert.equal(listProps.tags?.minItems, 1);
      assert.equal(listProps.tags?.maxItems, 50);
      assert.deepEqual(listProps.matchMode?.enum, ['any', 'all']);
      assert.equal(listProps.limit?.maximum, 100);

      const getTool = tools.find((t) => t.name === 'get_memories');
      assert.match(getTool?.description ?? '', /1\.\.20 memory IDs/i);
      const getProps = (getTool?.inputSchema.properties ?? {}) as Record<
        string,
        { description?: string; minItems?: number; maxItems?: number }
      >;
      assert.deepEqual(getTool?.inputSchema.required, ['ids']);
      assert.equal('id' in getProps, false, 'get_memories MCP schema must not expose singular id');
      assert.equal('scope' in getProps, false, 'get_memories MCP schema should not expose unnecessary scope hint');
      assert.equal(getProps.ids?.minItems, 1);
      assert.equal(getProps.ids?.maxItems, 20);

      const searchTool = tools.find((t) => t.name === 'search_memory');
      assert.match(searchTool?.description ?? '', /Fallback hybrid search/i);
      assert.match(searchTool?.description ?? '', /code\/service\/DB-table mappings/i);
      assert.match(searchTool?.description ?? '', /cross-module contracts/i);

      const saveTool = tools.find((t) => t.name === 'save_memory');
      assert.ok(saveTool?.description);
      assert.match(saveTool.description, /durable, cross-task/i);
      assert.match(saveTool.description, /<=15-char summary/i);
      assert.match(saveTool.description, /business rules\/metric definitions/i);
      assert.match(saveTool.description, /code\/service\/DB-table mappings/i);
      assert.match(saveTool.description, /stable real-world traps in the existing codebase/i);
      assert.match(saveTool.description, /single-file\/component bugfixes/i);
      assert.match(saveTool.description, /CSS\/layout\/DOM\/timer tweaks/i);
      assert.match(saveTool.description, /unmerged\/local-preview\/WIP/i);
      assert.match(saveTool.description, /仅本地验证/);
      assert.match(saveTool.description, /generic public library docs/i);
      assert.doesNotMatch(saveTool.description, /default is not to save|need 0 calls|recurring/i);

      const props = (saveTool.inputSchema.properties ?? {}) as Record<
        string,
        { description?: string; enum?: string[] }
      >;
      assert.deepEqual(saveTool.inputSchema.required, ['title', 'content']);
      assert.deepEqual(props.scope?.enum, ['project', 'department', 'company']);
      assert.match(props.summary?.description ?? '', /15字以内/);
      assert.match(props.content?.description ?? '', /reusable rule, mapping, contract/i);
      assert.match(props.scope?.description ?? '', /durable repo-level knowledge/i);
      assert.match(props.category?.description ?? '', /stable codebase\/toolchain\/API trap/i);
      assert.match(props.factKind?.description ?? '', /existing system\/code\/schema behavior/i);
      assert.match(props.source?.description ?? '', /pre_compact.*unsaved durable team facts/i);
      for (const [field, spec] of Object.entries(props)) {
        assert.doesNotMatch(
          spec.description ?? '',
          /default is 0|default 0|never save/i,
          `Avoid negative stacking on save_memory.${field}`,
        );
      }

      const updateTool = tools.find((t) => t.name === 'update_memory');
      assert.match(updateTool?.description ?? '', /unmerged\/local-preview\/WIP/i);
      const updateProps = (updateTool?.inputSchema.properties ?? {}) as Record<
        string,
        { description?: string }
      >;
      assert.match(updateProps.summary?.description ?? '', /15字以内/);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('Progressive retrieval protocol helpers: normalizeMemorySummary (CJK/emoji code-point clamp + fallback) & formatMemoryKnowledgeNetwork', () => {
    assert.equal(MEMORY_SUMMARY_MAX_CHARS, 15);

    // Surrogate-pair emoji count as 1 code point each (not 2 UTF-16 code units)
    const emojiMix = '🚀🔥✅订单支付超时关闭规则说明超长截断';
    const normalizedEmoji = normalizeMemorySummary(emojiMix, 'Fallback Title');
    assert.equal(Array.from(normalizedEmoji).length, 15);
    assert.equal(normalizedEmoji, '🚀🔥✅订单支付超时关闭规则说明');

    // Whitespace collapsed and blank summary falls back to 15-char title
    assert.equal(
      normalizeMemorySummary('   \n\t  ', '  PostgreSQL   连接池上限   与超时规范配置说明  '),
      'PostgreSQL 连接池上',
    );
    assert.equal(normalizeMemorySummary('短摘要', 'Longer Title'), '短摘要');

    // Empty network returns empty string
    assert.equal(
      formatMemoryKnowledgeNetwork({ scopes: [{ scope: 'company', totalCount: 0, tags: [] }] }),
      '',
    );

    const formatted = formatMemoryKnowledgeNetwork(
      {
        scopes: [
          { scope: 'personal', totalCount: 4, tags: ['输出风格', '输出风格', '常用命令'] },
          { scope: 'project', id: 'proj-1', name: 'refund-service', totalCount: 12, tags: ['返现', '订单表', 'refund'] },
          { scope: 'department', id: 'dept-1', name: '研发部', totalCount: 2, tags: [] },
          { scope: 'company', totalCount: 8, tags: ['业务口径', '审批', '财务', '合规'] },
        ],
      },
      { maxTagsPerScope: 2, maxChars: 1200 },
    );
    assert.equal(
      formatted,
      [
        'Knowledge Network (scope -> tags):',
        '- personal (4): 输出风格, 常用命令',
        '- project · refund-service (12): 返现, 订单表, (+1 more)',
        '- department · 研发部 (2): (untagged — use search_memory)',
        '- company (8): 业务口径, 审批, (+2 more)',
      ].join('\n'),
    );

    // Respects maxChars cap cleanly
    const tight = formatMemoryKnowledgeNetwork(
      {
        scopes: [
          { scope: 'company', totalCount: 20, tags: ['alpha-tag', 'beta-tag', 'gamma-tag', 'delta-tag', 'epsilon-tag'] },
          { scope: 'project', id: 'p1', name: 'repo-a', totalCount: 5, tags: ['foo', 'bar'] },
        ],
      },
      { maxChars: 100 },
    );
    assert.ok(tight.length <= 100, `Expected <= 100 chars, got ${tight.length}: ${tight}`);
    assert.match(tight, /\(\+\d+ more\)/);
  });

  it('Short memory IDs & slim MemorySummaryItemSchema / ListMemorySummariesResponseSchema', () => {
    assert.equal(SHORT_MEMORY_ID_LENGTH, 6);
    assert.equal(SHARED_MEMORY_ID_PREFIX, 'm');
    assert.equal(PERSONAL_MEMORY_ID_PREFIX, 'p');

    const sharedIds = new Set<string>();
    const personalIds = new Set<string>();
    for (let i = 0; i < 64; i += 1) {
      const mId = generateShortMemoryId();
      const pId = generateShortMemoryId('p');
      assert.match(mId, /^m[0-9a-z]{6}$/);
      assert.match(pId, /^p[0-9a-z]{6}$/);
      assert.equal(isPersonalMemoryId(mId), false);
      assert.equal(isPersonalMemoryId(pId), true);
      sharedIds.add(mId);
      personalIds.add(pId);
    }
    assert.equal(sharedIds.size, 64);
    assert.equal(personalIds.size, 64);

    assert.equal(isPersonalMemoryId('p12345'), true);
    assert.equal(isPersonalMemoryId(' p0a9z1b '), true);
    assert.equal(isPersonalMemoryId('p123456789012'), true);
    assert.equal(isPersonalMemoryId('p1234'), false);
    assert.equal(isPersonalMemoryId('p1234567890123'), false);
    assert.equal(isPersonalMemoryId('pABC123'), false);
    assert.equal(isPersonalMemoryId('m123456'), false);
    assert.equal(isPersonalMemoryId('personal-550e8400-e29b-41d4-a716-446655440000'), false);
    assert.equal(isPersonalMemoryId(''), false);

    // Slim MemorySummaryItemSchema omits projectId / departmentId / scope / updatedAt
    const parsedItem = MemorySummaryItemSchema.parse({
      id: 'm7k2p9x',
      summary: '返现确认规则',
      tags: ['返现'],
      projectId: 'should-be-stripped',
      departmentId: 'should-be-stripped',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    assert.deepEqual(parsedItem, { id: 'm7k2p9x', summary: '返现确认规则', tags: ['返现'] });

    const parsedResp = ListMemorySummariesResponseSchema.parse({
      ok: true,
      scope: 'project',
      projectName: 'refund-service',
      total: 1,
      truncated: false,
      items: [{ id: 'm7k2p9x', summary: '返现确认规则' }],
    });
    assert.equal(parsedResp.projectName, 'refund-service');
    assert.deepEqual(parsedResp.items, [{ id: 'm7k2p9x', summary: '返现确认规则' }]);

    // Protocol request schemas enforce non-empty tags and batch-first required ids
    assert.equal(
      ListMemorySummariesRequestSchema.safeParse({ scope: 'company' }).success,
      false,
      'ListMemorySummariesRequestSchema must reject omitted tags',
    );
    assert.equal(
      ListMemorySummariesRequestSchema.safeParse({ scope: 'company', tags: [] }).success,
      false,
      'ListMemorySummariesRequestSchema must reject empty tags',
    );
    assert.equal(
      ListMemorySummariesRequestSchema.safeParse({ scope: 'company', tags: ['  '] }).success,
      false,
      'ListMemorySummariesRequestSchema must reject whitespace-only tags',
    );
    assert.equal(
      ListMemorySummariesRequestSchema.safeParse({ scope: 'company', tags: ['billing'] }).success,
      true,
    );

    assert.equal(
      GetMemoriesRequestSchema.safeParse({ id: 'm7k2p9x' }).success,
      false,
      'GetMemoriesRequestSchema must require ids[] instead of singular id',
    );
    assert.equal(
      GetMemoriesRequestSchema.safeParse({ ids: [] }).success,
      false,
      'GetMemoriesRequestSchema must reject empty ids[]',
    );
    assert.deepEqual(
      GetMemoriesRequestSchema.parse({ ids: [' m7k2p9x ', 'p3a8q1c'] }),
      { ids: ['m7k2p9x', 'p3a8q1c'] },
    );
  });
});
