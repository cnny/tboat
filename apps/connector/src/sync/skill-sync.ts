import { createHash, createPublicKey, randomBytes, verify as cryptoVerify } from 'node:crypto';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  SKILL_BUNDLE_ENTRY_PATH,
  SKILL_BUNDLE_MODE_EXECUTABLE,
  SKILL_BUNDLE_MODE_REGULAR,
  SKILL_SLUG_REGEX,
  buildSkillBundleSigningPayload,
  buildSkillManifestSigningPayload,
  computeBundleHash,
  computeSigningKeyIdFromPublicKeyPem,
  extractEmbeddedSubSkills,
  filterDocsOnlyBundleFiles,
  isEmbeddedSubSkillPath,
  isScriptBundleFile,
  normalizeBundleFilePath,
  normalizeServerBaseUrl,
  validateSigningKeyRotation,
  validateSkillBundleManifest,
  type AgentKind,
  type MandatorySkillRef,
  type SkillBlobBatchResponse,
  type SkillBlobCheckResponse,
  type SkillBlobUploadResponse,
  type SkillBundleFile,
  type SkillBundlePayload,
  type SkillContentPayload,
  type SkillDependencySpec,
  type SkillDraftSubmitPayload,
  type SkillEnforcementMode,
  type SkillManifestEntry,
  type SkillManifestResponse,
  type SkillManifestSignature,
  type SkillSigningKeysResponse,
  type SkillSigningPublicKey,
  type SkillSubSkillInfo,
} from '@tboat/protocol';

function normalizeServerKey(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    return normalizeServerBaseUrl(trimmed).storageKey;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase() || null;
  }
}

export const TBOAT_MANAGED_METADATA_FILE = '.tboat-managed.json';
export const AGENTS_MD_BEGIN_MARKER = '<!-- TBOAT:MANDATORY_SKILLS:BEGIN -->';
export const AGENTS_MD_END_MARKER = '<!-- TBOAT:MANDATORY_SKILLS:END -->';

const BLOB_BATCH_MAX_FILE_BYTES = 256 * 1024; // 256 KiB
const BLOB_BATCH_MAX_TOTAL_BYTES = 2 * 1024 * 1024; // 2 MiB
const BLOB_BATCH_MAX_COUNT = 50;
const BLOB_CACHE_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB
const BLOB_CACHE_EVICT_TARGET_BYTES = 80 * 1024 * 1024; // 80 MiB
const STALE_TEMP_DIR_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const STALE_TEMP_DIR_RE = /^\..+\.(?:tmp|staging|bak)\.\d+\.[a-f0-9]+$/;

export interface TboatManagedFileRecord {
  path: string;
  /** Original server blob SHA-256 (lowercase hex). */
  sha256: string;
  /** Actual SHA-256 on disk (differs from `sha256` only for nativeMirror root SKILL.md). */
  diskSha256: string;
  size: number;
  mode: 420 | 493;
  isExecutable: boolean;
  isScript?: boolean;
}

export interface TboatManagedSkillMeta {
  managedBy: 'tboat';
  skillId: string;
  slug: string;
  name: string;
  description: string;
  /** Older local metadata is classified on the next successful manifest sync. */
  scope?: SkillManifestEntry['scope'];
  departmentId?: string | null;
  version: number;
  contentHash: string;
  /** Prior normalized content hashes seen on disk, used to detect urgent content rollbacks. */
  previousContentHashes?: string[];
  /** Last server `urgentSyncAt` timestamp applied for this managed skill. */
  lastUrgentSyncAt?: string | null;
  /** SHA-256 of the native mirror, distinct from the server's original contentHash. */
  nativeContentHash?: string;
  /** Deterministic SHA-256 of the synced effective Skill Bundle manifest. */
  bundleHash?: string | null;
  /** Prior normalized bundle hashes seen on disk, used to detect urgent bundle rollbacks. */
  previousBundleHashes?: string[];
  fileCount?: number;
  totalSize?: number;
  containsScripts?: boolean;
  scriptCount?: number;
  docsOnly?: boolean;
  subSkills?: SkillSubSkillInfo[];
  requires?: SkillDependencySpec[];
  managedFiles?: TboatManagedFileRecord[];
  manifestSignature?: SkillManifestSignature | null;
  signingKeyId?: string | null;
  enforcementMode: SkillEnforcementMode;
  targetAgents: AgentKind[];
  /** Additional agent targets required because another active skill depends on this skill. */
  dependencyTargetAgents?: AgentKind[];
  status: 'active' | 'disabled';
  syncedAt: string;
  disabledAt?: string | null;
  serverUrl?: string | null;
  teamId?: string | null;
}

export interface SkillSyncApiClient {
  getSkillsManifest(): Promise<SkillManifestResponse>;
  getSkillContent(skillId: string): Promise<SkillContentPayload>;
  getSkillBundle?(skillId: string, version?: number): Promise<SkillBundlePayload>;
  getSkillBlob?(skillId: string, sha256: string, version?: number): Promise<Buffer>;
  getSkillBlobsBatch?(
    skillId: string,
    hashes: string[],
    version?: number,
  ): Promise<SkillBlobBatchResponse>;
  getSkillSigningKeys?(): Promise<SkillSigningKeysResponse>;
  checkSkillBlobs?(hashes: string[]): Promise<SkillBlobCheckResponse>;
  uploadSkillBlob?(
    sha256: string,
    content: Buffer | Uint8Array,
    options?: { mimeType?: string },
  ): Promise<SkillBlobUploadResponse>;
  submitSkillDraft?(payload: SkillDraftSubmitPayload): Promise<unknown>;
}

export interface AgentSkillDirectoryTarget {
  label: string;
  dir: string;
  filterAgent?: AgentKind;
  audience?: SkillAudience;
  /** Local-only policy tightening: strips scripts & executables for this target. */
  docsOnly?: boolean;
}

/** The server grants access. A target may only narrow the supplied manifest. */
export type SkillAudience = 'personal' | 'shared';

export interface SkillSyncOptions {
  primarySkillsDir: string;
  audience?: SkillAudience;
  /** Team-wide copies for project AGENTS.md, separate from personal files. */
  teamSkillsDir?: string;
  /** Additional TBoat-owned isolated runtime skill directories. */
  extraSkillDirs?: AgentSkillDirectoryTarget[];
  agentSkillDirs?: AgentSkillDirectoryTarget[];
  workspacePaths?: string[];
  serverUrl?: string;
  teamId?: string;
  stageContext?: {
    stageName?: string | null;
    mandatorySkills: MandatorySkillRef[];
  };
  /**
   * Optional cache-protection gate for Antigravity (`filterAgent === 'antigravity'`) targets.
   * When it returns `false` (and `forceFlushAgy` / `urgentAgyFlush` are not set), routine
   * additions/updates to AGY skill directories are deferred while urgent revocations,
   * disables, docs-only tightenings, and content/bundle rollbacks still flush immediately.
   */
  canFlushAgySkills?: () => boolean;
  /** Bypass `canFlushAgySkills` and flush all AGY skill updates immediately. */
  forceFlushAgy?: boolean;
  /** Treat updates in this sync as urgent (e.g., rollback/security hotfix) and flush AGY immediately. */
  urgentAgyFlush?: boolean;
  /** Pinned Ed25519 public keys used to verify signed manifests and bundles. */
  signingKeys?: SkillSigningPublicKey[];
  /**
   * Signature verification policy:
   * - `'if_signed'` (default): verify whenever a signature is present; allow unsigned legacy servers.
   * - `'required'`: reject unsigned manifests as well as invalid signatures.
   */
  signaturePolicy?: 'if_signed' | 'required';
  /** Convenience flag equivalent to `signaturePolicy: 'required'`. */
  requireSignedManifests?: boolean;
  /** Invoked when signing keys are refreshed from `/api/v1/connector/skills/signing-keys`. */
  onSigningKeysUpdated?: (keys: SkillSigningPublicKey[]) => void | Promise<void>;
  /** Force docs-only sync across all targets (local tightening only). */
  docsOnly?: boolean;
  /** Force docs-only sync ONLY on the primary skills directory (without affecting other targets). */
  primaryDocsOnly?: boolean;
  /** Force docs-only sync ONLY on the team skills directory / workspace AGENTS.md (without affecting other targets). */
  teamDocsOnly?: boolean;
  /** Optional persistent content-addressed blob cache directory (null/undefined disables disk cache). */
  blobCacheDir?: string | null;
  /** Optional non-fatal warning callback (e.g. legacy unsigned manifest warning). */
  onWarning?: (message: string) => void;
}

export interface DeferredAgySkillUpdate {
  directory: string;
  slug: string;
  skillId: string;
  version: number;
  reason: 'agy_active_idle_window';
}

export interface SkippedUnmanagedSkill {
  directory: string;
  slug: string;
  skillId: string;
  reason: string;
}

export interface SkillSyncSummary {
  manifestHash: string;
  activeSkillCount: number;
  mandatorySkillCount: number;
  docsOnly?: boolean;
  signatureVerified?: boolean;
  synced: Array<{
    directory: string;
    slug: string;
    skillId: string;
    version: number;
    bundleHash?: string;
    fileCount?: number;
    containsScripts?: boolean;
    docsOnly?: boolean;
  }>;
  unchanged: Array<{
    directory: string;
    slug: string;
    skillId: string;
    version: number;
    bundleHash?: string;
    fileCount?: number;
  }>;
  disabled: Array<{ directory: string; slug: string; skillId: string }>;
  deferredAgy: DeferredAgySkillUpdate[];
  skippedUnmanaged: SkippedUnmanagedSkill[];
  updatedAgentsMd: string[];
  errors: string[];
}

export interface SignatureVerifyResult {
  ok: boolean;
  keyId?: string;
  unknownKeyId?: boolean;
  reason?: string;
}

export function computeSha256Hex(content: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

export function normalizeContentHash(hash: string): string {
  return hash.trim().replace(/^sha256:/i, '').toLowerCase();
}

function decodeEd25519Signature(value: string): Buffer | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z0-9_-]+={0,2}$/.test(trimmed) && (trimmed.includes('-') || trimmed.includes('_'))) {
    const buf = Buffer.from(trimmed, 'base64url');
    return buf.length === 64 ? buf : null;
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64');
    return buf.length === 64 ? buf : null;
  }
  return null;
}

/**
 * Verifies an Ed25519 signature over a canonical UTF-8 payload against a list of public keys.
 */
export function verifyEd25519Payload(
  payload: string,
  signature: SkillManifestSignature,
  keys: ReadonlyArray<SkillSigningPublicKey>,
): SignatureVerifyResult {
  if (signature.algorithm !== 'ed25519') {
    return { ok: false, reason: `Unsupported signature algorithm: ${String(signature.algorithm)}` };
  }
  const sigBytes = decodeEd25519Signature(signature.value);
  if (!sigBytes) {
    return { ok: false, reason: 'Malformed Ed25519 signature encoding or length' };
  }
  const matchingKey = keys.find(
    (k) => k.keyId === signature.keyId && k.algorithm === 'ed25519',
  );
  if (!matchingKey) {
    return {
      ok: false,
      unknownKeyId: true,
      reason: `No trusted Ed25519 signing key found for keyId "${signature.keyId}"`,
    };
  }
  const derivedKeyId = computeSigningKeyIdFromPublicKeyPem(matchingKey.publicKeyPem);
  if (!derivedKeyId) {
    return {
      ok: false,
      reason: `Malformed SPKI publicKeyPem for signing keyId "${matchingKey.keyId}"`,
    };
  }
  if (matchingKey.keyId !== derivedKeyId) {
    return {
      ok: false,
      reason: `Signing keyId "${matchingKey.keyId}" does not match derived SPKI SHA-256 fingerprint "${derivedKeyId}"`,
    };
  }
  try {
    const publicKey = createPublicKey(matchingKey.publicKeyPem);
    const valid = cryptoVerify(null, Buffer.from(payload, 'utf8'), publicKey, sigBytes);
    if (!valid) {
      return {
        ok: false,
        reason: `Ed25519 signature verification failed for keyId "${signature.keyId}"`,
      };
    }
    return { ok: true, keyId: matchingKey.keyId };
  } catch (err) {
    return {
      ok: false,
      reason: `Ed25519 verification error for keyId "${signature.keyId}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

export function verifySkillManifestSignature(
  manifest: SkillManifestResponse,
  keys: ReadonlyArray<SkillSigningPublicKey>,
): SignatureVerifyResult {
  if (!manifest.signature) {
    return { ok: false, reason: 'Manifest is unsigned' };
  }
  const payload = buildSkillManifestSigningPayload({
    teamId: manifest.teamId,
    manifestHash: manifest.manifestHash,
    docsOnly: manifest.docsOnly,
    generatedAt: manifest.generatedAt,
    skills: manifest.skills,
  });
  return verifyEd25519Payload(payload, manifest.signature, keys);
}

export function verifySkillBundleSignature(
  params: {
    teamId: string;
    skillId: string;
    slug: string;
    version: number;
    bundleHash: string;
    effectiveDocsOnly: boolean;
    signature: SkillManifestSignature;
  },
  keys: ReadonlyArray<SkillSigningPublicKey>,
): SignatureVerifyResult {
  const payload = buildSkillBundleSigningPayload({
    teamId: params.teamId,
    skillId: params.skillId,
    slug: params.slug,
    version: params.version,
    bundleHash: params.bundleHash,
    effectiveDocsOnly: params.effectiveDocsOnly,
  });
  return verifyEd25519Payload(payload, params.signature, keys);
}

// Strip newlines, control chars, and invisible format chars while preserving U+200D (ZWJ compound emojis)
const STRIP_DESCRIPTION_CONTROL_RE = /(?:[\r\n\p{Cc}]|(?!\u200D)\p{Cf})+/gu;

function nativeDescription(entry: SkillManifestEntry): string {
  // Emit clean natural-language descriptions without noisy [domains=... | tags=... | actions=...] suffixes.
  const cleaned = entry.description.replace(STRIP_DESCRIPTION_CONTROL_RE, ' ').trim();
  return cleaned || entry.name.replace(STRIP_DESCRIPTION_CONTROL_RE, ' ').trim();
}

function nativeSkillContent(entry: SkillManifestEntry, content: string, description: string): string {
  // Emit clean natural-language name + description frontmatter without noisy label suffixes.
  const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  const descriptionField = /^["']?description["']?[ \t]*:[^\r\n]*(?:\r?\n(?!\S)[^\r\n]*)*/m;
  const cleanDescription = description.trim() || entry.name.trim();
  const field = 'description: ' + JSON.stringify(cleanDescription);
  if (header && /^["']?name["']?\s*:/m.test(header[1]!) && descriptionField.test(header[1]!)) {
    if (
      cleanDescription === entry.description.trim() &&
      !/\[(?:domains|tags|actions)=/i.test(header[1]!)
    ) {
      return content;
    }
    return header[0].replace(descriptionField, () => field) + content.slice(header[0].length);
  }
  return `---\nname: ${JSON.stringify(entry.slug)}\n${field}\n---\n\n${content}`;
}

function assertIsolatedSkillDirectory(dir: string): void {
  const resolved = path.resolve(dir);
  const home = os.homedir();
  for (const relative of ['.agents/skills', '.codex/skills', '.gemini/config/skills']) {
    const globalRoot = path.join(home, relative);
    if (resolved === globalRoot || resolved.startsWith(globalRoot + path.sep)) {
      throw new Error('TBoat requires a separate skills directory.');
    }
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function lstatOrNull(filePath: string) {
  try {
    return await lstat(filePath);
  } catch {
    return null;
  }
}

export async function atomicWriteFile(filePath: string, content: string | Buffer): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const suffix = `${process.pid}.${randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${suffix}`);
  if (typeof content === 'string') {
    await writeFile(tmpPath, content, 'utf8');
  } else {
    await writeFile(tmpPath, content);
  }
  await renameWithRetry(tmpPath, filePath);
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  const delays = [50, 100, 200];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable =
        process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY');
      if (!retryable || attempt >= delays.length) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

async function swapDirectoryAtomically(
  stagingDir: string,
  targetDir: string,
  slug: string,
): Promise<void> {
  const existingStat = await lstatOrNull(targetDir);
  if (!existingStat) {
    await renameWithRetry(stagingDir, targetDir);
    return;
  }

  const backupDir = path.join(
    path.dirname(targetDir),
    `.${slug}.bak.${process.pid}.${randomBytes(6).toString('hex')}`,
  );
  await renameWithRetry(targetDir, backupDir);
  try {
    await renameWithRetry(stagingDir, targetDir);
  } catch (err) {
    await renameWithRetry(backupDir, targetDir).catch(() => undefined);
    throw err;
  }
  await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
}

async function cleanupStaleTempDirs(parentDir: string): Promise<void> {
  try {
    const entries = await readdir(parentDir, { withFileTypes: true });
    const now = Date.now();
    for (const dirent of entries) {
      if (!dirent.isDirectory() || !STALE_TEMP_DIR_RE.test(dirent.name)) {
        continue;
      }
      const fullPath = path.join(parentDir, dirent.name);
      const st = await lstatOrNull(fullPath);
      if (st && now - st.mtimeMs >= STALE_TEMP_DIR_MAX_AGE_MS) {
        await rm(fullPath, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  } catch {
    // Non-fatal cleanup
  }
}

async function readManagedMeta(skillDir: string): Promise<TboatManagedSkillMeta | null> {
  const metaPath = path.join(skillDir, TBOAT_MANAGED_METADATA_FILE);
  try {
    const raw = await readFile(metaPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<TboatManagedSkillMeta>;
    if (
      parsed &&
      parsed.managedBy === 'tboat' &&
      typeof parsed.skillId === 'string' &&
      typeof parsed.slug === 'string'
    ) {
      return parsed as TboatManagedSkillMeta;
    }
    return null;
  } catch {
    return null;
  }
}

function getManagedFileRecords(meta: TboatManagedSkillMeta): TboatManagedFileRecord[] {
  if (Array.isArray(meta.managedFiles) && meta.managedFiles.length > 0) {
    return meta.managedFiles;
  }
  const normalizedServerHash = normalizeContentHash(meta.contentHash);
  const normalizedDiskHash = normalizeContentHash(meta.nativeContentHash ?? meta.contentHash);
  return [
    {
      path: SKILL_BUNDLE_ENTRY_PATH,
      sha256: normalizedServerHash,
      diskSha256: normalizedDiskHash,
      size: 0,
      mode: SKILL_BUNDLE_MODE_REGULAR,
      isExecutable: false,
    },
  ];
}

function resolveBundleDiskPath(baseDir: string, normalizedRelPath: string): string {
  return path.join(baseDir, ...normalizedRelPath.split('/'));
}

async function readBlobFromDiskCache(
  cacheDir: string | null | undefined,
  sha256: string,
  expectedSize: number,
): Promise<Buffer | null> {
  if (!cacheDir || !SHA256_HEX_RE.test(sha256)) return null;
  const blobPath = path.join(cacheDir, sha256);
  try {
    const st = await lstat(blobPath);
    if (!st.isFile()) return null;
    const buf = await readFile(blobPath);
    if (buf.byteLength !== expectedSize || computeSha256Hex(buf) !== sha256) {
      await rm(blobPath, { force: true }).catch(() => undefined);
      return null;
    }
    const now = new Date();
    await utimes(blobPath, now, now).catch(() => undefined);
    return buf;
  } catch {
    return null;
  }
}

async function writeBlobToDiskCache(
  cacheDir: string | null | undefined,
  sha256: string,
  content: Buffer,
): Promise<void> {
  if (!cacheDir || !SHA256_HEX_RE.test(sha256)) return;
  try {
    const blobPath = path.join(cacheDir, sha256);
    if (await pathExists(blobPath)) return;
    await atomicWriteFile(blobPath, content);
  } catch {
    // Cache write failures are non-fatal
  }
}

async function evictDiskBlobCacheIfNeeded(cacheDir: string | null | undefined): Promise<void> {
  if (!cacheDir) return;
  try {
    if (!(await pathExists(cacheDir))) return;
    const entries = await readdir(cacheDir, { withFileTypes: true });
    const items: Array<{ fullPath: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !SHA256_HEX_RE.test(entry.name)) continue;
      const fullPath = path.join(cacheDir, entry.name);
      const st = await lstatOrNull(fullPath);
      if (!st || !st.isFile()) continue;
      totalBytes += st.size;
      items.push({ fullPath, size: st.size, mtimeMs: st.mtimeMs });
    }
    if (totalBytes <= BLOB_CACHE_MAX_BYTES) return;
    items.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of items) {
      if (totalBytes <= BLOB_CACHE_EVICT_TARGET_BYTES) break;
      await rm(item.fullPath, { force: true }).catch(() => undefined);
      totalBytes -= item.size;
    }
  } catch {
    // Non-fatal
  }
}

interface UnmanagedUserEntry {
  relPath: string;
  srcPath: string;
  kind: 'file' | 'symlink' | 'empty_dir';
  mode: number;
}

function isSkillEntrypointPath(relPath: string): boolean {
  return relPath === SKILL_BUNDLE_ENTRY_PATH || isEmbeddedSubSkillPath(relPath);
}

function isManagedDisabledEntrypoint(
  relPath: string,
  prevManagedExactPaths: ReadonlySet<string>,
): boolean {
  const match = /^(?:(.+)\/)?SKILL\.md\.disabled(?:\.[a-f0-9]+)?$/.exec(relPath);
  if (!match) return false;
  const dirPrefix = match[1];
  const activePath = dirPrefix
    ? `${dirPrefix}/${SKILL_BUNDLE_ENTRY_PATH}`
    : SKILL_BUNDLE_ENTRY_PATH;
  return prevManagedExactPaths.has(activePath);
}

async function collectUnmanagedUserEntries(
  skillDir: string,
  prevManagedExactPaths: ReadonlySet<string>,
): Promise<UnmanagedUserEntry[]> {
  const results: UnmanagedUserEntry[] = [];
  const managedDirPrefixes = new Set<string>();
  for (const rel of prevManagedExactPaths) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      managedDirPrefixes.add(parts.slice(0, i).join('/'));
    }
  }

  const walk = async (currentDir: string, relPrefix: string): Promise<boolean> => {
    const dirents = await readdir(currentDir);
    dirents.sort();
    let hasManagedOrSpecialChild = false;
    let hasUnmanagedChild = false;

    for (const name of dirents) {
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const fullPath = path.join(currentDir, name);
      if (
        relPath === TBOAT_MANAGED_METADATA_FILE ||
        relPath === 'SKILL.md.disabled' ||
        isManagedDisabledEntrypoint(relPath, prevManagedExactPaths)
      ) {
        hasManagedOrSpecialChild = true;
        continue;
      }
      const st = await lstat(fullPath);
      if (st.isSymbolicLink()) {
        if (!prevManagedExactPaths.has(relPath)) {
          hasUnmanagedChild = true;
          results.push({ relPath, srcPath: fullPath, kind: 'symlink', mode: st.mode & 0o777 });
        } else {
          hasManagedOrSpecialChild = true;
        }
        continue;
      }
      if (st.isDirectory()) {
        const subHasUnmanaged = await walk(fullPath, relPath);
        if (subHasUnmanaged) {
          hasUnmanagedChild = true;
        } else if (managedDirPrefixes.has(relPath)) {
          hasManagedOrSpecialChild = true;
        }
        continue;
      }
      if (st.isFile()) {
        if (prevManagedExactPaths.has(relPath)) {
          hasManagedOrSpecialChild = true;
        } else {
          hasUnmanagedChild = true;
          results.push({ relPath, srcPath: fullPath, kind: 'file', mode: st.mode & 0o777 });
        }
      }
    }

    if (relPrefix && !hasUnmanagedChild && !hasManagedOrSpecialChild && !managedDirPrefixes.has(relPrefix)) {
      const st = await lstat(currentDir);
      results.push({ relPath: relPrefix, srcPath: currentDir, kind: 'empty_dir', mode: st.mode & 0o777 });
      return true;
    }

    return hasUnmanagedChild;
  };

  await walk(skillDir, '');
  return results;
}

function findUnmanagedCollision(
  unmanagedEntries: ReadonlyArray<UnmanagedUserEntry>,
  incomingFiles: ReadonlyArray<{ path: string }>,
): string | null {
  const incomingLowerFiles = new Set<string>();
  const incomingLowerDirPrefixes = new Set<string>();

  for (const file of incomingFiles) {
    const lower = file.path.toLowerCase();
    incomingLowerFiles.add(lower);
    const parts = lower.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      incomingLowerDirPrefixes.add(parts.slice(0, i).join('/'));
    }
  }

  for (const entry of unmanagedEntries) {
    const lower = entry.relPath.toLowerCase();
    if (incomingLowerFiles.has(lower)) {
      return entry.relPath;
    }
    if (entry.kind !== 'empty_dir' && incomingLowerDirPrefixes.has(lower)) {
      return entry.relPath;
    }
    const parts = lower.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const parentPrefix = parts.slice(0, i).join('/');
      if (incomingLowerFiles.has(parentPrefix)) {
        return entry.relPath;
      }
    }
  }

  return null;
}

async function copyUnmanagedEntriesToStaging(
  unmanagedEntries: ReadonlyArray<UnmanagedUserEntry>,
  stagingDir: string,
  onWarning?: (message: string) => void,
): Promise<void> {
  for (const entry of unmanagedEntries) {
    const destPath = resolveBundleDiskPath(stagingDir, entry.relPath);
    if (entry.kind === 'empty_dir') {
      await mkdir(destPath, { recursive: true });
      continue;
    }
    await mkdir(path.dirname(destPath), { recursive: true });
    if (entry.kind === 'symlink') {
      const linkTarget = await readlink(entry.srcPath);
      if (process.platform === 'win32') {
        const targetStat = await stat(entry.srcPath).catch(() => null);
        const isDirTarget =
          Boolean(targetStat?.isDirectory()) ||
          linkTarget.endsWith('/') ||
          linkTarget.endsWith('\\');
        const linkType: 'junction' | 'file' = isDirTarget ? 'junction' : 'file';
        try {
          await symlink(linkTarget, destPath, linkType);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'EPERM') {
            // Non-elevated Windows hosts without Developer Mode cannot create file symlinks.
            if (targetStat?.isFile()) {
              await copyFile(entry.srcPath, destPath);
            } else {
              onWarning?.(
                `Skipped preserving Windows symlink "${entry.relPath}" due to insufficient privileges (EPERM).`,
              );
            }
          } else {
            throw err;
          }
        }
      } else {
        await symlink(linkTarget, destPath);
      }
    } else {
      await copyFile(entry.srcPath, destPath);
      if (process.platform !== 'win32' && entry.mode) {
        await chmod(destPath, entry.mode).catch(() => undefined);
      }
    }
  }
}

async function removeEmptyDirsBottomUp(rootDir: string, currentDir = rootDir): Promise<void> {
  const dirents = await readdir(currentDir, { withFileTypes: true }).catch(() => []);
  for (const dirent of dirents) {
    if (dirent.isDirectory()) {
      await removeEmptyDirsBottomUp(rootDir, path.join(currentDir, dirent.name));
    }
  }
  if (currentDir !== rootDir) {
    await rmdir(currentDir).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOTEMPTY' && err.code !== 'ENOENT') throw err;
    });
  }
}

function isSafeSlug(slug: string): boolean {
  return (
    SKILL_SLUG_REGEX.test(slug) &&
    !slug.includes('/') &&
    !slug.includes('\\') &&
    !slug.includes('..')
  );
}

export function isTeamWideSkill(skill: Pick<TboatManagedSkillMeta, 'scope' | 'departmentId'>): boolean {
  return skill.scope === 'team' && skill.departmentId == null;
}

function allowsSkill(entry: SkillManifestEntry, audience: SkillAudience): boolean {
  return audience === 'personal' || isTeamWideSkill(entry);
}

/** Job references carry no scope. Resolve them against the published team catalog. */
export function teamStageSkills(refs: MandatorySkillRef[], catalog: SkillManifestEntry[]): MandatorySkillRef[] {
  const byId = new Map(catalog.filter((entry) =>
    entry.status === 'active' && isTeamWideSkill(entry) && isSafeSlug(entry.slug),
  ).map((entry) => [entry.skillId, entry]));
  return refs.flatMap(({ id }) => {
    const entry = byId.get(id);
    return entry
      ? [
          {
            id,
            slug: entry.slug,
            name: entry.name,
            version: entry.version,
            contentHash: entry.contentHash,
            ...(entry.bundleHash ? { bundleHash: entry.bundleHash } : {}),
          },
        ]
      : [];
  });
}

function entryAppliesToTarget(
  entry: SkillManifestEntry,
  target: AgentSkillDirectoryTarget,
): boolean {
  if (entry.status !== 'active') {
    return false;
  }
  if (!target.filterAgent) {
    return true;
  }
  return (
    entry.targetAgents.includes(target.filterAgent) ||
    Boolean(entry.dependencyTargetAgents?.includes(target.filterAgent))
  );
}

export async function listLocalSyncedSkills(
  primarySkillsDir: string,
): Promise<TboatManagedSkillMeta[]> {
  if (!(await pathExists(primarySkillsDir))) {
    return [];
  }
  const results: TboatManagedSkillMeta[] = [];
  const entries = await readdir(primarySkillsDir, { withFileTypes: true });
  for (const dirent of entries) {
    if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
    const meta = await readManagedMeta(path.join(primarySkillsDir, dirent.name));
    if (meta) {
      results.push(meta);
    }
  }
  results.sort((a, b) => a.slug.localeCompare(b.slug));
  return results;
}

function formatBoundedCodeList(items: ReadonlyArray<string>, limit = 5): string {
  const shown = items.slice(0, limit).map((item) => `\`${item}\``);
  const remaining = items.length - shown.length;
  return remaining > 0 ? `${shown.join(', ')} (+${remaining} more)` : shown.join(', ');
}

export function renderAgentsMdManagedBlock(params: {
  mandatorySkills: SkillManifestEntry[];
  primarySkillsDir: string;
  docsOnly?: boolean;
  stageContext?: {
    stageName?: string | null;
    mandatorySkills: MandatorySkillRef[];
  };
}): string {
  const mandatorySkills = params.mandatorySkills.filter(isTeamWideSkill);
  const lines: string[] = [
    AGENTS_MD_BEGIN_MARKER,
    '## TBoat Mandatory Team Skills (Managed — Do Not Edit Inside Markers)',
    '',
  ];

  if (mandatorySkills.length === 0 && (!params.stageContext || params.stageContext.mandatorySkills.length === 0)) {
    lines.push('_No active mandatory team skills are currently enforced._');
  } else {
    if (mandatorySkills.length > 0) {
      lines.push(
        'The following team skills are **MANDATORY** when applicable to the current task. Match skills by name and description first — do **NOT** blindly read every `SKILL.md` file upfront on every turn; read and follow a skill\'s `SKILL.md` only when it is relevant to the current task:',
      );
      lines.push('');
      for (const skill of mandatorySkills) {
        const skillDir = path.join(params.primarySkillsDir, skill.slug);
        const skillFile = path.join(skillDir, SKILL_BUNDLE_ENTRY_PATH);
        const agentsLabel = skill.targetAgents.join(', ');
        lines.push(
          `- **${skill.name}** (\`${skill.slug}\` v${skill.version}, agents: ${agentsLabel}): ${skill.description} — \`${skillFile}\``,
        );

        const effectiveDocsOnly = Boolean(params.docsOnly || skill.effectiveDocsOnly);
        const rawFiles = Array.isArray(skill.files) ? skill.files : [];
        const effectiveFiles =
          rawFiles.length > 0
            ? effectiveDocsOnly
              ? filterDocsOnlyBundleFiles(rawFiles).files
              : rawFiles
            : [];
        const fileCount =
          effectiveFiles.length > 0 ? effectiveFiles.length : (skill.fileCount ?? 1);

        const subSkillRelPaths = (() => {
          if (skill.subSkills && skill.subSkills.length > 0) {
            if (effectiveFiles.length > 0) {
              const allowed = new Set(effectiveFiles.map((f) => f.path));
              return skill.subSkills.map((s) => s.path).filter((p) => allowed.has(p));
            }
            return skill.subSkills.map((s) => s.path);
          }
          return effectiveFiles
            .filter((f) => isEmbeddedSubSkillPath(f.path))
            .map((f) => f.path);
        })();

        const scriptRelPaths = effectiveDocsOnly
          ? []
          : effectiveFiles.filter((f) => isScriptBundleFile(f)).map((f) => f.path);

        const requiresList = (skill.requires ?? []).map((dep) => dep.raw);

        const isBundleEntry =
          fileCount > 1 ||
          subSkillRelPaths.length > 0 ||
          scriptRelPaths.length > 0 ||
          requiresList.length > 0 ||
          effectiveDocsOnly;

        if (isBundleEntry) {
          const docsNote = effectiveDocsOnly ? ' (docs-only mode)' : '';
          lines.push(
            `  - Bundle dir: \`${skillDir}\` (${fileCount} ${fileCount === 1 ? 'file' : 'files'})${docsNote}`,
          );
          if (subSkillRelPaths.length > 0) {
            const resolvedSubSkills = subSkillRelPaths.map((rel) =>
              resolveBundleDiskPath(skillDir, rel),
            );
            lines.push(`  - Sub-skills: ${formatBoundedCodeList(resolvedSubSkills)}`);
          }
          if (scriptRelPaths.length > 0) {
            const resolvedScripts = scriptRelPaths.map((rel) =>
              resolveBundleDiskPath(skillDir, rel),
            );
            lines.push(`  - Scripts: ${formatBoundedCodeList(resolvedScripts)}`);
          }
          if (requiresList.length > 0) {
            lines.push(`  - Requires: ${formatBoundedCodeList(requiresList)}`);
          }
        }
      }
    }

    const stageSkills = params.stageContext?.mandatorySkills ?? [];
    if (stageSkills.length > 0) {
      if (mandatorySkills.length > 0) {
        lines.push('');
      }
      const stageHeading = params.stageContext?.stageName
        ? `### Current Stage Mandatory Skills (${params.stageContext.stageName})`
        : '### Current Stage Mandatory Skills';
      lines.push(stageHeading);
      lines.push('');
      lines.push(
        'Read and follow the applicable stage `SKILL.md` file(s) below when relevant to your work in this stage:',
      );
      lines.push('');
      for (const skill of stageSkills) {
        const skillFile = path.join(params.primarySkillsDir, skill.slug, SKILL_BUNDLE_ENTRY_PATH);
        lines.push(`- **${skill.name}** (\`${skill.slug}\` v${skill.version}) — \`${skillFile}\``);
      }
    }
  }

  lines.push('');
  lines.push(AGENTS_MD_END_MARKER);
  return lines.join('\n');
}

export async function updateWorkspaceAgentsMd(params: {
  workspacePath: string;
  mandatorySkills: SkillManifestEntry[];
  primarySkillsDir: string;
  docsOnly?: boolean;
  stageContext?: {
    stageName?: string | null;
    mandatorySkills: MandatorySkillRef[];
  };
}): Promise<{ path: string; updated: boolean }> {
  const agentsMdPath = path.join(params.workspacePath, 'AGENTS.md');
  const exists = await pathExists(agentsMdPath);
  const hasAnyMandatory =
    params.mandatorySkills.some(isTeamWideSkill) ||
    (params.stageContext?.mandatorySkills.length ?? 0) > 0;

  const managedBlock = renderAgentsMdManagedBlock({
    mandatorySkills: params.mandatorySkills,
    primarySkillsDir: params.primarySkillsDir,
    docsOnly: params.docsOnly,
    stageContext: params.stageContext,
  });

  if (!exists) {
    if (!hasAnyMandatory) {
      return { path: agentsMdPath, updated: false };
    }
    const content = `# Workspace Agent Guidelines\n\n${managedBlock}\n`;
    await atomicWriteFile(agentsMdPath, content);
    return { path: agentsMdPath, updated: true };
  }

  const existingContent = await readFile(agentsMdPath, 'utf8');
  const beginIdx = existingContent.indexOf(AGENTS_MD_BEGIN_MARKER);
  const endIdx = existingContent.indexOf(AGENTS_MD_END_MARKER);

  let nextContent: string;
  if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
    const before = existingContent.slice(0, beginIdx);
    const after = existingContent.slice(endIdx + AGENTS_MD_END_MARKER.length);
    nextContent = `${before}${managedBlock}${after}`;
  } else {
    if (!hasAnyMandatory) {
      return { path: agentsMdPath, updated: false };
    }
    const trimmedRight = existingContent.replace(/\s+$/, '');
    nextContent = trimmedRight
      ? `${trimmedRight}\n\n${managedBlock}\n`
      : `${managedBlock}\n`;
  }

  if (nextContent === existingContent) {
    return { path: agentsMdPath, updated: false };
  }

  await atomicWriteFile(agentsMdPath, nextContent);
  return { path: agentsMdPath, updated: true };
}

function isRequireSignedEnvEnabled(): boolean {
  const raw = process.env.TBOAT_REQUIRE_SIGNED_MANIFESTS?.trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

function hasManagedScriptsOnDisk(meta: TboatManagedSkillMeta): boolean {
  if (meta.containsScripts) return true;
  if (meta.managedFiles) {
    return meta.managedFiles.some(
      (f) => f.isExecutable || f.mode === SKILL_BUNDLE_MODE_EXECUTABLE || f.isScript || isScriptBundleFile(f),
    );
  }
  return false;
}

export async function syncSkillsFromServer(
  apiClient: SkillSyncApiClient,
  options: SkillSyncOptions,
): Promise<SkillSyncSummary> {
  const manifest = await apiClient.getSkillsManifest();
  if (options.teamId && options.teamId !== manifest.teamId) {
    throw new Error('Skill manifest does not belong to this team.');
  }

  // Step 0: Ed25519 Manifest Signature Verification BEFORE touching disk
  const requireSigned =
    Boolean(options.requireSignedManifests) ||
    options.signaturePolicy === 'required' ||
    isRequireSignedEnvEnabled();
  const knownKeys: SkillSigningPublicKey[] = [...(options.signingKeys ?? [])];
  let keysRefreshed = false;

  const verifyWithKeyRefresh = async (
    verifyFn: (keys: ReadonlyArray<SkillSigningPublicKey>) => SignatureVerifyResult,
  ): Promise<SignatureVerifyResult> => {
    let result = verifyFn(knownKeys);
    if (!result.ok && result.unknownKeyId && !keysRefreshed && apiClient.getSkillSigningKeys) {
      keysRefreshed = true;
      const fetched = await apiClient.getSkillSigningKeys();
      const rotation = validateSigningKeyRotation(knownKeys, fetched.keys, {
        verifyDerivedKeyId: true,
      });
      if (!rotation.ok) {
        return {
          ok: false,
          reason: rotation.reason ?? 'Signing key rotation validation failed',
        };
      }
      const existingIds = new Set(knownKeys.map((k) => k.keyId));
      let added = false;
      for (const key of rotation.keys) {
        if (!existingIds.has(key.keyId)) {
          knownKeys.push(key);
          existingIds.add(key.keyId);
          added = true;
        }
      }
      if (added) {
        await options.onSigningKeysUpdated?.([...knownKeys]);
      }
      result = verifyFn(knownKeys);
    }
    return result;
  };

  let signatureVerified = false;
  if (manifest.signature) {
    const sigResult = await verifyWithKeyRefresh((keys) =>
      verifySkillManifestSignature(manifest, keys),
    );
    if (!sigResult.ok) {
      throw new Error(
        `Skill manifest signature verification failed: ${sigResult.reason ?? 'invalid signature'}`,
      );
    }
    signatureVerified = true;
  } else if (requireSigned) {
    throw new Error('Skill manifest is unsigned, but signed manifests are required by policy.');
  } else {
    options.onWarning?.(
      'Skill manifest is unsigned (legacy server compatibility mode); proceeding without signature verification.',
    );
  }

  const targetTeamId = manifest.teamId;
  const normalizedServer = normalizeServerKey(options.serverUrl);
  const activeSkills = manifest.skills.filter(
    (s) => s.status === 'active' && isSafeSlug(s.slug) && allowsSkill(s, options.audience ?? 'personal'),
  );
  const activeManifestSkillIds = new Set(
    manifest.skills.filter((s) => s.status === 'active').map((s) => s.skillId),
  );
  const mandatorySkills = activeSkills.filter((s) => isTeamWideSkill(s) && s.enforcementMode === 'mandatory');

  const targets: AgentSkillDirectoryTarget[] = [
    {
      label: 'primary',
      dir: path.resolve(options.primarySkillsDir),
      audience: options.audience ?? 'personal',
      docsOnly: Boolean(options.docsOnly || options.primaryDocsOnly),
    },
  ];
  const pushTarget = (target: AgentSkillDirectoryTarget) => {
    const resolved = path.resolve(target.dir);
    const audience = target.audience ?? options.audience ?? 'shared';
    const effectiveTargetDocsOnly = Boolean(options.docsOnly || target.docsOnly);
    const existing = targets.find((other) => other.dir === resolved);
    if (existing && existing.audience !== audience) {
      throw new Error('Skill directories for different audiences must be separate.');
    }
    if (existing) {
      existing.docsOnly = Boolean(existing.docsOnly || effectiveTargetDocsOnly);
    } else {
      targets.push({
        ...target,
        dir: resolved,
        audience,
        docsOnly: effectiveTargetDocsOnly,
      });
    }
  };

  if (options.teamSkillsDir) {
    pushTarget({
      label: 'team',
      dir: options.teamSkillsDir,
      audience: 'shared',
      docsOnly: Boolean(options.docsOnly || options.teamDocsOnly),
    });
  }
  for (const target of options.extraSkillDirs ?? []) {
    pushTarget(target);
  }
  for (const target of options.agentSkillDirs ?? []) {
    pushTarget(target);
  }
  for (const target of targets) assertIsolatedSkillDirectory(target.dir);

  const contentCache = new Map<string, SkillContentPayload>();
  const bundlePayloadCache = new Map<string, SkillBundlePayload>();
  const blobMemoryCache = new Map<string, Buffer>();
  const blobCacheDir = options.blobCacheDir ?? null;
  let wroteToDiskBlobCache = false;

  const summary: SkillSyncSummary = {
    manifestHash: manifest.manifestHash,
    activeSkillCount: activeSkills.length,
    mandatorySkillCount: mandatorySkills.length,
    docsOnly: Boolean(manifest.docsOnly || options.docsOnly),
    signatureVerified,
    synced: [],
    unchanged: [],
    disabled: [],
    deferredAgy: [],
    skippedUnmanaged: [],
    updatedAgentsMd: [],
    errors: [],
  };

  const fetchVerifiedContent = async (
    entry: SkillManifestEntry,
  ): Promise<SkillContentPayload> => {
    const cached = contentCache.get(entry.skillId);
    if (cached) {
      return cached;
    }
    const payload = await apiClient.getSkillContent(entry.skillId);
    // Label-only revisions can share a source hash with the previous version.
    if (payload.version !== entry.version) throw new Error(`Skill version changed during sync: ${entry.slug}`);
    const actualHash = computeSha256Hex(payload.content);
    const expectedPayloadHash = normalizeContentHash(payload.contentHash);
    const expectedManifestHash = normalizeContentHash(entry.contentHash);

    if (actualHash !== expectedPayloadHash) {
      throw new Error(
        `SHA-256 verification failed for skill ${entry.slug} (${entry.skillId}): computed ${actualHash} !== payload ${expectedPayloadHash}`,
      );
    }
    if (expectedManifestHash && actualHash !== expectedManifestHash) {
      throw new Error(
        `SHA-256 mismatch against manifest for skill ${entry.slug} (${entry.skillId}): computed ${actualHash} !== manifest ${expectedManifestHash}`,
      );
    }

    contentCache.set(entry.skillId, payload);
    return payload;
  };

  const resolveServerBundleView = async (
    entry: SkillManifestEntry,
  ): Promise<{
    isBundle: boolean;
    serverFiles?: SkillBundleFile[];
    serverBundleHash?: string;
    serverDocsOnly: boolean;
    bundlePayload?: SkillBundlePayload;
  }> => {
    const serverDocsOnly = Boolean(manifest.docsOnly || entry.effectiveDocsOnly);

    if (Array.isArray(entry.files) && entry.files.length > 0) {
      const computedServerHash = computeBundleHash(entry.files);
      const declaredHash = entry.bundleHash ? normalizeContentHash(entry.bundleHash) : computedServerHash;
      if (declaredHash !== computedServerHash) {
        throw new Error(
          `Bundle hash mismatch in manifest for skill ${entry.slug} (${entry.skillId}): computed ${computedServerHash} !== manifest ${declaredHash}`,
        );
      }
      if (entry.bundleSignature) {
        const bSig = await verifyWithKeyRefresh((keys) =>
          verifySkillBundleSignature(
            {
              teamId: manifest.teamId,
              skillId: entry.skillId,
              slug: entry.slug,
              version: entry.version,
              bundleHash: declaredHash,
              effectiveDocsOnly: Boolean(entry.effectiveDocsOnly),
              signature: entry.bundleSignature!,
            },
            keys,
          ),
        );
        if (!bSig.ok) {
          throw new Error(
            `Bundle signature verification failed for skill ${entry.slug}: ${bSig.reason ?? 'invalid signature'}`,
          );
        }
      }
      return {
        isBundle: true,
        serverFiles: entry.files,
        serverBundleHash: declaredHash,
        serverDocsOnly,
      };
    }

    if (entry.bundleHash && apiClient.getSkillBundle) {
      let payload = bundlePayloadCache.get(entry.skillId);
      if (!payload) {
        const fetchedPayload = await apiClient.getSkillBundle(entry.skillId, entry.version);
        if (fetchedPayload.version !== entry.version) {
          throw new Error(`Skill bundle version changed during sync: ${entry.slug}`);
        }
        const computedHash = computeBundleHash(fetchedPayload.files);
        const payloadHash = normalizeContentHash(fetchedPayload.bundleHash);
        const manifestBundleHash = normalizeContentHash(entry.bundleHash);
        if (computedHash !== payloadHash || payloadHash !== manifestBundleHash) {
          throw new Error(
            `Bundle hash verification failed for skill ${entry.slug}: computed ${computedHash}, payload ${payloadHash}, manifest ${manifestBundleHash}`,
          );
        }
        const sigToVerify = fetchedPayload.signature ?? entry.bundleSignature;
        if (sigToVerify) {
          const bSig = await verifyWithKeyRefresh((keys) =>
            verifySkillBundleSignature(
              {
                teamId: manifest.teamId,
                skillId: entry.skillId,
                slug: entry.slug,
                version: entry.version,
                bundleHash: payloadHash,
                effectiveDocsOnly: Boolean(fetchedPayload.effectiveDocsOnly),
                signature: sigToVerify,
              },
              keys,
            ),
          );
          if (!bSig.ok) {
            throw new Error(
              `Bundle signature verification failed for skill ${entry.slug}: ${bSig.reason ?? 'invalid signature'}`,
            );
          }
        }
        bundlePayloadCache.set(entry.skillId, fetchedPayload);
        payload = fetchedPayload;
      }
      return {
        isBundle: true,
        serverFiles: payload.files,
        serverBundleHash: normalizeContentHash(payload.bundleHash),
        serverDocsOnly: Boolean(serverDocsOnly || payload.effectiveDocsOnly),
        bundlePayload: payload,
      };
    }

    return {
      isBundle: false,
      serverDocsOnly,
    };
  };

  for (const target of targets) {
    const nativeMirror = target !== targets[0];
    const isAgyTarget = target.filterAgent === 'antigravity';
    const agyFlushAllowed =
      !isAgyTarget ||
      Boolean(options.forceFlushAgy) ||
      Boolean(options.urgentAgyFlush) ||
      !options.canFlushAgySkills ||
      options.canFlushAgySkills();
    if (!isAgyTarget || agyFlushAllowed) {
      await mkdir(target.dir, { recursive: true });
      await cleanupStaleTempDirs(target.dir);
    }
    const applicableSkills = activeSkills.filter((entry) =>
      allowsSkill(entry, target.audience ?? 'shared') && entryAppliesToTarget(entry, target),
    );
    const activeSlugs = new Map(applicableSkills.map((s) => [s.skillId, s.slug]));

    // 1. Sync active skills into target dir
    for (const entry of applicableSkills) {
      const description = nativeMirror ? nativeDescription(entry) : entry.description;
      const skillDir = path.join(target.dir, entry.slug);
      const skillMdPath = path.join(skillDir, SKILL_BUNDLE_ENTRY_PATH);
      const disabledPath = path.join(skillDir, 'SKILL.md.disabled');
      const metaPath = path.join(skillDir, TBOAT_MANAGED_METADATA_FILE);

      let serverBundleView: Awaited<ReturnType<typeof resolveServerBundleView>>;
      try {
        serverBundleView = await resolveServerBundleView(entry);
      } catch (err) {
        summary.errors.push(
          err instanceof Error ? err.message : `Failed resolving bundle for ${entry.slug}: ${String(err)}`,
        );
        continue;
      }

      const effectiveDocsOnly = Boolean(
        serverBundleView.serverDocsOnly || target.docsOnly || options.docsOnly,
      );

      let effectiveFiles: SkillBundleFile[] | null = null;
      let effectiveBundleHash: string | null = null;
      let effectiveTotalSize = 0;
      let effectiveContainsScripts = false;
      let effectiveScriptCount = 0;

      if (serverBundleView.isBundle && serverBundleView.serverFiles) {
        // Defense-in-depth path & manifest validation before touching disk
        const preValidation = validateSkillBundleManifest(serverBundleView.serverFiles, {
          requireRootSkillMd: true,
        });
        if (!preValidation.valid) {
          summary.errors.push(
            `Invalid skill bundle manifest for ${entry.slug}: ${preValidation.issues
              .map((i) => `${i.code}${i.path ? `(${i.path})` : ''}: ${i.message}`)
              .join('; ')}`,
          );
          continue;
        }

        if (effectiveDocsOnly) {
          const filtered = filterDocsOnlyBundleFiles(serverBundleView.serverFiles);
          effectiveFiles = filtered.files;
          effectiveBundleHash = filtered.bundleHash;
          effectiveTotalSize = filtered.totalSize;
          effectiveContainsScripts = false;
          effectiveScriptCount = 0;
        } else {
          effectiveFiles = [...serverBundleView.serverFiles];
          effectiveBundleHash = serverBundleView.serverBundleHash ?? computeBundleHash(effectiveFiles);
          effectiveTotalSize = effectiveFiles.reduce((acc, f) => acc + f.size, 0);
          effectiveScriptCount = effectiveFiles.filter((f) => isScriptBundleFile(f)).length;
          effectiveContainsScripts = effectiveScriptCount > 0;
        }
      }

      const dirExists = await pathExists(skillDir);
      let existingMeta: TboatManagedSkillMeta | null = null;
      let replacingDeprecatedSkill = false;

      if (dirExists) {
        existingMeta = await readManagedMeta(skillDir);
        const belongsToDifferentTeamOrServer = Boolean(
          existingMeta &&
            ((existingMeta.teamId && existingMeta.teamId !== targetTeamId) ||
              (normalizedServer &&
                existingMeta.serverUrl &&
                normalizeServerKey(existingMeta.serverUrl) !== normalizedServer)),
        );
        const isDeprecatedReplacement = Boolean(
          existingMeta &&
            !belongsToDifferentTeamOrServer &&
            existingMeta.skillId !== entry.skillId &&
            !activeManifestSkillIds.has(existingMeta.skillId),
        );

        if (
          !existingMeta ||
          belongsToDifferentTeamOrServer ||
          (existingMeta.skillId !== entry.skillId && !isDeprecatedReplacement)
        ) {
          summary.skippedUnmanaged.push({
            directory: target.dir,
            slug: entry.slug,
            skillId: entry.skillId,
            reason: existingMeta
              ? `Existing managed skill belongs to a different skill or team (${existingMeta.skillId})`
              : 'Directory exists without .tboat-managed.json (unmanaged user skill)',
          });
          continue;
        }

        replacingDeprecatedSkill = isDeprecatedReplacement;

        // Verify ALL tracked managed files on disk before upgrading or taking over
        // a deprecated slug so locally edited managed files are NEVER overwritten.
        const managedRecords = getManagedFileRecords(existingMeta);
        const activeFile = await pathExists(skillMdPath);
        let locallyEdited = false;
        let allManagedFilesPresentAndExact = true;

        for (const rec of managedRecords) {
          const pathCheck = normalizeBundleFilePath(rec.path);
          if (!pathCheck.ok) {
            allManagedFilesPresentAndExact = false;
            continue;
          }
          const normalPath = pathCheck.path;
          const activeEntryPath = resolveBundleDiskPath(skillDir, normalPath);
          const disabledEntryPath = resolveBundleDiskPath(skillDir, `${normalPath}.disabled`);
          const diskPath =
            isSkillEntrypointPath(normalPath) &&
            !(await pathExists(activeEntryPath)) &&
            (await pathExists(disabledEntryPath))
              ? disabledEntryPath
              : activeEntryPath;
          const st = await lstatOrNull(diskPath);
          if (!st) {
            allManagedFilesPresentAndExact = false;
            continue;
          }
          if (!st.isFile()) {
            locallyEdited = true;
            break;
          }
          const localHash = computeSha256Hex(await readFile(diskPath));
          if (localHash !== normalizeContentHash(rec.diskSha256)) {
            locallyEdited = true;
            break;
          }
          if (process.platform !== 'win32' && existingMeta.managedFiles) {
            const expectedMode =
              rec.isExecutable || rec.mode === SKILL_BUNDLE_MODE_EXECUTABLE
                ? SKILL_BUNDLE_MODE_EXECUTABLE
                : SKILL_BUNDLE_MODE_REGULAR;
            if ((st.mode & 0o777) !== expectedMode) {
              allManagedFilesPresentAndExact = false;
            }
          }
        }

        if (locallyEdited) {
          summary.skippedUnmanaged.push({
            directory: target.dir,
            slug: entry.slug,
            skillId: entry.skillId,
            reason: 'Managed Skill was edited locally',
          });
          continue;
        }

        // Upgrade legacy ownership metadata without rewriting locally edited files
        // or touching AGY directories while an active session is open.
        if (!replacingDeprecatedSkill && existingMeta.scope == null && (!isAgyTarget || agyFlushAllowed)) {
          existingMeta.scope = entry.scope;
          existingMeta.departmentId = entry.departmentId ?? null;
          existingMeta.teamId = targetTeamId;
          existingMeta.serverUrl ??= normalizedServer;
          await atomicWriteFile(metaPath, `${JSON.stringify(existingMeta, null, 2)}\n`);
        }

        const baseMetaMatches =
          !replacingDeprecatedSkill &&
          activeFile &&
          existingMeta.status === 'active' &&
          existingMeta.scope === entry.scope &&
          existingMeta.departmentId === (entry.departmentId ?? null) &&
          existingMeta.version === entry.version &&
          existingMeta.slug === entry.slug &&
          existingMeta.name === entry.name &&
          existingMeta.description === description &&
          existingMeta.enforcementMode === entry.enforcementMode &&
          existingMeta.targetAgents?.join() === entry.targetAgents.join() &&
          (existingMeta.dependencyTargetAgents ?? []).join() ===
            (entry.dependencyTargetAgents ?? []).join() &&
          nativeMirror === Boolean(existingMeta.nativeContentHash) &&
          normalizeContentHash(existingMeta.contentHash) === normalizeContentHash(entry.contentHash);

        const bundleMatches = effectiveFiles
          ? Boolean(
              allManagedFilesPresentAndExact &&
                existingMeta.bundleHash &&
                effectiveBundleHash &&
                normalizeContentHash(existingMeta.bundleHash) === effectiveBundleHash &&
                Boolean(existingMeta.docsOnly) === effectiveDocsOnly &&
                existingMeta.managedFiles &&
                existingMeta.managedFiles.length === effectiveFiles.length,
            )
          : !(existingMeta.managedFiles && existingMeta.managedFiles.length > 1);

        if (baseMetaMatches && bundleMatches) {
          summary.unchanged.push({
            directory: target.dir,
            slug: entry.slug,
            skillId: entry.skillId,
            version: entry.version,
            ...(effectiveBundleHash ? { bundleHash: effectiveBundleHash } : {}),
            ...(effectiveFiles ? { fileCount: effectiveFiles.length } : {}),
          });
          continue;
        }
      }

      const sameSkillMeta = replacingDeprecatedSkill ? null : existingMeta;

      // Defer routine additions/updates to AGY targets while an active AGY session is within its
      // 5-minute idle window, so AGY KV cache is not wiped mid-conversation.
      // Urgent revocations, rollbacks (server urgent/urgentSyncAt, version downgrade, content or
      // bundle hash reverting to a prior version), and tightening to docs_only ALWAYS flush immediately.
      const entryUrgentSyncAt =
        typeof entry.urgentSyncAt === 'string' && entry.urgentSyncAt.trim()
          ? entry.urgentSyncAt.trim()
          : null;
      const hasUnappliedUrgentSyncAt =
        entryUrgentSyncAt !== null &&
        entryUrgentSyncAt !== (sameSkillMeta?.lastUrgentSyncAt ?? null);
      const isManifestUrgent =
        (entry.urgent === true &&
          (entryUrgentSyncAt === null || hasUnappliedUrgentSyncAt)) ||
        (hasUnappliedUrgentSyncAt &&
          (sameSkillMeta !== null || entry.urgent !== false));

      const normalizedEntryHash = normalizeContentHash(entry.contentHash);
      const isContentRollback =
        sameSkillMeta !== null &&
        sameSkillMeta.status === 'active' &&
        (entry.version < sameSkillMeta.version ||
          (normalizedEntryHash !== normalizeContentHash(sameSkillMeta.contentHash) &&
            Boolean(sameSkillMeta.previousContentHashes?.includes(normalizedEntryHash))) ||
          Boolean(
            effectiveBundleHash &&
              sameSkillMeta.bundleHash &&
              effectiveBundleHash !== normalizeContentHash(sameSkillMeta.bundleHash) &&
              sameSkillMeta.previousBundleHashes?.includes(effectiveBundleHash),
          ));
      const isDocsOnlyTightening =
        effectiveDocsOnly &&
        sameSkillMeta !== null &&
        sameSkillMeta.status === 'active' &&
        !sameSkillMeta.docsOnly &&
        hasManagedScriptsOnDisk(sameSkillMeta);
      const isUrgentEntry =
        Boolean(options.urgentAgyFlush) ||
        isManifestUrgent ||
        isContentRollback ||
        isDocsOnlyTightening;

      if (isAgyTarget && !agyFlushAllowed && !isUrgentEntry) {
        summary.deferredAgy.push({
          directory: target.dir,
          slug: entry.slug,
          skillId: entry.skillId,
          version: entry.version,
          reason: 'agy_active_idle_window',
        });
        continue;
      }

      // ---- Branch A: Multi-file Skill Bundle atomic directory sync ----
      if (effectiveFiles && effectiveBundleHash) {
        const stagingDir = path.join(
          target.dir,
          `.${entry.slug}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`,
        );
        try {
          // 0. Inspect existing directory for user-added unmanaged files & check collisions BEFORE downloading blobs
          let unmanagedUserEntries: UnmanagedUserEntry[] = [];
          if (dirExists && existingMeta) {
            const prevManagedPaths = new Set(
              getManagedFileRecords(existingMeta).map((r) => r.path),
            );
            unmanagedUserEntries = await collectUnmanagedUserEntries(skillDir, prevManagedPaths);
            const collidingPath = findUnmanagedCollision(
              unmanagedUserEntries,
              effectiveFiles,
            );
            if (collidingPath) {
              summary.skippedUnmanaged.push({
                directory: target.dir,
                slug: entry.slug,
                skillId: entry.skillId,
                reason: `Unmanaged user file collides with incoming bundle file: ${collidingPath}`,
              });
              continue;
            }
          }

          // 1. Collect reusable raw files from existing managed directory (matched by SHA-256)
          const localReusableBySha = new Map<string, string>();
          if (dirExists && existingMeta) {
            for (const rec of getManagedFileRecords(existingMeta)) {
              const sha = normalizeContentHash(rec.sha256);
              if (sha === normalizeContentHash(rec.diskSha256)) {
                const check = normalizeBundleFilePath(rec.path);
                if (check.ok && !localReusableBySha.has(sha)) {
                  localReusableBySha.set(sha, resolveBundleDiskPath(skillDir, check.path));
                }
              }
            }
          }

          // Seed root SKILL.md bytes if already fetched via getSkillBundle
          if (serverBundleView.bundlePayload) {
            const rootBuf = Buffer.from(serverBundleView.bundlePayload.content, 'utf8');
            const rootSha = computeSha256Hex(rootBuf);
            if (!blobMemoryCache.has(rootSha)) {
              blobMemoryCache.set(rootSha, rootBuf);
            }
          }

          // 2. Resolve raw bytes per file (in-memory cache -> existing local skillDir -> disk blob cache -> missing list)
          const fileBuffers = new Map<string, Buffer>();
          const missingBySha = new Map<string, { sha256: string; size: number; paths: string[] }>();

          for (const file of effectiveFiles) {
            const normalizedSha = normalizeContentHash(file.sha256);
            let buf: Buffer | null = blobMemoryCache.get(normalizedSha) ?? null;

            if (!buf) {
              const localCandidate = localReusableBySha.get(normalizedSha);
              if (localCandidate) {
                const st = await lstatOrNull(localCandidate);
                if (st && st.isFile() && st.size === file.size) {
                  const candidateBytes = await readFile(localCandidate);
                  if (computeSha256Hex(candidateBytes) === normalizedSha) {
                    buf = candidateBytes;
                    blobMemoryCache.set(normalizedSha, buf);
                  }
                }
              }
            }

            if (!buf) {
              buf = await readBlobFromDiskCache(blobCacheDir, normalizedSha, file.size);
              if (buf) {
                blobMemoryCache.set(normalizedSha, buf);
              }
            }

            if (buf) {
              fileBuffers.set(file.path, buf);
            } else {
              const existingMissing = missingBySha.get(normalizedSha);
              if (existingMissing) {
                existingMissing.paths.push(file.path);
              } else {
                missingBySha.set(normalizedSha, {
                  sha256: normalizedSha,
                  size: file.size,
                  paths: [file.path],
                });
              }
            }
          }

          // 3. Download missing blobs (batch for small files <= 256 KiB, single GET for large/fallback)
          if (missingBySha.size > 0) {
            const batchCandidates = Array.from(missingBySha.values()).filter(
              (item) => item.size <= BLOB_BATCH_MAX_FILE_BYTES,
            );
            if (batchCandidates.length > 0 && apiClient.getSkillBlobsBatch) {
              let chunk: typeof batchCandidates = [];
              let chunkBytes = 0;
              const flushChunk = async () => {
                if (chunk.length === 0) return;
                const res = await apiClient.getSkillBlobsBatch!(
                  entry.skillId,
                  chunk.map((c) => c.sha256),
                  entry.version,
                );
                for (const item of chunk) {
                  const fetched = res.blobs[item.sha256];
                  if (!fetched) continue;
                  const buf = Buffer.from(fetched.contentBase64, 'base64');
                  const actualSha = computeSha256Hex(buf);
                  if (actualSha !== item.sha256 || buf.byteLength !== item.size) {
                    throw new Error(
                      `SHA-256 verification failed for blob ${item.sha256} in skill ${entry.slug}: computed ${actualSha} (${buf.byteLength}B), expected ${item.sha256} (${item.size}B)`,
                    );
                  }
                  blobMemoryCache.set(item.sha256, buf);
                  await writeBlobToDiskCache(blobCacheDir, item.sha256, buf);
                  if (blobCacheDir) wroteToDiskBlobCache = true;
                  for (const p of item.paths) fileBuffers.set(p, buf);
                  missingBySha.delete(item.sha256);
                }
                chunk = [];
                chunkBytes = 0;
              };

              for (const item of batchCandidates) {
                if (
                  chunk.length >= BLOB_BATCH_MAX_COUNT ||
                  (chunk.length > 0 && chunkBytes + item.size > BLOB_BATCH_MAX_TOTAL_BYTES)
                ) {
                  await flushChunk();
                }
                chunk.push(item);
                chunkBytes += item.size;
              }
              await flushChunk();
            }

            // Remaining blobs (large files or not returned by batch) -> single blob endpoint
            for (const item of Array.from(missingBySha.values())) {
              let buf: Buffer;
              if (apiClient.getSkillBlob) {
                buf = await apiClient.getSkillBlob(entry.skillId, item.sha256, entry.version);
              } else if (
                missingBySha.size === 1 &&
                item.paths.length === 1 &&
                item.paths[0] === SKILL_BUNDLE_ENTRY_PATH
              ) {
                const legacyPayload = await fetchVerifiedContent(entry);
                buf = Buffer.from(legacyPayload.content, 'utf8');
              } else {
                throw new Error(
                  `Cannot download missing bundle blob ${item.sha256} for skill ${entry.slug}: API client does not implement getSkillBlob/getSkillBlobsBatch`,
                );
              }
              const actualSha = computeSha256Hex(buf);
              if (actualSha !== item.sha256 || buf.byteLength !== item.size) {
                throw new Error(
                  `SHA-256 verification failed for blob ${item.sha256} in skill ${entry.slug}: computed ${actualSha} (${buf.byteLength}B), expected ${item.sha256} (${item.size}B)`,
                );
              }
              blobMemoryCache.set(item.sha256, buf);
              await writeBlobToDiskCache(blobCacheDir, item.sha256, buf);
              if (blobCacheDir) wroteToDiskBlobCache = true;
              for (const p of item.paths) fileBuffers.set(p, buf);
              missingBySha.delete(item.sha256);
            }
          }

          // 4. Verify every file's SHA-256 + size and recompute overall bundleHash before writing
          const verifiedManifestFiles: SkillBundleFile[] = [];
          for (const file of effectiveFiles) {
            const pathCheck = normalizeBundleFilePath(file.path);
            if (!pathCheck.ok) {
              throw new Error(`Unsafe bundle file path "${file.path}": ${pathCheck.message}`);
            }
            const rawBytes = fileBuffers.get(file.path);
            if (!rawBytes) {
              throw new Error(`Missing verified bytes for bundle file "${file.path}" in skill ${entry.slug}`);
            }
            const actualSha = computeSha256Hex(rawBytes);
            const expectedSha = normalizeContentHash(file.sha256);
            if (actualSha !== expectedSha || rawBytes.byteLength !== file.size) {
              throw new Error(
                `Integrity verification failed for "${file.path}" in skill ${entry.slug}: computed ${actualSha} !== ${expectedSha}`,
              );
            }
            const normalizedMode: 420 | 493 =
              file.isExecutable || file.mode === SKILL_BUNDLE_MODE_EXECUTABLE
                ? SKILL_BUNDLE_MODE_EXECUTABLE
                : SKILL_BUNDLE_MODE_REGULAR;
            verifiedManifestFiles.push({
              ...file,
              path: pathCheck.path,
              sha256: actualSha,
              size: rawBytes.byteLength,
              mode: normalizedMode,
              isExecutable: normalizedMode === SKILL_BUNDLE_MODE_EXECUTABLE,
            });
          }

          const verifiedBundleHash = computeBundleHash(verifiedManifestFiles);
          if (verifiedBundleHash !== effectiveBundleHash) {
            throw new Error(
              `Bundle hash integrity verification failed for skill ${entry.slug}: computed ${verifiedBundleHash} !== expected ${effectiveBundleHash}`,
            );
          }

          // 5. Stage all bundle files into sibling temporary directory
          await mkdir(target.dir, { recursive: true });
          await mkdir(stagingDir, { recursive: true });

          const managedFileRecords: TboatManagedFileRecord[] = [];
          let rootNativeContentHash: string | undefined;
          let rootServerContentHash = normalizeContentHash(entry.contentHash);
          const embeddedSubSkillContents: Array<{ path: string; content?: string }> = [];

          for (const file of verifiedManifestFiles) {
            const rawBytes = fileBuffers.get(file.path)!;
            const stagedFilePath = resolveBundleDiskPath(stagingDir, file.path);
            await mkdir(path.dirname(stagedFilePath), { recursive: true });

            let diskSha256: string;
            if (file.path === SKILL_BUNDLE_ENTRY_PATH) {
              rootServerContentHash = file.sha256;
              if (nativeMirror) {
                const rewritten = nativeSkillContent(entry, rawBytes.toString('utf8'), description);
                const rewrittenBuf = Buffer.from(rewritten, 'utf8');
                await writeFile(stagedFilePath, rewrittenBuf);
                diskSha256 = computeSha256Hex(rewrittenBuf);
                rootNativeContentHash = diskSha256;
              } else {
                await writeFile(stagedFilePath, rawBytes);
                diskSha256 = file.sha256;
              }
            } else {
              // All sub-skills, scripts, references, and binary assets are written byte-for-byte
              await writeFile(stagedFilePath, rawBytes);
              diskSha256 = file.sha256;
              if (isEmbeddedSubSkillPath(file.path)) {
                embeddedSubSkillContents.push({
                  path: file.path,
                  content: rawBytes.toString('utf8'),
                });
              }
            }

            if (process.platform !== 'win32') {
              await chmod(stagedFilePath, file.mode);
            }

            managedFileRecords.push({
              path: file.path,
              sha256: file.sha256,
              diskSha256,
              size: file.size,
              mode: file.mode,
              isExecutable: file.isExecutable,
              ...(isScriptBundleFile(file) ? { isScript: true } : {}),
            });
          }

          // 7. Preserve non-colliding user-added unmanaged files into stagingDir
          if (unmanagedUserEntries.length > 0) {
            await copyUnmanagedEntriesToStaging(unmanagedUserEntries, stagingDir, options.onWarning);
          }

          // 8. Write extended .tboat-managed.json and atomically swap directory
          const prevHash = sameSkillMeta ? normalizeContentHash(sameSkillMeta.contentHash) : '';
          const previousContentHashes = Array.from(
            new Set([
              ...(prevHash && prevHash !== rootServerContentHash ? [prevHash] : []),
              ...(sameSkillMeta?.previousContentHashes ?? []),
            ]),
          )
            .filter((h) => h && h !== rootServerContentHash)
            .slice(0, 10);

          const prevBundleHash = sameSkillMeta?.bundleHash
            ? normalizeContentHash(sameSkillMeta.bundleHash)
            : '';
          const previousBundleHashes = Array.from(
            new Set([
              ...(prevBundleHash && prevBundleHash !== verifiedBundleHash ? [prevBundleHash] : []),
              ...(sameSkillMeta?.previousBundleHashes ?? []),
            ]),
          )
            .filter((h) => h && h !== verifiedBundleHash)
            .slice(0, 10);

          const recordedUrgentSyncAt =
            entryUrgentSyncAt ?? sameSkillMeta?.lastUrgentSyncAt ?? null;
          const resolvedSubSkills =
            entry.subSkills && entry.subSkills.length > 0
              ? entry.subSkills.filter((sub) =>
                  verifiedManifestFiles.some((f) => f.path === sub.path),
                )
              : extractEmbeddedSubSkills(embeddedSubSkillContents);
          const resolvedRequires =
            entry.requires ?? serverBundleView.bundlePayload?.requires ?? [];

          const meta: TboatManagedSkillMeta = {
            managedBy: 'tboat',
            skillId: entry.skillId,
            slug: entry.slug,
            name: entry.name,
            description,
            scope: entry.scope,
            departmentId: entry.departmentId ?? null,
            version: entry.version,
            contentHash: rootServerContentHash,
            ...(previousContentHashes.length > 0 ? { previousContentHashes } : {}),
            ...(recordedUrgentSyncAt ? { lastUrgentSyncAt: recordedUrgentSyncAt } : {}),
            ...(rootNativeContentHash ? { nativeContentHash: rootNativeContentHash } : {}),
            bundleHash: verifiedBundleHash,
            ...(previousBundleHashes.length > 0 ? { previousBundleHashes } : {}),
            fileCount: verifiedManifestFiles.length,
            totalSize: effectiveTotalSize,
            containsScripts: effectiveContainsScripts,
            scriptCount: effectiveScriptCount,
            docsOnly: effectiveDocsOnly,
            ...(resolvedSubSkills.length > 0 ? { subSkills: resolvedSubSkills } : {}),
            ...(resolvedRequires.length > 0 ? { requires: resolvedRequires } : {}),
            managedFiles: managedFileRecords,
            ...(manifest.signature
              ? {
                  manifestSignature: manifest.signature,
                  signingKeyId: manifest.signature.keyId,
                }
              : {}),
            enforcementMode: entry.enforcementMode,
            targetAgents: entry.targetAgents,
            ...(entry.dependencyTargetAgents && entry.dependencyTargetAgents.length > 0
              ? { dependencyTargetAgents: [...entry.dependencyTargetAgents] }
              : {}),
            status: 'active',
            syncedAt: new Date().toISOString(),
            disabledAt: null,
            serverUrl: normalizedServer,
            teamId: targetTeamId,
          };
          await writeFile(
            path.join(stagingDir, TBOAT_MANAGED_METADATA_FILE),
            `${JSON.stringify(meta, null, 2)}\n`,
            'utf8',
          );

          await swapDirectoryAtomically(stagingDir, skillDir, entry.slug);

          summary.synced.push({
            directory: target.dir,
            slug: entry.slug,
            skillId: entry.skillId,
            version: entry.version,
            bundleHash: verifiedBundleHash,
            fileCount: verifiedManifestFiles.length,
            containsScripts: effectiveContainsScripts,
            docsOnly: effectiveDocsOnly,
          });
        } catch (err) {
          summary.errors.push(
            err instanceof Error ? err.message : `Failed syncing skill bundle ${entry.slug}: ${String(err)}`,
          );
        } finally {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        }
        continue;
      }

      // ---- Branch B: Legacy single-file SKILL.md sync (100% backward compatible) ----
      try {
        const payload = await fetchVerifiedContent(entry);
        const fileContent = nativeMirror ? nativeSkillContent(entry, payload.content, description) : payload.content;
        await mkdir(skillDir, { recursive: true });
        await atomicWriteFile(skillMdPath, fileContent);

        // If previously disabled (or replacing a disabled deprecated skill), clean up SKILL.md.disabled
        if (await pathExists(disabledPath)) {
          await rm(disabledPath, { force: true });
        }

        const nextContentHash = normalizeContentHash(payload.contentHash);
        const prevHash = sameSkillMeta ? normalizeContentHash(sameSkillMeta.contentHash) : '';
        const previousContentHashes = Array.from(
          new Set([
            ...(prevHash && prevHash !== nextContentHash ? [prevHash] : []),
            ...(sameSkillMeta?.previousContentHashes ?? []),
          ]),
        )
          .filter((h) => h && h !== nextContentHash)
          .slice(0, 10);
        const recordedUrgentSyncAt =
          entryUrgentSyncAt ?? sameSkillMeta?.lastUrgentSyncAt ?? null;
        const diskHash = computeSha256Hex(fileContent);

        const meta: TboatManagedSkillMeta = {
          managedBy: 'tboat',
          skillId: entry.skillId,
          slug: entry.slug,
          name: entry.name,
          description,
          scope: entry.scope,
          departmentId: entry.departmentId ?? null,
          version: payload.version,
          contentHash: nextContentHash,
          ...(previousContentHashes.length > 0 ? { previousContentHashes } : {}),
          ...(recordedUrgentSyncAt ? { lastUrgentSyncAt: recordedUrgentSyncAt } : {}),
          ...(nativeMirror ? { nativeContentHash: diskHash } : {}),
          fileCount: 1,
          totalSize: Buffer.byteLength(payload.content, 'utf8'),
          containsScripts: false,
          scriptCount: 0,
          docsOnly: effectiveDocsOnly,
          managedFiles: [
            {
              path: SKILL_BUNDLE_ENTRY_PATH,
              sha256: nextContentHash,
              diskSha256: diskHash,
              size: Buffer.byteLength(payload.content, 'utf8'),
              mode: SKILL_BUNDLE_MODE_REGULAR,
              isExecutable: false,
            },
          ],
          ...(manifest.signature
            ? {
                manifestSignature: manifest.signature,
                signingKeyId: manifest.signature.keyId,
              }
            : {}),
          enforcementMode: entry.enforcementMode,
          targetAgents: entry.targetAgents,
          ...(entry.dependencyTargetAgents && entry.dependencyTargetAgents.length > 0
            ? { dependencyTargetAgents: [...entry.dependencyTargetAgents] }
            : {}),
          status: 'active',
          syncedAt: new Date().toISOString(),
          disabledAt: null,
          serverUrl: normalizedServer,
          teamId: targetTeamId,
        };
        await atomicWriteFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`);

        summary.synced.push({
          directory: target.dir,
          slug: entry.slug,
          skillId: entry.skillId,
          version: payload.version,
          fileCount: 1,
          containsScripts: false,
          docsOnly: effectiveDocsOnly,
        });
      } catch (err) {
        summary.errors.push(
          err instanceof Error ? err.message : `Failed syncing skill ${entry.slug}: ${String(err)}`,
        );
      }
    }

    // 2. Disable withdrawn / deprecated / removed managed skills IMMEDIATELY on all targets
    // (including AGY, bypassing idle deferral so revoked/withdrawn skills stop taking effect right away).
    // NEVER touch unmanaged personal skills (dirs without .tboat-managed.json) or other-team dirs!
    if (!(await pathExists(target.dir))) {
      continue;
    }
    const existingEntries = await readdir(target.dir, { withFileTypes: true });
    for (const dirent of existingEntries) {
      if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
      const skillDir = path.join(target.dir, dirent.name);
      const existingMeta = await readManagedMeta(skillDir);
      if (!existingMeta) {
        continue; // Unmanaged user skill — never touch
      }
      if (targetTeamId && existingMeta.teamId && existingMeta.teamId !== targetTeamId) {
        continue; // Managed by a different team — never touch
      }
      if (
        normalizedServer &&
        existingMeta.serverUrl &&
        normalizeServerKey(existingMeta.serverUrl) !== normalizedServer
      ) {
        continue; // Managed by a different enterprise server — never touch
      }
      if (activeSlugs.get(existingMeta.skillId) === dirent.name) {
        continue; // Still active
      }

      if (await disableManagedSkill(skillDir, existingMeta)) {
        summary.disabled.push({
          directory: target.dir,
          slug: existingMeta.slug,
          skillId: existingMeta.skillId,
        });
      }
    }
  }

  if (wroteToDiskBlobCache) {
    await evictDiskBlobCacheIfNeeded(blobCacheDir);
  }

  // 3. Non-destructive AGENTS.md update across configured workspaces
  const workspaces = options.workspacePaths ?? [];
  const agentsMdDirResolved = path.resolve(options.teamSkillsDir ?? options.primarySkillsDir);
  const agentsMdTarget = targets.find((t) => t.dir === agentsMdDirResolved);
  const agentsMdDocsOnly = Boolean(
    manifest.docsOnly ||
      options.docsOnly ||
      agentsMdTarget?.docsOnly ||
      (options.teamSkillsDir ? options.teamDocsOnly : options.primaryDocsOnly),
  );
  for (const workspacePath of workspaces) {
    try {
      if (!(await pathExists(workspacePath))) {
        continue;
      }
      const res = await updateWorkspaceAgentsMd({
        workspacePath,
        mandatorySkills,
        primarySkillsDir: options.teamSkillsDir ?? options.primarySkillsDir,
        docsOnly: agentsMdDocsOnly,
        stageContext: options.stageContext && {
          ...options.stageContext,
          mandatorySkills: teamStageSkills(options.stageContext.mandatorySkills, activeSkills),
        },
      });
      if (res.updated) {
        summary.updatedAgentsMd.push(res.path);
      }
    } catch (err) {
      summary.errors.push(
        `Failed updating AGENTS.md in ${workspacePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return summary;
}

async function disableManagedSkill(skillDir: string, meta: TboatManagedSkillMeta): Promise<boolean> {
  const skillPath = path.join(skillDir, SKILL_BUNDLE_ENTRY_PATH);
  const disabledPath = path.join(skillDir, 'SKILL.md.disabled');
  const metaPath = path.join(skillDir, TBOAT_MANAGED_METADATA_FILE);
  const active = await pathExists(skillPath);
  const disabled = await pathExists(disabledPath);
  const managedRecords = getManagedFileRecords(meta);

  if (meta.scope && !isTeamWideSkill(meta)) {
    // Withdraw unmodified managed files for restricted (personal/department) skills.
    // Never delete locally edited managed files or user-added unmanaged files.
    const toRemove: string[] = [];
    let anyEdited = false;

    for (const rec of managedRecords) {
      const check = normalizeBundleFilePath(rec.path);
      if (!check.ok) continue;
      const expectedDiskHash = normalizeContentHash(rec.diskSha256);
      const activeEntryPath = resolveBundleDiskPath(skillDir, check.path);
      const disabledEntryPath = resolveBundleDiskPath(skillDir, `${check.path}.disabled`);
      const candidates = isSkillEntrypointPath(check.path)
        ? [activeEntryPath, disabledEntryPath]
        : [activeEntryPath];

      for (const filePath of candidates) {
        const st = await lstatOrNull(filePath);
        if (!st) continue;
        if (!st.isFile()) {
          anyEdited = true;
          continue;
        }
        const hash = computeSha256Hex(await readFile(filePath));
        if (hash === expectedDiskHash) {
          toRemove.push(filePath);
        } else {
          anyEdited = true;
        }
      }
    }

    if (!anyEdited) {
      for (const filePath of toRemove) {
        await rm(filePath, { force: true });
      }
      await rm(metaPath, { force: true });
      await removeEmptyDirsBottomUp(skillDir);
      await rmdir(skillDir).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOTEMPTY' && err.code !== 'ENOENT') throw err;
      });
      return true;
    }
  }

  // Collect all active unmodified managed embedded sub-skills so revocation disables them too
  const activeEmbeddedSubSkills: Array<{
    activePath: string;
    disabledPath: string;
  }> = [];
  for (const rec of managedRecords) {
    if (!isEmbeddedSubSkillPath(rec.path)) continue;
    const check = normalizeBundleFilePath(rec.path);
    if (!check.ok) continue;
    const subActivePath = resolveBundleDiskPath(skillDir, check.path);
    const st = await lstatOrNull(subActivePath);
    if (!st || !st.isFile()) continue;
    const hash = computeSha256Hex(await readFile(subActivePath));
    if (hash === normalizeContentHash(rec.diskSha256)) {
      activeEmbeddedSubSkills.push({
        activePath: subActivePath,
        disabledPath: resolveBundleDiskPath(skillDir, `${check.path}.disabled`),
      });
    }
  }

  if (!active && activeEmbeddedSubSkills.length === 0 && meta.status === 'disabled') {
    return false;
  }
  if (active) {
    // Do not overwrite a pre-existing disabled file that may also be user edited.
    await rename(skillPath, disabled ? `${disabledPath}.${randomBytes(6).toString('hex')}` : disabledPath);
  }
  for (const sub of activeEmbeddedSubSkills) {
    const subDisabledExists = await pathExists(sub.disabledPath);
    await rename(
      sub.activePath,
      subDisabledExists
        ? `${sub.disabledPath}.${randomBytes(6).toString('hex')}`
        : sub.disabledPath,
    );
  }

  // Strip POSIX executable bits from unmodified managed scripts/executables when disabling
  if (process.platform !== 'win32') {
    for (const rec of managedRecords) {
      if (isSkillEntrypointPath(rec.path)) continue;
      if (!rec.isExecutable && rec.mode !== SKILL_BUNDLE_MODE_EXECUTABLE && !rec.isScript && !isScriptBundleFile(rec)) {
        continue;
      }
      const check = normalizeBundleFilePath(rec.path);
      if (!check.ok) continue;
      const filePath = resolveBundleDiskPath(skillDir, check.path);
      const st = await lstatOrNull(filePath);
      if (!st || !st.isFile()) continue;
      const hash = computeSha256Hex(await readFile(filePath));
      if (hash === normalizeContentHash(rec.diskSha256)) {
        await chmod(filePath, SKILL_BUNDLE_MODE_REGULAR).catch(() => undefined);
      }
    }
  }

  const updatedMeta: TboatManagedSkillMeta = {
    ...meta,
    status: 'disabled',
    disabledAt: new Date().toISOString(),
  };
  await atomicWriteFile(metaPath, `${JSON.stringify(updatedMeta, null, 2)}\n`);
  return true;
}

export interface CleanupManagedSkillsOptions {
  targetDirs: string[];
  workspacePaths?: string[];
  teamId?: string | null;
  serverUrl?: string | null;
  /** Sign-out and account changes only revoke known personal/department copies. */
  restrictedOnly?: boolean;
}

export interface CleanupManagedSkillsSummary {
  disabled: Array<{ directory: string; slug: string; skillId: string }>;
  cleanedAgentsMd: string[];
  errors: string[];
}

/**
 * Removes TBoat's managed mandatory-skills block from a workspace's AGENTS.md
 * without touching any user-authored rules outside the markers.
 */
export async function removeWorkspaceAgentsMdManagedBlock(
  workspacePath: string,
): Promise<{ path: string; updated: boolean }> {
  const agentsMdPath = path.join(workspacePath, 'AGENTS.md');
  if (!(await pathExists(agentsMdPath))) {
    return { path: agentsMdPath, updated: false };
  }
  const existingContent = await readFile(agentsMdPath, 'utf8');
  const beginIdx = existingContent.indexOf(AGENTS_MD_BEGIN_MARKER);
  const endIdx = existingContent.indexOf(AGENTS_MD_END_MARKER);
  if (beginIdx === -1 || endIdx === -1 || endIdx <= beginIdx) {
    return { path: agentsMdPath, updated: false };
  }

  const before = existingContent.slice(0, beginIdx).replace(/\s+$/, '');
  const after = existingContent
    .slice(endIdx + AGENTS_MD_END_MARKER.length)
    .replace(/^\s+/, '');

  const joined = [before, after].filter(Boolean).join('\n\n').trim();
  // If AGENTS.md only contained TBoat's auto-generated heading and managed block, remove it cleanly.
  if (!joined || joined === '# Workspace Agent Guidelines') {
    await rm(agentsMdPath, { force: true });
    return { path: agentsMdPath, updated: true };
  }

  const nextContent = `${joined}\n`;
  if (nextContent === existingContent) {
    return { path: agentsMdPath, updated: false };
  }
  await atomicWriteFile(agentsMdPath, nextContent);
  return { path: agentsMdPath, updated: true };
}

/**
 * Safely disables TBoat-managed skills matching an enterprise team/server in the
 * given directories (NEVER touches unmanaged user skills) and cleans TBoat's
 * managed AGENTS.md block from the enterprise's configured workspaces.
 */
export async function cleanupManagedSkillsForSpace(
  options: CleanupManagedSkillsOptions,
): Promise<CleanupManagedSkillsSummary> {
  const summary: CleanupManagedSkillsSummary = {
    disabled: [],
    cleanedAgentsMd: [],
    errors: [],
  };

  const normalizedServer = normalizeServerKey(options.serverUrl);
  const targetTeamId = options.teamId?.trim() || null;

  const uniqueDirs = Array.from(new Set(options.targetDirs.map((d) => path.resolve(d))));
  for (const dir of uniqueDirs) assertIsolatedSkillDirectory(dir);
  for (const dir of uniqueDirs) {
    if (!(await pathExists(dir))) {
      continue;
    }
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const dirent of entries) {
        if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
        const skillDir = path.join(dir, dirent.name);
        const meta = await readManagedMeta(skillDir);
        if (!meta) continue; // Unmanaged user skill — never touch

        // Match by teamId/serverUrl when recorded on metadata; legacy managed skills without teamId also match.
        if (targetTeamId && meta.teamId && meta.teamId !== targetTeamId) {
          continue;
        }
        if (
          normalizedServer &&
          meta.serverUrl &&
          normalizeServerKey(meta.serverUrl) !== normalizedServer
        ) {
          continue;
        }

        if (options.restrictedOnly && (
          !meta.scope || isTeamWideSkill(meta) || !targetTeamId || meta.teamId !== targetTeamId
        )) continue;
        if (await disableManagedSkill(skillDir, meta)) {
          summary.disabled.push({
            directory: dir,
            slug: meta.slug,
            skillId: meta.skillId,
          });
        }
      }
    } catch (err) {
      summary.errors.push(
        err instanceof Error ? err.message : `Failed cleaning managed skills in ${dir}: ${String(err)}`,
      );
    }
  }

  for (const wsPath of options.workspacePaths ?? []) {
    try {
      const res = await removeWorkspaceAgentsMdManagedBlock(wsPath);
      if (res.updated) {
        summary.cleanedAgentsMd.push(res.path);
      }
    } catch (err) {
      summary.errors.push(
        err instanceof Error
          ? err.message
          : `Failed cleaning AGENTS.md in ${wsPath}: ${String(err)}`,
      );
    }
  }

  return summary;
}
