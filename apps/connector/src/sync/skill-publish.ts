import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  AgentKindSchema,
  SKILL_BUNDLE_ENTRY_PATH,
  SKILL_BUNDLE_MAX_FILES,
  SKILL_BUNDLE_MAX_FILE_BYTES,
  SKILL_BUNDLE_MAX_TOTAL_BYTES,
  SKILL_BUNDLE_MODE_EXECUTABLE,
  SKILL_BUNDLE_MODE_REGULAR,
  SKILL_SLUG_REGEX,
  SkillEnforcementModeSchema,
  SkillScopeSchema,
  computeBundleHash,
  detectHighRiskSkillContent,
  extractEmbeddedSubSkills,
  isEmbeddedSubSkillPath,
  isExtensionAllowedForSkillBundle,
  isScriptBundleFile,
  normalizeBundleFilePath,
  parseSkillIgnore,
  parseSkillRequiresFromFrontmatter,
  scanKnowledgeSecrets,
  validateSkillBundleManifest,
  type AgentKind,
  type KnowledgeScanMode,
  type SecretFinding,
  type SkillBlobCheckResponse,
  type SkillBlobUploadResponse,
  type SkillBundleFile,
  type SkillDependencySpec,
  type SkillDraftSubmitPayload,
  type SkillEnforcementMode,
  type SkillScope,
  type SkillSubSkillInfo,
} from '@tboat/protocol';
import { ConnectorApiError, type SubmitSkillDraftResult } from '../daemon/api-client.js';
import { computeSha256Hex } from './skill-sync.js';

export interface SkillPublishApiClient {
  checkSkillBlobs(hashes: string[]): Promise<SkillBlobCheckResponse>;
  uploadSkillBlob(
    sha256: string,
    content: Buffer | Uint8Array,
    options?: { mimeType?: string },
  ): Promise<SkillBlobUploadResponse>;
  submitSkillDraft(payload: SkillDraftSubmitPayload): Promise<SubmitSkillDraftResult>;
}

export interface SkillPublishValidationIssue {
  code: string;
  path?: string;
  message: string;
}

export interface CollectedBundleFile {
  file: SkillBundleFile;
  absPath: string;
  buffer: Buffer;
  textContent?: string;
  hasShebang: boolean;
  kind: 'text' | 'script' | 'binary';
}

export interface CollectedSkillBundle {
  rootDir: string;
  files: CollectedBundleFile[];
  bundleFiles: SkillBundleFile[];
  bundleHash: string;
  rootContent: string;
  rootContentHash: string;
  fileCount: number;
  totalSize: number;
  containsScripts: boolean;
  scriptCount: number;
  subSkills: SkillSubSkillInfo[];
  requires: SkillDependencySpec[];
  invalidRequires: string[];
  ignoredPaths: string[];
  issues: SkillPublishValidationIssue[];
  secretFindings: SecretFinding[];
  highRiskWarnings: Array<{ filePath: string; reasons: string[] }>;
  inferredSlug: string;
  inferredName: string;
  inferredDescription: string;
  valid: boolean;
}

export class SkillPublishValidationError extends Error {
  public readonly issues: SkillPublishValidationIssue[];
  public readonly secretFindings: SecretFinding[];
  public readonly invalidRequires: string[];

  constructor(
    message: string,
    details: {
      issues?: SkillPublishValidationIssue[];
      secretFindings?: SecretFinding[];
      invalidRequires?: string[];
    } = {},
  ) {
    super(message);
    this.name = 'SkillPublishValidationError';
    this.issues = details.issues ?? [];
    this.secretFindings = details.secretFindings ?? [];
    this.invalidRequires = details.invalidRequires ?? [];
  }
}

export interface PublishSkillBundleOptions {
  dir: string;
  slug?: string;
  name?: string;
  description?: string;
  scope?: SkillScope;
  departmentId?: string | null;
  enforcementMode?: SkillEnforcementMode;
  targetAgents?: AgentKind[];
  changeSummary?: string;
  decision?: 'create' | 'update';
  targetSkillId?: string;
  baseVersion?: number;
  publish?: boolean;
  draftOnReview?: boolean;
  dryRun?: boolean;
  maxConcurrency?: number;
}

export interface PublishSkillBundleResult {
  dryRun: boolean;
  slug: string;
  name: string;
  description: string;
  scope: SkillScope;
  departmentId: string | null;
  enforcementMode: SkillEnforcementMode;
  targetAgents: AgentKind[];
  bundleHash: string;
  fileCount: number;
  totalSize: number;
  containsScripts: boolean;
  scriptCount: number;
  files: SkillBundleFile[];
  subSkills: SkillSubSkillInfo[];
  requires: SkillDependencySpec[];
  ignoredPaths: string[];
  highRiskWarnings: Array<{ filePath: string; reasons: string[] }>;
  uploadedBlobs: string[];
  reusedBlobs: string[];
  published?: boolean;
  downgradedToDraft?: boolean;
  reviewReasons?: string[];
  response?: SubmitSkillDraftResult;
}

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

function isMarkdownPath(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.mdx');
}

function resolveKnowledgeScanMode(
  normalizedPath: string,
  isScript: boolean,
): KnowledgeScanMode {
  if (isScript) return 'script';
  return isMarkdownPath(normalizedPath) ? 'markdown' : 'plain';
}

function hasForbiddenExecutableMagic(buf: Buffer): string | null {
  if (buf.length < 4) return null;
  // ELF: 7F 45 4C 46
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return 'ELF executable binary';
  }
  // Mach-O 32/64 & universal fat binary
  const u32 = buf.readUInt32BE(0);
  if (
    u32 === 0xfeedface ||
    u32 === 0xfeedfacf ||
    u32 === 0xcefaedfe ||
    u32 === 0xcffaedfe ||
    u32 === 0xcafebabe ||
    u32 === 0xbebafeca
  ) {
    return 'Mach-O executable binary';
  }
  // Windows PE: 'MZ' + PE header signature 'PE\0\0'
  if (buf.length >= 64 && buf[0] === 0x4d && buf[1] === 0x5a) {
    const peOffset = buf.readUInt32LE(0x3c);
    if (
      peOffset > 0 &&
      peOffset + 4 <= buf.length &&
      buf[peOffset] === 0x50 &&
      buf[peOffset + 1] === 0x45 &&
      buf[peOffset + 2] === 0x00 &&
      buf[peOffset + 3] === 0x00
    ) {
      return 'Windows PE executable binary';
    }
  }
  return null;
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseRootFrontmatter(markdown: string): {
  slug?: string;
  name?: string;
  description?: string;
  body: string;
} {
  const cleaned = markdown.replace(/^\uFEFF/, '');
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(cleaned);
  let slug: string | undefined;
  let name: string | undefined;
  let description: string | undefined;
  const body = match ? cleaned.slice(match[0].length) : cleaned;

  if (match) {
    for (const line of match[1]!.split(/\r?\n/)) {
      const slugMatch = /^["']?slug["']?[ \t]*:[ \t]*(.+)$/.exec(line);
      if (slugMatch && !slug) slug = unquoteYaml(slugMatch[1]!);
      const nameMatch = /^["']?name["']?[ \t]*:[ \t]*(.+)$/.exec(line);
      if (nameMatch && !name) name = unquoteYaml(nameMatch[1]!);
      const descMatch = /^["']?description["']?[ \t]*:[ \t]*(.+)$/.exec(line);
      if (descMatch && !description) description = unquoteYaml(descMatch[1]!);
    }
  }

  return { slug, name, description, body };
}

export function slugifySkillName(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug;
}

function inferSkillMetadata(
  rootDir: string,
  rootContent: string,
): { slug: string; name: string; description: string } {
  const fm = parseRootFrontmatter(rootContent);
  const headingMatch = /^#[ \t]+(.+)$/m.exec(fm.body);
  const dirBase = path.basename(rootDir);

  const name = (fm.name || headingMatch?.[1]?.trim() || dirBase).slice(0, 200);

  let slug = '';
  if (fm.slug && SKILL_SLUG_REGEX.test(fm.slug.trim().toLowerCase())) {
    slug = fm.slug.trim().toLowerCase();
  } else if (fm.name && SKILL_SLUG_REGEX.test(slugifySkillName(fm.name))) {
    slug = slugifySkillName(fm.name);
  } else {
    slug = slugifySkillName(dirBase);
  }

  let description = fm.description?.trim() ?? '';
  if (!description) {
    const paragraphs = fm.body
      .split(/\r?\n\r?\n/)
      .map((p) => p.trim())
      .filter((p) => p && !p.startsWith('#') && !p.startsWith('```'));
    description = (paragraphs[0] ?? name).replace(/\s+/g, ' ').slice(0, 600);
  } else {
    description = description.slice(0, 600);
  }

  return { slug, name, description };
}

/**
 * Walks a local skill directory respecting `.skillignore`, rejects symlinks (`lstat`) and
 * unsafe/disallowed files, detects executable bits and `#!` shebangs, scans secrets, and
 * computes deterministic per-file SHA-256 + `bundleHash`.
 */
export async function collectSkillBundleFromDir(
  dirPath: string,
): Promise<CollectedSkillBundle> {
  const rootDir = path.resolve(dirPath);
  const rootStat = await stat(rootDir).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new SkillPublishValidationError(
      `Skill directory does not exist or is not a directory: ${rootDir}`,
      {
        issues: [
          {
            code: 'invalid_directory',
            path: rootDir,
            message: `Not a directory: ${rootDir}`,
          },
        ],
      },
    );
  }

  const issues: SkillPublishValidationIssue[] = [];
  const ignoredPaths: string[] = [];

  // Load .skillignore (reject if symlink)
  let skillIgnoreContent = '';
  const ignorePath = path.join(rootDir, '.skillignore');
  const ignoreStat = await lstat(ignorePath).catch(() => null);
  if (ignoreStat) {
    if (ignoreStat.isSymbolicLink()) {
      issues.push({
        code: 'symlink_forbidden',
        path: '.skillignore',
        message: 'Symlinks are forbidden in Skill Bundles: ".skillignore"',
      });
    } else if (ignoreStat.isFile()) {
      skillIgnoreContent = await readFile(ignorePath, 'utf8');
    }
  }

  const ignoreMatcher = parseSkillIgnore(skillIgnoreContent, {
    includeDefaults: true,
    protectRootSkillMd: true,
  });

  const discovered: Array<{
    relPath: string;
    absPath: string;
    size: number;
    mode: number;
  }> = [];

  const walk = async (currentDir: string, relPrefix: string): Promise<void> => {
    const names = await readdir(currentDir);
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const name of names) {
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const absPath = path.join(currentDir, name);
      const st = await lstat(absPath);

      if (st.isDirectory()) {
        if (ignoreMatcher.ignores(relPath, true)) {
          ignoredPaths.push(`${relPath}/`);
          continue;
        }
        await walk(absPath, relPath);
        continue;
      }

      if (st.isSymbolicLink()) {
        if (
          relPath !== SKILL_BUNDLE_ENTRY_PATH &&
          (ignoreMatcher.ignores(relPath, false) || ignoreMatcher.ignores(relPath, true))
        ) {
          ignoredPaths.push(relPath);
          continue;
        }
        issues.push({
          code: 'symlink_forbidden',
          path: relPath,
          message: `Symlinks are forbidden in Skill Bundles: "${relPath}"`,
        });
        continue;
      }

      if (!st.isFile()) {
        issues.push({
          code: 'special_file_forbidden',
          path: relPath,
          message: `Special non-regular file is forbidden in Skill Bundles: "${relPath}"`,
        });
        continue;
      }

      if (ignoreMatcher.ignores(relPath, false)) {
        ignoredPaths.push(relPath);
        continue;
      }

      discovered.push({
        relPath,
        absPath,
        size: st.size,
        mode: st.mode,
      });
    }
  };

  await walk(rootDir, '');

  const collectedFiles: CollectedBundleFile[] = [];
  const bundleFiles: SkillBundleFile[] = [];
  const shebangPaths = new Set<string>();
  const secretFindings: SecretFinding[] = [];
  const highRiskWarnings: Array<{ filePath: string; reasons: string[] }> = [];
  let runningTotalBytes = 0;

  if (discovered.length > SKILL_BUNDLE_MAX_FILES) {
    issues.push({
      code: 'too_many_files',
      message: `Bundle contains ${discovered.length} files, exceeding the limit of ${SKILL_BUNDLE_MAX_FILES}`,
    });
  }

  for (const item of discovered) {
    const pathCheck = normalizeBundleFilePath(item.relPath);
    if (!pathCheck.ok) {
      issues.push({
        code: pathCheck.code,
        path: item.relPath,
        message: pathCheck.message,
      });
      continue;
    }
    const normalizedPath = pathCheck.path;

    if (item.size > SKILL_BUNDLE_MAX_FILE_BYTES) {
      issues.push({
        code: 'file_too_large',
        path: normalizedPath,
        message: `File "${normalizedPath}" (${item.size} bytes) exceeds maximum file size of ${SKILL_BUNDLE_MAX_FILE_BYTES} bytes`,
      });
      continue;
    }

    runningTotalBytes += item.size;
    if (runningTotalBytes > SKILL_BUNDLE_MAX_TOTAL_BYTES) {
      issues.push({
        code: 'bundle_too_large',
        path: normalizedPath,
        message: `Total bundle size exceeds maximum of ${SKILL_BUNDLE_MAX_TOTAL_BYTES} bytes`,
      });
      continue;
    }

    const buf = await readFile(item.absPath);
    const forbiddenMagic = hasForbiddenExecutableMagic(buf);
    if (forbiddenMagic) {
      issues.push({
        code: 'binary_executable_forbidden',
        path: normalizedPath,
        message: `File "${normalizedPath}" contains a forbidden ${forbiddenMagic} header`,
      });
      continue;
    }

    const hasShebang = buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21; // '#!'
    const extCls = isExtensionAllowedForSkillBundle(normalizedPath, { hasShebang });
    if (!extCls.allowed || extCls.kind === 'denied') {
      issues.push({
        code: 'extension_not_allowed',
        path: normalizedPath,
        message: extCls.reason ?? `File extension is not allowed: "${normalizedPath}"`,
      });
      continue;
    }

    let textContent: string | undefined;
    if (extCls.kind === 'text' || extCls.kind === 'script') {
      if (buf.includes(0x00)) {
        issues.push({
          code: 'binary_nul_in_text',
          path: normalizedPath,
          message: `Text/script file "${normalizedPath}" contains NUL bytes`,
        });
        continue;
      }
      try {
        textContent = UTF8_FATAL_DECODER.decode(buf);
      } catch {
        issues.push({
          code: 'invalid_utf8',
          path: normalizedPath,
          message: `Text/script file "${normalizedPath}" is not valid UTF-8`,
        });
        continue;
      }
    }

    const hasPosixExecBit =
      process.platform !== 'win32' && (item.mode & 0o111) !== 0;

    if (normalizedPath === SKILL_BUNDLE_ENTRY_PATH) {
      if (hasShebang) {
        issues.push({
          code: 'root_skill_md_shebang_forbidden',
          path: normalizedPath,
          message: 'Root SKILL.md must not start with a #! shebang',
        });
      }
      if (hasPosixExecBit) {
        issues.push({
          code: 'root_skill_md_executable_forbidden',
          path: normalizedPath,
          message: 'Root SKILL.md must not be executable (mode 0644 required)',
        });
      }
    }

    const isExecutable = extCls.kind === 'binary' ? false : hasPosixExecBit;
    const mode: 420 | 493 = isExecutable
      ? SKILL_BUNDLE_MODE_EXECUTABLE
      : SKILL_BUNDLE_MODE_REGULAR;

    if (hasShebang) {
      shebangPaths.add(normalizedPath);
    }

    const isScript = isScriptBundleFile(
      { path: normalizedPath, mode, isExecutable },
      hasShebang ? '#!' : undefined,
    );

    const sha256 = computeSha256Hex(buf);
    const bundleFile: SkillBundleFile = {
      path: normalizedPath,
      sha256,
      size: buf.byteLength,
      mode,
      isExecutable,
      ...(isScript ? { isScript: true } : {}),
      ...(extCls.mimeType ? { mimeType: extCls.mimeType } : {}),
    };

    if (textContent !== undefined) {
      const scanMode = resolveKnowledgeScanMode(normalizedPath, isScript);
      const findings = scanKnowledgeSecrets(textContent, { mode: scanMode });
      for (const f of findings) {
        secretFindings.push({ ...f, filePath: normalizedPath });
      }
      if (
        normalizedPath === SKILL_BUNDLE_ENTRY_PATH ||
        isEmbeddedSubSkillPath(normalizedPath) ||
        isScript
      ) {
        const highRisk = detectHighRiskSkillContent(textContent, { mode: scanMode });
        if (highRisk.length > 0) {
          highRiskWarnings.push({ filePath: normalizedPath, reasons: highRisk });
        }
      }
    }

    bundleFiles.push(bundleFile);
    collectedFiles.push({
      file: bundleFile,
      absPath: item.absPath,
      buffer: buf,
      ...(textContent !== undefined ? { textContent } : {}),
      hasShebang,
      kind: extCls.kind,
    });
  }

  // Run protocol-level manifest validation (duplicate/case collisions, prefix collisions, root SKILL.md, limits)
  const manifestValidation = validateSkillBundleManifest(bundleFiles, {
    requireRootSkillMd: true,
    shebangPaths,
  });
  for (const issue of manifestValidation.issues) {
    const alreadyRecorded = issues.some(
      (existing) => existing.code === issue.code && existing.path === issue.path,
    );
    if (!alreadyRecorded) {
      issues.push(issue);
    }
  }

  const rootEntry = collectedFiles.find((f) => f.file.path === SKILL_BUNDLE_ENTRY_PATH);
  const rootContent = rootEntry?.textContent ?? '';
  const rootContentHash = rootEntry?.file.sha256 ?? '';

  const { requires, invalid: invalidRequires } = rootContent
    ? parseSkillRequiresFromFrontmatter(rootContent)
    : { requires: [], invalid: [] };

  const subSkills = extractEmbeddedSubSkills(
    collectedFiles
      .filter((f) => isEmbeddedSubSkillPath(f.file.path))
      .map((f) => ({ path: f.file.path, content: f.textContent })),
  );

  const inferred = inferSkillMetadata(rootDir, rootContent);
  const bundleHash = bundleFiles.length > 0 ? computeBundleHash(bundleFiles) : '';

  const valid =
    issues.length === 0 &&
    secretFindings.length === 0 &&
    invalidRequires.length === 0;

  return {
    rootDir,
    files: collectedFiles,
    bundleFiles,
    bundleHash,
    rootContent,
    rootContentHash,
    fileCount: bundleFiles.length,
    totalSize: manifestValidation.totalSize,
    containsScripts: manifestValidation.containsScripts,
    scriptCount: manifestValidation.scriptCount,
    subSkills,
    requires,
    invalidRequires,
    ignoredPaths,
    issues,
    secretFindings,
    highRiskWarnings,
    inferredSlug: inferred.slug,
    inferredName: inferred.name,
    inferredDescription: inferred.description,
    valid,
  };
}

async function runWithConcurrency<T>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const concurrency = Math.max(1, Math.min(limit, items.length || 1));
  let index = 0;
  const runNext = async (): Promise<void> => {
    while (index < items.length) {
      const current = items[index++]!;
      await worker(current);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => runNext()));
}

/**
 * Collects, validates, incrementally uploads missing blobs, and submits a Skill Bundle
 * directory to TBoat via the Connector API (or previews everything locally with `dryRun`).
 */
export async function publishSkillBundle(
  apiClient: SkillPublishApiClient | null,
  options: PublishSkillBundleOptions,
): Promise<PublishSkillBundleResult> {
  const collected = await collectSkillBundleFromDir(options.dir);

  if (!collected.valid) {
    const parts: string[] = [];
    if (collected.issues.length > 0) {
      parts.push(
        `Bundle validation failed (${collected.issues.length} issue(s)): ${collected.issues
          .map((i) => `${i.code}${i.path ? `[${i.path}]` : ''}: ${i.message}`)
          .join('; ')}`,
      );
    }
    if (collected.invalidRequires.length > 0) {
      parts.push(`Invalid requires entries: ${collected.invalidRequires.join(', ')}`);
    }
    if (collected.secretFindings.length > 0) {
      parts.push(
        `Secret scan failed (${collected.secretFindings.length} finding(s)): ${collected.secretFindings
          .map((f) => `${f.filePath ?? 'SKILL.md'}${f.line ? `:${f.line}` : ''} [${f.ruleId}] ${f.label}`)
          .join('; ')}`,
      );
    }
    throw new SkillPublishValidationError(parts.join(' | '), {
      issues: collected.issues,
      secretFindings: collected.secretFindings,
      invalidRequires: collected.invalidRequires,
    });
  }

  const slug = (options.slug?.trim().toLowerCase() || collected.inferredSlug).trim();
  if (!SKILL_SLUG_REGEX.test(slug)) {
    throw new SkillPublishValidationError(
      `Invalid skill slug "${slug}". Must match ${SKILL_SLUG_REGEX.source} (use --slug <slug> to override).`,
      {
        issues: [{ code: 'invalid_slug', message: `Invalid skill slug "${slug}"` }],
      },
    );
  }

  const name = (options.name?.trim() || collected.inferredName || slug).slice(0, 200);
  const description = (options.description?.trim() || collected.inferredDescription || name).slice(
    0,
    600,
  );
  const scope = SkillScopeSchema.parse(options.scope ?? 'team');
  const departmentId = options.departmentId?.trim() || null;
  const enforcementMode = SkillEnforcementModeSchema.parse(
    options.enforcementMode ?? 'optional',
  );
  const targetAgents: AgentKind[] =
    options.targetAgents && options.targetAgents.length > 0
      ? options.targetAgents.map((a) => AgentKindSchema.parse(a))
      : ['codex', 'antigravity'];

  if (options.dryRun) {
    return {
      dryRun: true,
      slug,
      name,
      description,
      scope,
      departmentId,
      enforcementMode,
      targetAgents,
      bundleHash: collected.bundleHash,
      fileCount: collected.fileCount,
      totalSize: collected.totalSize,
      containsScripts: collected.containsScripts,
      scriptCount: collected.scriptCount,
      files: collected.bundleFiles,
      subSkills: collected.subSkills,
      requires: collected.requires,
      ignoredPaths: collected.ignoredPaths,
      highRiskWarnings: collected.highRiskWarnings,
      uploadedBlobs: [],
      reusedBlobs: [],
    };
  }

  if (!apiClient) {
    throw new Error('API client is required when publishing (omit only for --dry-run).');
  }

  // 1. Deduplicate unique blobs and check which ones the server already has
  const uniqueBlobs = new Map<string, { buffer: Buffer; mimeType?: string }>();
  for (const item of collected.files) {
    if (!uniqueBlobs.has(item.file.sha256)) {
      uniqueBlobs.set(item.file.sha256, {
        buffer: item.buffer,
        mimeType: item.file.mimeType,
      });
    }
  }
  const allHashes = Array.from(uniqueBlobs.keys());
  const checkRes = await apiClient.checkSkillBlobs(allHashes);
  const missingSet = new Set(checkRes.missing.map((h) => h.toLowerCase()));
  const existingSet = new Set(checkRes.existing.map((h) => h.toLowerCase()));
  const toUpload = allHashes.filter((h) => missingSet.has(h) || !existingSet.has(h));
  const reusedBlobs = allHashes.filter((h) => !toUpload.includes(h));

  // 2. Upload only missing blobs (up to 4 concurrent uploads)
  const uploadedBlobs: string[] = [];
  await runWithConcurrency(toUpload, options.maxConcurrency ?? 4, async (sha) => {
    const entry = uniqueBlobs.get(sha)!;
    await apiClient.uploadSkillBlob(sha, entry.buffer, {
      ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
    });
    uploadedBlobs.push(sha);
  });

  // 3. Submit bundle draft / publish request
  const payload: SkillDraftSubmitPayload = {
    decision:
      options.decision ??
      (options.targetSkillId || options.baseVersion !== undefined ? 'update' : 'create'),
    ...(options.targetSkillId ? { targetSkillId: options.targetSkillId } : {}),
    ...(options.baseVersion !== undefined ? { baseVersion: options.baseVersion } : {}),
    scope,
    ...(departmentId !== null ? { departmentId } : {}),
    slug,
    name,
    description,
    content: collected.rootContent,
    bundleFiles: collected.bundleFiles.map((f) => ({
      path: f.path,
      sha256: f.sha256,
      mode: f.mode,
      isExecutable: f.isExecutable,
      ...(f.mimeType ? { mimeType: f.mimeType } : {}),
    })),
    bundleHash: collected.bundleHash,
    ...(collected.requires.length > 0 ? { requires: collected.requires } : {}),
    ...(options.publish ? { publishImmediately: true } : {}),
    targetAgents,
    enforcementMode,
    ...(options.changeSummary ? { changeSummary: options.changeSummary } : {}),
    sourceOrigin: 'manual',
    mergeSourceSkillIds: [],
  };

  let downgradedToDraft = false;
  let reviewReasons: string[] | undefined;
  let response: SubmitSkillDraftResult;

  try {
    response = await apiClient.submitSkillDraft(payload);
  } catch (err) {
    const isReviewGate =
      options.publish &&
      err instanceof ConnectorApiError &&
      err.status === 403 &&
      typeof err.body === 'object' &&
      err.body !== null &&
      (err.body as Record<string, unknown>).error === 'direct_publish_requires_review';

    if (isReviewGate && options.draftOnReview) {
      const reasons = (err.body as Record<string, unknown>).reviewReasons;
      reviewReasons = Array.isArray(reasons)
        ? reasons.filter((r): r is string => typeof r === 'string')
        : [];
      downgradedToDraft = true;
      response = await apiClient.submitSkillDraft({
        ...payload,
        publishImmediately: false,
      });
    } else {
      throw err;
    }
  }

  const versionStatus =
    !response.conflict &&
    typeof response.data.version === 'object' &&
    response.data.version !== null
      ? (response.data.version as Record<string, unknown>).status
      : undefined;

  return {
    dryRun: false,
    slug,
    name,
    description,
    scope,
    departmentId,
    enforcementMode,
    targetAgents,
    bundleHash: collected.bundleHash,
    fileCount: collected.fileCount,
    totalSize: collected.totalSize,
    containsScripts: collected.containsScripts,
    scriptCount: collected.scriptCount,
    files: collected.bundleFiles,
    subSkills: collected.subSkills,
    requires: collected.requires,
    ignoredPaths: collected.ignoredPaths,
    highRiskWarnings: collected.highRiskWarnings,
    uploadedBlobs,
    reusedBlobs,
    published: versionStatus === 'published',
    ...(downgradedToDraft ? { downgradedToDraft: true, reviewReasons } : {}),
    response,
  };
}
