import zlib from 'node:zlib';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  SKILL_BUNDLE_ALLOWED_BINARY_EXTENSIONS,
  SKILL_BUNDLE_ENTRY_PATH,
  SKILL_BUNDLE_MAX_DEPENDENCY_DEPTH,
  SKILL_BUNDLE_MAX_FILES,
  SKILL_BUNDLE_MAX_FILE_BYTES,
  SKILL_BUNDLE_MAX_REQUIRES,
  SKILL_BUNDLE_MAX_TOTAL_BYTES,
  SKILL_BUNDLE_MAX_ZIP_BYTES,
  SKILL_BUNDLE_MAX_ZIP_EXPANSION_RATIO,
  SKILL_BUNDLE_MODE_EXECUTABLE,
  SKILL_BUNDLE_MODE_REGULAR,
  SKILL_SLUG_REGEX,
  Sha256HexSchema,
  computeBundleHash,
  detectHighRiskSkillContent,
  detectSkillDependencyCycle,
  diffSkillBundleFiles,
  expandSkillDependencies,
  extractEmbeddedSubSkills,
  isEmbeddedSubSkillPath,
  isExtensionAllowedForSkillBundle,
  isScriptBundleFile,
  isUnderScriptDirectory,
  matchesSkillVersionConstraint,
  normalizeBundleFilePath,
  parseSkillRequiresFromFrontmatter,
  sanitizeKnowledgeText,
  scanKnowledgeSecrets,
  validateSkillBundleManifest,
  type KnowledgeScanMode,
  type SecretFinding,
  type SkillBundleDiffResponse,
  type SkillBundleFile,
  type SkillBundleFileInput,
  type SkillBundleInspectZipResponse,
  type SkillBundleValidationIssue,
  type SkillBundleValidationResult,
  type SkillDependencySpec,
  type SkillSubSkillInfo,
} from '@tboat/protocol';
import type { DbExecutor, DbTransaction } from '../db/index.js';
import {
  departmentMembers,
  skillBlobs,
  skillVersionFiles,
  skillVersions,
  skills,
} from '../db/schema.js';
import { newId, sha256 } from '../lib/crypto.js';
import { buildUnifiedFileDiff } from '../lib/text-diff.js';
import { activePublishedSkill } from './skill-access.js';

// ============================================================
// Structured Bundle Error (preserves exact §7.2D top-level fields)
// ============================================================

export class SkillBundleError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly errorCode: string,
    message: string,
    public readonly payload: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SkillBundleError';
  }
}

// ============================================================
// Binary Magic, UTF-8 & Shebang Inspection
// ============================================================

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

export function detectExecutableBinaryMagic(buf: Buffer): string | null {
  if (buf.length >= 4) {
    // ELF: 7F 45 4C 46
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
      return 'ELF';
    }
    // Mach-O 32/64/BE/LE & Universal Fat binary
    const magic = buf.readUInt32BE(0);
    if (
      magic === 0xfeedface ||
      magic === 0xfeedfacf ||
      magic === 0xcefaedfe ||
      magic === 0xcffaedfe ||
      magic === 0xcafebabe ||
      magic === 0xbebafeca
    ) {
      return 'Mach-O';
    }
  }
  // Windows PE / DOS MZ executable
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    if (buf.length >= 64) {
      const peOffset = buf.readUInt32LE(0x3c);
      if (
        peOffset >= 0x40 &&
        peOffset + 4 <= buf.length &&
        buf[peOffset] === 0x50 &&
        buf[peOffset + 1] === 0x45 &&
        buf[peOffset + 2] === 0x00 &&
        buf[peOffset + 3] === 0x00
      ) {
        return 'Windows PE';
      }
      // Real DOS/PE stubs contain NUL bytes in the 64-byte MZ header; plain text starting with "MZ" does not.
      if (buf.subarray(0, 64).includes(0x00)) {
        return 'Windows MZ/PE';
      }
    } else if (buf.includes(0x00)) {
      return 'Windows MZ/PE';
    }
  }
  return null;
}

export function isValidUtf8Text(buf: Buffer): boolean {
  if (buf.includes(0x00)) {
    return false;
  }
  try {
    UTF8_FATAL_DECODER.decode(buf);
    return true;
  } catch {
    return false;
  }
}

export function hasShebangBytes(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21;
}

function isMarkdownPath(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.mdx');
}

export function resolveBundleFileScanMode(file: {
  path: string;
  isScript?: boolean;
}): KnowledgeScanMode {
  if (file.isScript) return 'script';
  if (isMarkdownPath(file.path)) return 'markdown';
  return 'plain';
}

export function validateRootSkillMarkdownContent(
  content: string,
  otherBundleFilesSizeBytes = 0,
): {
  contentBuf: Buffer;
  contentHash: string;
  rootFile: SkillBundleFile;
} {
  const contentBuf = Buffer.from(content, 'utf8');
  if (contentBuf.byteLength > SKILL_BUNDLE_MAX_FILE_BYTES) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      `Root "${SKILL_BUNDLE_ENTRY_PATH}" (${contentBuf.byteLength} bytes) exceeds maximum single-file size of ${SKILL_BUNDLE_MAX_FILE_BYTES} bytes`,
      {
        issues: [
          {
            code: 'file_too_large',
            path: SKILL_BUNDLE_ENTRY_PATH,
            message: `File "${SKILL_BUNDLE_ENTRY_PATH}" exceeds maximum single-file size of ${SKILL_BUNDLE_MAX_FILE_BYTES} bytes`,
          },
        ],
      },
    );
  }
  if (contentBuf.byteLength + otherBundleFilesSizeBytes > SKILL_BUNDLE_MAX_TOTAL_BYTES) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      `Bundle total size (${contentBuf.byteLength + otherBundleFilesSizeBytes} bytes) exceeds maximum limit of ${SKILL_BUNDLE_MAX_TOTAL_BYTES} bytes`,
      {
        issues: [
          {
            code: 'bundle_too_large',
            path: SKILL_BUNDLE_ENTRY_PATH,
            message: `Bundle total size exceeds maximum limit of ${SKILL_BUNDLE_MAX_TOTAL_BYTES} bytes`,
          },
        ],
      },
    );
  }
  const execMagic = detectExecutableBinaryMagic(contentBuf);
  if (execMagic) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      `Root "${SKILL_BUNDLE_ENTRY_PATH}" contains forbidden executable binary header (${execMagic})`,
      {
        issues: [
          {
            code: 'binary_executable_forbidden',
            path: SKILL_BUNDLE_ENTRY_PATH,
            message: `Root "${SKILL_BUNDLE_ENTRY_PATH}" contains forbidden executable binary header (${execMagic})`,
          },
        ],
      },
    );
  }
  if (!isValidUtf8Text(contentBuf) || hasShebangBytes(contentBuf)) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      'Root "SKILL.md" must be a non-executable UTF-8 Markdown document (mode 0644, without #! shebang)',
      {
        issues: [
          {
            code: 'binary_executable_forbidden',
            path: SKILL_BUNDLE_ENTRY_PATH,
            message:
              'Root "SKILL.md" must be a non-executable Markdown document (mode 0644, without #! shebang)',
          },
        ],
      },
    );
  }
  const contentHash = sha256(contentBuf);
  const rootFile: SkillBundleFile = {
    path: SKILL_BUNDLE_ENTRY_PATH,
    sha256: contentHash,
    size: contentBuf.byteLength,
    mode: SKILL_BUNDLE_MODE_REGULAR,
    isExecutable: false,
    isScript: false,
    mimeType: 'text/markdown',
  };
  return { contentBuf, contentHash, rootFile };
}

export function hasFrontmatterRequiresKey(markdown: string): boolean {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return false;
  return match[1]!.split(/\r?\n/).some((line) => /^["']?requires["']?[ \t]*:/.test(line));
}

export function sameSkillDependencies(
  a: ReadonlyArray<SkillDependencySpec>,
  b: ReadonlyArray<SkillDependencySpec>,
): boolean {
  if (a.length !== b.length) return false;
  const norm = (list: ReadonlyArray<SkillDependencySpec>) =>
    [...list]
      .map((d) => `${d.slug}\0${d.constraint ?? ''}`)
      .sort(compareCodePoint);
  const na = norm(a);
  const nb = norm(b);
  return na.every((item, idx) => item === nb[idx]);
}

function getLowerExt(normalizedPath: string): string {
  const slashIdx = normalizedPath.lastIndexOf('/');
  const base = slashIdx === -1 ? normalizedPath : normalizedPath.slice(slashIdx + 1);
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0) return '';
  return base.slice(dotIdx).toLowerCase();
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ============================================================
// Pure-Node Streaming Zip Extractor (Anti-Zip-Bomb & Anti-Symlink)
// ============================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  const nativeCrc32 = (zlib as unknown as { crc32?: (data: Uint8Array) => number }).crc32;
  if (typeof nativeCrc32 === 'function') {
    return nativeCrc32(buf) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipCentralEntry {
  rawName: string;
  flags: number;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttr: number;
  localHeaderOffset: number;
  isDirectory: boolean;
  isExecutable: boolean;
}

export interface ExtractedZipFile {
  path: string;
  content: Buffer;
  mode: 420 | 493;
  isExecutable: boolean;
}

const MAX_RAW_ZIP_CENTRAL_ENTRIES = 2000;
const ZIP_BOMB_RATIO_MIN_BYTES = 1024 * 1024; // 1 MiB threshold per §4.2

function isOsZipJunkPath(rawName: string): boolean {
  // Never silently hide traversal or backslash paths — let path validator reject them!
  if (
    rawName.includes('\\') ||
    rawName.startsWith('/') ||
    rawName.includes('\0') ||
    rawName.split('/').some((seg) => seg === '..')
  ) {
    return false;
  }
  const cleaned = rawName.replace(/^\.\//, '');
  const segments = cleaned.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) return true;
  if (segments[0]!.toLowerCase() === '__macosx') return true;
  const base = segments[segments.length - 1]!.toLowerCase();
  if (base === '.ds_store' || base === 'thumbs.db') return true;
  return false;
}

async function inflateRawBounded(
  compressed: Buffer,
  limits: {
    entryPath: string;
    compressedSize: number;
    zipTotalBytes: number;
    priorTotalUncompressed: number;
  },
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const inflater = zlib.createInflateRaw();
    const chunks: Buffer[] = [];
    let entryBytes = 0;
    let settled = false;

    const failWith = (err: Error) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      reject(err);
    };

    inflater.on('data', (chunk: Buffer) => {
      if (settled) return;
      entryBytes += chunk.length;
      const totalBytes = limits.priorTotalUncompressed + entryBytes;

      if (
        entryBytes > ZIP_BOMB_RATIO_MIN_BYTES &&
        limits.compressedSize > 0 &&
        entryBytes / limits.compressedSize > SKILL_BUNDLE_MAX_ZIP_EXPANSION_RATIO
      ) {
        failWith(
          new SkillBundleError(
            422,
            'bundle_zip_bomb_detected',
            `Zip entry "${limits.entryPath}" exceeded maximum expansion ratio (${SKILL_BUNDLE_MAX_ZIP_EXPANSION_RATIO}x)`,
          ),
        );
        return;
      }

      if (
        totalBytes > ZIP_BOMB_RATIO_MIN_BYTES &&
        limits.zipTotalBytes > 0 &&
        totalBytes / limits.zipTotalBytes > SKILL_BUNDLE_MAX_ZIP_EXPANSION_RATIO
      ) {
        failWith(
          new SkillBundleError(
            422,
            'bundle_zip_bomb_detected',
            `Zip archive exceeded maximum cumulative expansion ratio (${SKILL_BUNDLE_MAX_ZIP_EXPANSION_RATIO}x)`,
          ),
        );
        return;
      }

      if (totalBytes > SKILL_BUNDLE_MAX_TOTAL_BYTES) {
        failWith(
          new SkillBundleError(
            422,
            'bundle_zip_bomb_detected',
            `Zip archive uncompressed size exceeded limit of ${SKILL_BUNDLE_MAX_TOTAL_BYTES} bytes`,
          ),
        );
        return;
      }

      if (entryBytes > SKILL_BUNDLE_MAX_FILE_BYTES) {
        failWith(
          new SkillBundleError(
            422,
            'bundle_validation_failed',
            `File "${limits.entryPath}" exceeds maximum single-file size of ${SKILL_BUNDLE_MAX_FILE_BYTES} bytes`,
            {
              issues: [
                {
                  code: 'file_too_large',
                  path: limits.entryPath,
                  message: `File "${limits.entryPath}" exceeds maximum single-file size of ${SKILL_BUNDLE_MAX_FILE_BYTES} bytes`,
                },
              ],
            },
          ),
        );
        return;
      }

      chunks.push(chunk);
    });

    inflater.on('error', (err) => {
      failWith(
        new SkillBundleError(
          422,
          'bundle_validation_failed',
          `Failed to decompress zip entry "${limits.entryPath}": ${err.message}`,
        ),
      );
    });

    inflater.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, entryBytes));
    });

    // Feed compressed bytes in bounded chunks so data events fire incrementally.
    const STEP = 16 * 1024;
    let offset = 0;
    const pump = () => {
      while (!settled && offset < compressed.length) {
        const end = Math.min(offset + STEP, compressed.length);
        const ok = inflater.write(compressed.subarray(offset, end));
        offset = end;
        if (!ok) {
          inflater.once('drain', pump);
          return;
        }
      }
      if (!settled) {
        inflater.end();
      }
    };
    pump();
  });
}

export async function extractSkillBundleZip(
  zipBuffer: Buffer,
): Promise<ExtractedZipFile[]> {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.byteLength < 22) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      'Invalid or truncated ZIP archive',
    );
  }
  if (zipBuffer.byteLength > SKILL_BUNDLE_MAX_ZIP_BYTES) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      `ZIP archive (${zipBuffer.byteLength} bytes) exceeds maximum upload size of ${SKILL_BUNDLE_MAX_ZIP_BYTES} bytes`,
    );
  }

  // Locate End of Central Directory (EOCD) record (0x06054b50)
  const minEocdOffset = Math.max(0, zipBuffer.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minEocdOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBuffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      'Invalid ZIP archive: End of Central Directory record not found',
    );
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize > eocdOffset
  ) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      'Unsupported ZIP64 or corrupted central directory offsets',
    );
  }
  if (totalEntries > MAX_RAW_ZIP_CENTRAL_ENTRIES) {
    throw new SkillBundleError(
      422,
      'bundle_zip_bomb_detected',
      `ZIP archive contains ${totalEntries} entries, exceeding safety cap`,
    );
  }

  const parsedEntries: ZipCentralEntry[] = [];
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > cdEnd || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new SkillBundleError(
        422,
        'bundle_validation_failed',
        'Corrupted ZIP central directory entry',
      );
    }
    const flags = zipBuffer.readUInt16LE(cursor + 8);
    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
    const crc32 = zipBuffer.readUInt32LE(cursor + 16);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const externalAttr = zipBuffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nextCursor = nameStart + nameLen + extraLen + commentLen;
    if (nextCursor > cdEnd) {
      throw new SkillBundleError(
        422,
        'bundle_validation_failed',
        'Truncated ZIP central directory filename/extra fields',
      );
    }
    const rawName = zipBuffer.subarray(nameStart, nameStart + nameLen).toString('utf8');
    cursor = nextCursor;

    if ((flags & 0x1) !== 0) {
      throw new SkillBundleError(
        422,
        'bundle_validation_failed',
        `Encrypted ZIP entry "${rawName}" is not supported`,
      );
    }

    const unixType = (externalAttr >>> 16) & 0o170000;
    if (unixType === 0o120000) {
      throw new SkillBundleError(
        422,
        'bundle_symlink_forbidden',
        `Symbolic link "${rawName}" is forbidden in Skill Bundle archives`,
        { path: rawName },
      );
    }
    if (
      unixType === 0o010000 ||
      unixType === 0o020000 ||
      unixType === 0o060000 ||
      unixType === 0o140000
    ) {
      throw new SkillBundleError(
        422,
        'bundle_validation_failed',
        `Special filesystem entry "${rawName}" is forbidden in Skill Bundle archives`,
      );
    }

    const isDirectory = rawName.endsWith('/') || unixType === 0o040000;
    if (isDirectory) continue;

    if (isOsZipJunkPath(rawName)) {
      continue;
    }

    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw new SkillBundleError(
        422,
        'bundle_validation_failed',
        `Unsupported ZIP compression method (${compressionMethod}) for "${rawName}"`,
      );
    }

    const unixPerm = (externalAttr >>> 16) & 0o777;
    const isExecutable = unixType === 0o100000 && (unixPerm & 0o111) !== 0;

    parsedEntries.push({
      rawName,
      flags,
      compressionMethod,
      crc32,
      compressedSize,
      uncompressedSize,
      externalAttr,
      localHeaderOffset,
      isDirectory: false,
      isExecutable,
    });
  }

  // Strip a single shared top-level wrapper directory (e.g. macOS Finder zip `my-skill/SKILL.md`)
  let stripPrefix: string | null = null;
  if (parsedEntries.length > 0) {
    const cleanedNames = parsedEntries.map((e) => e.rawName.replace(/^\.\//, ''));
    const hasRootSkillMd = cleanedNames.includes(SKILL_BUNDLE_ENTRY_PATH);
    if (!hasRootSkillMd && cleanedNames.every((n) => n.includes('/') && !n.startsWith('/'))) {
      const firstSeg = cleanedNames[0]!.split('/', 1)[0]!;
      if (
        firstSeg &&
        firstSeg !== '.' &&
        firstSeg !== '..' &&
        cleanedNames.every((n) => n.startsWith(`${firstSeg}/`)) &&
        cleanedNames.includes(`${firstSeg}/${SKILL_BUNDLE_ENTRY_PATH}`)
      ) {
        stripPrefix = `${firstSeg}/`;
      }
    }
  }

  if (parsedEntries.length > SKILL_BUNDLE_MAX_FILES) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      `ZIP archive contains ${parsedEntries.length} files, exceeding the limit of ${SKILL_BUNDLE_MAX_FILES}`,
      {
        issues: [
          {
            code: 'too_many_files',
            message: `Bundle contains ${parsedEntries.length} files, exceeding the limit of ${SKILL_BUNDLE_MAX_FILES}`,
          },
        ],
      },
    );
  }

  const extracted: ExtractedZipFile[] = [];
  let totalDecompressed = 0;

  for (const entry of parsedEntries) {
    let relPath = entry.rawName.replace(/^\.\//, '');
    if (stripPrefix && relPath.startsWith(stripPrefix)) {
      relPath = relPath.slice(stripPrefix.length);
    }

    const lfh = entry.localHeaderOffset;
    if (lfh + 30 > zipBuffer.length || zipBuffer.readUInt32LE(lfh) !== 0x04034b50) {
      throw new SkillBundleError(
        422,
        'bundle_validation_failed',
        `Corrupted ZIP local file header for "${relPath}"`,
      );
    }
    const localNameLen = zipBuffer.readUInt16LE(lfh + 26);
    const localExtraLen = zipBuffer.readUInt16LE(lfh + 28);
    const dataStart = lfh + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataStart > zipBuffer.length || dataEnd > zipBuffer.length) {
      throw new SkillBundleError(
        422,
        'bundle_validation_failed',
        `ZIP entry "${relPath}" data range exceeds archive bounds`,
      );
    }

    const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
    let content: Buffer;

    if (entry.compressionMethod === 0) {
      if (compressedSlice.byteLength > SKILL_BUNDLE_MAX_FILE_BYTES) {
        throw new SkillBundleError(
          422,
          'bundle_validation_failed',
          `File "${relPath}" exceeds maximum single-file size of ${SKILL_BUNDLE_MAX_FILE_BYTES} bytes`,
          {
            issues: [
              {
                code: 'file_too_large',
                path: relPath,
                message: `File "${relPath}" exceeds maximum single-file size of ${SKILL_BUNDLE_MAX_FILE_BYTES} bytes`,
              },
            ],
          },
        );
      }
      if (totalDecompressed + compressedSlice.byteLength > SKILL_BUNDLE_MAX_TOTAL_BYTES) {
        throw new SkillBundleError(
          422,
          'bundle_zip_bomb_detected',
          `Zip archive uncompressed size exceeded limit of ${SKILL_BUNDLE_MAX_TOTAL_BYTES} bytes`,
        );
      }
      content = Buffer.from(compressedSlice);
    } else {
      content = await inflateRawBounded(compressedSlice, {
        entryPath: relPath,
        compressedSize: entry.compressedSize,
        zipTotalBytes: zipBuffer.byteLength,
        priorTotalUncompressed: totalDecompressed,
      });
    }

    const actualCrc = computeCrc32(content);
    if (entry.crc32 !== 0 && actualCrc !== entry.crc32) {
      throw new SkillBundleError(
        422,
        'bundle_validation_failed',
        `CRC-32 checksum mismatch for ZIP entry "${relPath}"`,
      );
    }

    totalDecompressed += content.byteLength;

    // Force static binary assets (e.g. PNG/PDF) extracted from Zip to 0644 non-executable
    const ext = getLowerExt(relPath);
    const isAllowedStaticBinary = Boolean(ext && SKILL_BUNDLE_ALLOWED_BINARY_EXTENSIONS.has(ext));
    const isExec = isAllowedStaticBinary ? false : entry.isExecutable;

    extracted.push({
      path: relPath,
      content,
      mode: isExec ? SKILL_BUNDLE_MODE_EXECUTABLE : SKILL_BUNDLE_MODE_REGULAR,
      isExecutable: isExec,
    });
  }

  return extracted;
}

// ============================================================
// Content-Addressed Tenant Blob Storage Helpers
// ============================================================

export async function checkTeamBlobs(
  db: DbExecutor,
  teamId: string,
  hashes: ReadonlyArray<string>,
): Promise<{ existing: string[]; missing: string[] }> {
  const unique = Array.from(new Set(hashes.map((h) => h.toLowerCase())));
  if (unique.length === 0) {
    return { existing: [], missing: [] };
  }

  const rows = await db
    .select({ sha256: skillBlobs.sha256 })
    .from(skillBlobs)
    .where(and(eq(skillBlobs.teamId, teamId), inArray(skillBlobs.sha256, unique)));

  const existingSet = new Set(rows.map((r) => r.sha256.toLowerCase()));
  const existing: string[] = [];
  const missing: string[] = [];
  for (const hash of unique) {
    if (existingSet.has(hash)) {
      existing.push(hash);
    } else {
      missing.push(hash);
    }
  }
  return { existing, missing };
}

export async function putTeamBlob(
  db: DbExecutor,
  params: {
    teamId: string;
    expectedSha256: string;
    content: Buffer;
    mimeType?: string | null;
    createdByUserId?: string | null;
  },
): Promise<{
  sha256: string;
  size: number;
  isText: boolean;
  mimeType: string | null;
  created: boolean;
}> {
  const expected = params.expectedSha256.trim().toLowerCase();
  if (!Sha256HexSchema.safeParse(expected).success) {
    throw new SkillBundleError(
      400,
      'invalid_sha256',
      'SHA-256 parameter must be a 64-character lowercase hexadecimal string',
    );
  }
  if (params.content.byteLength > SKILL_BUNDLE_MAX_FILE_BYTES) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      `Blob size (${params.content.byteLength} bytes) exceeds maximum file limit of ${SKILL_BUNDLE_MAX_FILE_BYTES} bytes`,
      {
        issues: [
          {
            code: 'file_too_large',
            message: `Blob exceeds limit of ${SKILL_BUNDLE_MAX_FILE_BYTES} bytes`,
          },
        ],
      },
    );
  }

  const actualSha = sha256(params.content);
  if (actualSha !== expected) {
    throw new SkillBundleError(
      422,
      'blob_hash_mismatch',
      `Uploaded blob SHA-256 (${actualSha}) does not match expected digest (${expected})`,
      { expectedSha256: expected, actualSha256: actualSha },
    );
  }

  const execMagic = detectExecutableBinaryMagic(params.content);
  if (execMagic) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      `Executable binary file (${execMagic}) is forbidden in Skill Bundles`,
      {
        issues: [
          {
            code: 'binary_executable_forbidden',
            message: `Executable binary file (${execMagic}) is forbidden in Skill Bundles`,
          },
        ],
      },
    );
  }

  const isText = isValidUtf8Text(params.content);
  const resolvedMimeType =
    params.mimeType?.trim() || (isText ? 'text/plain' : 'application/octet-stream');

  const inserted = await db
    .insert(skillBlobs)
    .values({
      teamId: params.teamId,
      sha256: actualSha,
      sizeBytes: params.content.byteLength,
      mimeType: resolvedMimeType,
      isText,
      content: params.content,
      createdByUserId: params.createdByUserId ?? null,
    })
    .onConflictDoNothing({ target: [skillBlobs.teamId, skillBlobs.sha256] })
    .returning({ sha256: skillBlobs.sha256 });

  if (inserted.length > 0) {
    return {
      sha256: actualSha,
      size: params.content.byteLength,
      isText,
      mimeType: resolvedMimeType,
      created: true,
    };
  }

  const [existing] = await db
    .select({
      sha256: skillBlobs.sha256,
      sizeBytes: skillBlobs.sizeBytes,
      isText: skillBlobs.isText,
      mimeType: skillBlobs.mimeType,
    })
    .from(skillBlobs)
    .where(and(eq(skillBlobs.teamId, params.teamId), eq(skillBlobs.sha256, actualSha)))
    .limit(1);

  return {
    sha256: actualSha,
    size: existing?.sizeBytes ?? params.content.byteLength,
    isText: existing?.isText ?? isText,
    mimeType: existing?.mimeType ?? resolvedMimeType,
    created: false,
  };
}

export async function ensureBundleBlobsPersisted(
  tx: DbExecutor,
  teamId: string,
  createdByUserId: string | null,
  blobs: ReadonlyMap<
    string,
    { content: Buffer; isText: boolean; mimeType?: string | null }
  >,
): Promise<void> {
  if (blobs.size === 0) return;
  const rows = Array.from(blobs.entries()).map(([hash, info]) => ({
    teamId,
    sha256: hash,
    sizeBytes: info.content.byteLength,
    mimeType: info.mimeType ?? (info.isText ? 'text/plain' : 'application/octet-stream'),
    isText: info.isText,
    content: info.content,
    createdByUserId,
  }));

  await tx
    .insert(skillBlobs)
    .values(rows)
    .onConflictDoNothing({ target: [skillBlobs.teamId, skillBlobs.sha256] });
}

export async function insertSkillVersionFiles(
  tx: DbExecutor,
  teamId: string,
  skillVersionId: string,
  files: ReadonlyArray<SkillBundleFile>,
): Promise<void> {
  if (files.length === 0) return;
  await tx.insert(skillVersionFiles).values(
    files.map((f) => ({
      id: newId(),
      teamId,
      skillVersionId,
      path: f.path,
      sha256: f.sha256,
      sizeBytes: f.size,
      mode: f.mode,
      isExecutable: f.isExecutable,
      isScript: Boolean(f.isScript),
      mimeType: f.mimeType ?? null,
    })),
  );
}

/**
 * Duplicates `skill_version_files` rows from a source version to a new rollback version,
 * ensuring the underlying `skill_blobs` exist (including for legacy single-file versions).
 */
export async function copySkillVersionFilesForRollback(
  tx: DbExecutor,
  params: {
    teamId: string;
    sourceVersion: typeof skillVersions.$inferSelect;
    targetVersionId: string;
    actorUserId: string | null;
  },
): Promise<{
  bundleHash: string;
  bundleFiles: SkillBundleFile[];
  fileCount: number;
  totalSizeBytes: number;
  containsScripts: boolean;
  scriptCount: number;
  subSkills: SkillSubSkillInfo[];
  requires: SkillDependencySpec[];
}> {
  const snapshot = resolveVersionBundleSnapshot(params.sourceVersion);
  const existingFileRows = await tx
    .select()
    .from(skillVersionFiles)
    .where(
      and(
        eq(skillVersionFiles.teamId, params.teamId),
        eq(skillVersionFiles.skillVersionId, params.sourceVersion.id),
      ),
    );

  if (existingFileRows.length > 0) {
    await tx.insert(skillVersionFiles).values(
      existingFileRows.map((f) => ({
        id: newId(),
        teamId: params.teamId,
        skillVersionId: params.targetVersionId,
        path: f.path,
        sha256: f.sha256,
        sizeBytes: f.sizeBytes,
        mode: f.mode,
        isExecutable: f.isExecutable,
        isScript: f.isScript,
        mimeType: f.mimeType,
      })),
    );

    const bundleFiles: SkillBundleFile[] =
      params.sourceVersion.bundleFiles && params.sourceVersion.bundleFiles.length > 0
        ? snapshot.files
        : existingFileRows
            .map((f) => ({
              path: f.path,
              sha256: f.sha256,
              size: f.sizeBytes,
              mode: (f.mode === SKILL_BUNDLE_MODE_EXECUTABLE
                ? SKILL_BUNDLE_MODE_EXECUTABLE
                : SKILL_BUNDLE_MODE_REGULAR) as 420 | 493,
              isExecutable: f.isExecutable,
              isScript: f.isScript,
              ...(f.mimeType ? { mimeType: f.mimeType } : {}),
            }))
            .sort((a, b) => compareCodePoint(a.path, b.path));

    const bundleHash =
      params.sourceVersion.bundleFiles && params.sourceVersion.bundleFiles.length > 0
        ? snapshot.bundleHash
        : params.sourceVersion.bundleHash ?? computeBundleHash(bundleFiles);
    const totalSizeBytes =
      params.sourceVersion.bundleFiles && params.sourceVersion.bundleFiles.length > 0
        ? snapshot.totalSize
        : params.sourceVersion.totalSizeBytes ||
          bundleFiles.reduce((acc, f) => acc + f.size, 0);
    const scriptCount =
      params.sourceVersion.bundleFiles && params.sourceVersion.bundleFiles.length > 0
        ? snapshot.scriptCount
        : params.sourceVersion.scriptCount ??
          bundleFiles.filter((f) => isScriptBundleFile(f)).length;

    return {
      bundleHash,
      bundleFiles,
      fileCount: bundleFiles.length,
      totalSizeBytes,
      containsScripts: params.sourceVersion.containsScripts || scriptCount > 0,
      scriptCount,
      subSkills: snapshot.subSkills,
      requires: snapshot.requires,
    };
  }

  // Legacy single-file version rollback: materialize the EXACT canonical snapshot
  // computed by resolveVersionBundleSnapshot so skill_blobs, skill_version_files,
  // skill_versions, and skills stay 100% consistent.
  const rootBuf = Buffer.from(params.sourceVersion.content, 'utf8');
  const rootFile = snapshot.files[0]!;
  await ensureBundleBlobsPersisted(
    tx,
    params.teamId,
    params.actorUserId,
    new Map([[rootFile.sha256, { content: rootBuf, isText: true, mimeType: 'text/markdown' }]]),
  );
  await insertSkillVersionFiles(tx, params.teamId, params.targetVersionId, [rootFile]);

  return {
    bundleHash: snapshot.bundleHash,
    bundleFiles: snapshot.files,
    fileCount: snapshot.fileCount,
    totalSizeBytes: snapshot.totalSize,
    containsScripts: snapshot.containsScripts,
    scriptCount: snapshot.scriptCount,
    subSkills: snapshot.subSkills,
    requires: snapshot.requires,
  };
}

// ============================================================
// Authoritative Multi-File Bundle Preparation, Scanning & Inspection
// ============================================================

export interface PreparedSkillBundle {
  rootContent: string;
  rootContentHash: string;
  files: SkillBundleFile[];
  bundleHash: string;
  fileCount: number;
  totalSizeBytes: number;
  containsScripts: boolean;
  scriptCount: number;
  scriptFiles: Array<{ path: string; sha256: string; mode: 420 | 493 }>;
  subSkills: SkillSubSkillInfo[];
  requires: SkillDependencySpec[];
  secretFindings: SecretFinding[];
  highRiskReasons: string[];
  blobsToPersist: Map<string, { content: Buffer; isText: boolean; mimeType?: string | null }>;
  textContents: Map<string, string>;
  binaryContentsBase64: Map<string, string>;
  validation: SkillBundleValidationResult;
}

function mergeRequires(
  fromFrontmatter: ReadonlyArray<SkillDependencySpec>,
  explicit: ReadonlyArray<SkillDependencySpec> | undefined,
): SkillDependencySpec[] {
  const bySlug = new Map<string, SkillDependencySpec>();
  for (const dep of fromFrontmatter) {
    bySlug.set(dep.slug, dep);
  }
  if (explicit) {
    for (const dep of explicit) {
      const prev = bySlug.get(dep.slug);
      if (prev && (prev.constraint ?? '') !== (dep.constraint ?? '')) {
        throw new SkillBundleError(
          422,
          'bundle_validation_failed',
          `Conflicting version constraint for required skill "${dep.slug}" between SKILL.md frontmatter ("${prev.raw}") and request requires ("${dep.raw}")`,
        );
      }
      if (!prev) {
        bySlug.set(dep.slug, dep);
      }
    }
  }
  const merged = Array.from(bySlug.values());
  if (merged.length > SKILL_BUNDLE_MAX_REQUIRES) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      `Skill declares ${merged.length} dependencies, exceeding limit of ${SKILL_BUNDLE_MAX_REQUIRES}`,
    );
  }
  return merged;
}

interface RawResolvedEntry {
  rawPath: string;
  normalizedPath: string | null;
  bytes: Buffer;
  rawSha256: string;
  mode: 420 | 493;
  isExecutable: boolean;
  modeMismatch: boolean;
  mimeTypeInput?: string;
}

export async function prepareSkillBundle(
  db: DbExecutor,
  params: {
    teamId: string;
    rootContent?: string;
    bundleFilesInput?: ReadonlyArray<SkillBundleFileInput>;
    declaredBundleHash?: string;
    explicitRequires?: ReadonlyArray<SkillDependencySpec>;
    allowedEmailDomains: string[];
    /** If true, returns validation issues in `result.validation` instead of throwing on manifest validation errors. */
    previewMode?: boolean;
  },
): Promise<PreparedSkillBundle> {
  const previewMode = Boolean(params.previewMode);

  // Build effective inputs (single-file legacy path if no bundleFilesInput supplied)
  const rawInputs: SkillBundleFileInput[] =
    params.bundleFilesInput && params.bundleFilesInput.length > 0
      ? [...params.bundleFilesInput]
      : [
          {
            path: SKILL_BUNDLE_ENTRY_PATH,
            contentText: params.rootContent ?? '',
            mode: SKILL_BUNDLE_MODE_REGULAR,
            isExecutable: false,
            mimeType: 'text/markdown',
          },
        ];

  if (rawInputs.length > SKILL_BUNDLE_MAX_FILES && !previewMode) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      `Bundle contains ${rawInputs.length} files, exceeding the limit of ${SKILL_BUNDLE_MAX_FILES}`,
      {
        issues: [
          {
            code: 'too_many_files',
            message: `Bundle contains ${rawInputs.length} files, exceeding the limit of ${SKILL_BUNDLE_MAX_FILES}`,
          },
        ],
      },
    );
  }

  // Fetch any blob references from tenant-scoped skill_blobs
  const referencedHashes = Array.from(
    new Set(
      rawInputs
        .filter((f) => f.contentText === undefined && f.contentBase64 === undefined && f.sha256)
        .map((f) => f.sha256!.toLowerCase()),
    ),
  );

  const blobBytesByHash = new Map<string, Buffer>();
  if (referencedHashes.length > 0) {
    const rows = await db
      .select({ sha256: skillBlobs.sha256, content: skillBlobs.content })
      .from(skillBlobs)
      .where(
        and(
          eq(skillBlobs.teamId, params.teamId),
          inArray(skillBlobs.sha256, referencedHashes),
        ),
      );
    for (const r of rows) {
      blobBytesByHash.set(r.sha256.toLowerCase(), r.content);
    }

    const missingHashes = referencedHashes.filter((h) => !blobBytesByHash.has(h));
    if (missingHashes.length > 0) {
      throw new SkillBundleError(
        422,
        'bundle_blob_missing',
        `Missing ${missingHashes.length} referenced blob(s) in team storage; upload missing blobs first`,
        { missingHashes },
      );
    }
  }

  const resolvedRaw: RawResolvedEntry[] = [];
  const issues: SkillBundleValidationIssue[] = [];

  for (const item of rawInputs) {
    let bytes: Buffer;
    if (item.contentText !== undefined) {
      bytes = Buffer.from(item.contentText, 'utf8');
    } else if (item.contentBase64 !== undefined) {
      bytes = Buffer.from(item.contentBase64, 'base64');
    } else if (item.sha256 !== undefined) {
      bytes = blobBytesByHash.get(item.sha256.toLowerCase())!;
    } else {
      throw new SkillBundleError(
        422,
        'bundle_validation_failed',
        `File "${item.path}" must provide sha256, contentText, or contentBase64`,
      );
    }

    const actualSha = sha256(bytes);
    if (item.sha256 && item.sha256.toLowerCase() !== actualSha) {
      throw new SkillBundleError(
        422,
        'bundle_hash_mismatch',
        `Inline content SHA-256 for "${item.path}" does not match declared sha256`,
        { path: item.path, expectedSha256: item.sha256.toLowerCase(), actualSha256: actualSha },
      );
    }

    const modeMismatch =
      item.mode !== undefined &&
      item.isExecutable !== undefined &&
      (item.mode === SKILL_BUNDLE_MODE_EXECUTABLE) !== item.isExecutable;
    const mode: 420 | 493 =
      item.mode ??
      (item.isExecutable ? SKILL_BUNDLE_MODE_EXECUTABLE : SKILL_BUNDLE_MODE_REGULAR);
    const isExecutable =
      item.isExecutable ?? mode === SKILL_BUNDLE_MODE_EXECUTABLE;

    const pathCheck = normalizeBundleFilePath(item.path);
    resolvedRaw.push({
      rawPath: item.path,
      normalizedPath: pathCheck.ok ? pathCheck.path : null,
      bytes,
      rawSha256: actualSha,
      mode,
      isExecutable,
      modeMismatch,
      mimeTypeInput: item.mimeType,
    });
  }

  // Verify client-declared bundleHash against raw pre-sanitization files
  if (params.declaredBundleHash) {
    const rawHashInputs = resolvedRaw.map((entry) => ({
      path: entry.normalizedPath ?? entry.rawPath,
      sha256: entry.rawSha256,
      size: entry.bytes.byteLength,
      mode: entry.mode,
    }));
    const computedRawHash = computeBundleHash(rawHashInputs);
    if (computedRawHash !== params.declaredBundleHash.toLowerCase()) {
      throw new SkillBundleError(
        422,
        'bundle_hash_mismatch',
        `Declared bundleHash (${params.declaredBundleHash}) does not match computed hash (${computedRawHash})`,
        {
          expectedBundleHash: params.declaredBundleHash.toLowerCase(),
          computedBundleHash: computedRawHash,
        },
      );
    }
  }

  // Authoritative server-side file content validation (magic headers, UTF-8, actual #! shebang bytes)
  const shebangPaths = new Set<string>();
  const initialManifestFiles: SkillBundleFile[] = [];
  const serverContentIssues: SkillBundleValidationIssue[] = [];

  for (const entry of resolvedRaw) {
    const targetPath = entry.normalizedPath ?? entry.rawPath;
    const execMagic = detectExecutableBinaryMagic(entry.bytes);
    if (execMagic) {
      serverContentIssues.push({
        code: 'binary_executable_forbidden',
        path: targetPath,
        message: `File "${targetPath}" contains forbidden executable binary header (${execMagic})`,
      });
    }

    const isUtf8 = isValidUtf8Text(entry.bytes);
    const actualHasShebang = isUtf8 && hasShebangBytes(entry.bytes);
    if (entry.normalizedPath && actualHasShebang) {
      shebangPaths.add(entry.normalizedPath);
    }

    let isScriptFlag = false;
    let resolvedMimeType = entry.mimeTypeInput;

    if (entry.normalizedPath) {
      // Root SKILL.md must NEVER be executable or begin with a #! shebang, otherwise
      // docs-only mode would strip the mandatory bundle entry file.
      if (
        entry.normalizedPath === SKILL_BUNDLE_ENTRY_PATH &&
        (entry.mode === SKILL_BUNDLE_MODE_EXECUTABLE ||
          entry.isExecutable ||
          actualHasShebang)
      ) {
        serverContentIssues.push({
          code: 'binary_executable_forbidden',
          path: SKILL_BUNDLE_ENTRY_PATH,
          message:
            'Root "SKILL.md" must be a non-executable Markdown document (mode 0644, without #! shebang)',
        });
      }

      // Strictly verify actual #! shebang bytes server-side (never rely on mode === 0o755 alone!)
      const extCls = isExtensionAllowedForSkillBundle(entry.normalizedPath, {
        hasShebang: actualHasShebang,
      });
      if (!extCls.allowed) {
        serverContentIssues.push({
          code: 'extension_not_allowed',
          path: entry.normalizedPath,
          message:
            !getLowerExt(entry.normalizedPath) && isUnderScriptDirectory(entry.normalizedPath)
              ? `Extensionless file "${entry.normalizedPath}" under scripts/ or bin/ must be valid UTF-8 starting with a #! shebang`
              : extCls.reason ?? `Extension not allowed for "${entry.normalizedPath}"`,
        });
      } else {
        if ((extCls.kind === 'text' || extCls.kind === 'script') && !isUtf8) {
          serverContentIssues.push({
            code: 'binary_executable_forbidden',
            path: entry.normalizedPath,
            message: `Text/script file "${entry.normalizedPath}" must be valid UTF-8 without NUL bytes`,
          });
        }
        if (!resolvedMimeType && extCls.mimeType) {
          resolvedMimeType = extCls.mimeType;
        }
      }

      const contentPrefix = isUtf8
        ? entry.bytes.subarray(0, Math.min(entry.bytes.length, 64)).toString('utf8')
        : undefined;
      isScriptFlag = isScriptBundleFile(
        {
          path: entry.normalizedPath,
          mode: entry.mode,
          isExecutable: entry.isExecutable,
        },
        contentPrefix,
      );
    }

    initialManifestFiles.push({
      path: targetPath,
      sha256: entry.rawSha256,
      size: entry.bytes.byteLength,
      mode: entry.mode,
      isExecutable: entry.isExecutable,
      isScript: isScriptFlag,
      ...(resolvedMimeType ? { mimeType: resolvedMimeType } : {}),
    });
  }

  const manifestValidation = validateSkillBundleManifest(initialManifestFiles, {
    requireRootSkillMd: true,
    shebangPaths,
  });

  // Merge deduplicated validation issues (keeping server byte-level checks authoritative)
  const issueKeys = new Set<string>();
  const pushIssue = (issue: SkillBundleValidationIssue) => {
    const key = `${issue.code}:${issue.path ?? ''}`;
    if (issueKeys.has(key)) return;
    issueKeys.add(key);
    issues.push(issue);
  };
  for (const iss of serverContentIssues) pushIssue(iss);
  for (const iss of manifestValidation.issues) pushIssue(iss);

  if (issues.length > 0 && !previewMode) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      issues[0]!.message,
      { issues },
    );
  }

  // Sort entries canonically by path and run L0/L1 sanitization + L2 high-risk detection
  const paired = resolvedRaw
    .map((raw, idx) => ({ raw, file: initialManifestFiles[idx]! }))
    .sort((a, b) => compareCodePoint(a.file.path, b.file.path));

  const finalFiles: SkillBundleFile[] = [];
  const blobsToPersist = new Map<
    string,
    { content: Buffer; isText: boolean; mimeType?: string | null }
  >();
  const textContents = new Map<string, string>();
  const binaryContentsBase64 = new Map<string, string>();
  const secretFindings: SecretFinding[] = [];
  const highRiskReasons: string[] = [];
  const subSkillInputs: Array<{ path: string; content?: string }> = [];

  let rootContent = params.rootContent ?? '';
  let rootContentHash = sha256(rootContent);
  let totalSizeBytes = 0;
  let scriptCount = 0;

  for (const { raw, file } of paired) {
    let finalBytes = raw.bytes;
    let finalSha = file.sha256;
    let finalSize = file.size;

    const extCls = raw.normalizedPath
      ? isExtensionAllowedForSkillBundle(raw.normalizedPath, {
          hasShebang: shebangPaths.has(raw.normalizedPath),
        })
      : { allowed: false, kind: 'denied' as const };
    const isBinaryAsset = extCls.kind === 'binary';
    const isUtf8 = !isBinaryAsset && isValidUtf8Text(finalBytes);

    if (isBinaryAsset) {
      binaryContentsBase64.set(file.path, finalBytes.toString('base64'));
    } else if (isUtf8) {
      let text = finalBytes.toString('utf8');
      const scanMode = resolveBundleFileScanMode(file);

      if (scanMode === 'markdown') {
        // L0 secret/injection block + L1 PII generalization for non-script Markdown docs
        const sanitized = sanitizeKnowledgeText(text, {
          allowedEmailDomains: params.allowedEmailDomains,
          mode: 'markdown',
        });
        if (sanitized.blocked) {
          for (const finding of sanitized.secretFindings) {
            secretFindings.push({ ...finding, filePath: file.path });
          }
        } else if (sanitized.text !== text) {
          text = sanitized.text;
          finalBytes = Buffer.from(text, 'utf8');
          finalSha = sha256(finalBytes);
          finalSize = finalBytes.byteLength;
        }
      } else {
        // L0 secret/injection/Trojan Source scan ONLY for scripts, code & structured configs
        // with defensive-discussion exemptions disabled (no L1 rewriting!).
        const findings = scanKnowledgeSecrets(text, { mode: scanMode });
        for (const finding of findings) {
          secretFindings.push({ ...finding, filePath: file.path });
        }
      }

      textContents.set(file.path, text);

      if (file.path === SKILL_BUNDLE_ENTRY_PATH) {
        rootContent = text;
        rootContentHash = finalSha;
      }
      if (isEmbeddedSubSkillPath(file.path)) {
        subSkillInputs.push({ path: file.path, content: text });
      }

      // L2 high-risk command detection on root SKILL.md, embedded sub-skills, and all scripts
      const shouldCheckHighRisk =
        file.path === SKILL_BUNDLE_ENTRY_PATH ||
        isEmbeddedSubSkillPath(file.path) ||
        Boolean(file.isScript);
      if (shouldCheckHighRisk) {
        const risks = detectHighRiskSkillContent(text, { mode: scanMode });
        for (const risk of risks) {
          const code =
            file.path === SKILL_BUNDLE_ENTRY_PATH ? risk : `${risk}:${file.path}`;
          if (!highRiskReasons.includes(code)) {
            highRiskReasons.push(code);
          }
        }
      }
    }

    const updatedFile: SkillBundleFile = {
      path: file.path,
      sha256: finalSha,
      size: finalSize,
      mode: file.mode,
      isExecutable: file.isExecutable,
      isScript: Boolean(file.isScript),
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
    };

    finalFiles.push(updatedFile);
    totalSizeBytes += finalSize;
    if (updatedFile.isScript) {
      scriptCount += 1;
    }

    blobsToPersist.set(finalSha, {
      content: finalBytes,
      isText: isUtf8,
      mimeType: updatedFile.mimeType ?? (isUtf8 ? 'text/plain' : 'application/octet-stream'),
    });
  }

  const subSkills = extractEmbeddedSubSkills(subSkillInputs);
  const parsedFrontmatterRequires = parseSkillRequiresFromFrontmatter(rootContent);
  if (parsedFrontmatterRequires.invalid.length > 0 && !previewMode) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      `Invalid requires declaration(s) in SKILL.md frontmatter: ${parsedFrontmatterRequires.invalid.join(', ')}`,
      { invalidRequires: parsedFrontmatterRequires.invalid },
    );
  }
  const requires = mergeRequires(
    parsedFrontmatterRequires.requires,
    params.explicitRequires,
  );

  const bundleHash = computeBundleHash(finalFiles);
  const scriptFiles = finalFiles
    .filter((f) => Boolean(f.isScript))
    .map((f) => ({ path: f.path, sha256: f.sha256, mode: f.mode }));

  const validation: SkillBundleValidationResult = {
    valid: issues.length === 0,
    issues,
    totalSize: totalSizeBytes,
    fileCount: finalFiles.length,
    containsScripts: scriptCount > 0,
    scriptCount,
  };

  return {
    rootContent,
    rootContentHash,
    files: finalFiles,
    bundleHash,
    fileCount: finalFiles.length,
    totalSizeBytes,
    containsScripts: scriptCount > 0,
    scriptCount,
    scriptFiles,
    subSkills,
    requires,
    secretFindings,
    highRiskReasons,
    blobsToPersist,
    textContents,
    binaryContentsBase64,
    validation,
  };
}

export async function inspectSkillBundleZip(
  db: DbExecutor,
  params: {
    teamId: string;
    zipBuffer: Buffer;
    allowedEmailDomains: string[];
  },
): Promise<SkillBundleInspectZipResponse> {
  const extracted = await extractSkillBundleZip(params.zipBuffer);
  const bundleFilesInput: SkillBundleFileInput[] = extracted.map((e) => ({
    path: e.path,
    contentBase64: e.content.toString('base64'),
    mode: e.mode,
    isExecutable: e.isExecutable,
  }));

  const prepared = await prepareSkillBundle(db, {
    teamId: params.teamId,
    bundleFilesInput,
    allowedEmailDomains: params.allowedEmailDomains,
    previewMode: true,
  });

  const fileContents: Record<string, string> = {};
  for (const [p, text] of prepared.textContents) {
    fileContents[p] = text;
  }
  const binaryContentsBase64: Record<string, string> = {};
  for (const [p, b64] of prepared.binaryContentsBase64) {
    binaryContentsBase64[p] = b64;
  }

  return {
    files: prepared.files,
    fileContents,
    ...(Object.keys(binaryContentsBase64).length > 0 ? { binaryContentsBase64 } : {}),
    bundleHash: prepared.bundleHash,
    fileCount: prepared.fileCount,
    totalSize: prepared.totalSizeBytes,
    containsScripts: prepared.containsScripts,
    scriptCount: prepared.scriptCount,
    subSkills: prepared.subSkills,
    requires: prepared.requires,
    validation: prepared.validation,
  };
}

// ============================================================
// Cross-Skill Dependency Validation, Scope Isolation & Cycle Detection
// ============================================================

export async function validateSkillRequires(
  tx: DbTransaction,
  params: {
    teamId: string;
    skillSlug: string;
    skillScope: 'team' | 'private';
    departmentId: string | null;
    actorUserId?: string | null;
    requires: ReadonlyArray<SkillDependencySpec>;
    mode: 'draft' | 'publish';
  },
): Promise<{ warnings: string[] }> {
  const warnings: string[] = [];
  if (params.requires.length === 0) {
    return { warnings };
  }

  if (params.requires.length > SKILL_BUNDLE_MAX_REQUIRES) {
    throw new SkillBundleError(
      422,
      'bundle_validation_failed',
      `Skill declares ${params.requires.length} dependencies, exceeding the limit of ${SKILL_BUNDLE_MAX_REQUIRES}`,
    );
  }

  for (const dep of params.requires) {
    if (!SKILL_SLUG_REGEX.test(dep.slug)) {
      throw new SkillBundleError(
        422,
        'bundle_validation_failed',
        `Invalid required skill slug "${dep.slug}"`,
      );
    }
    if (dep.slug === params.skillSlug) {
      throw new SkillBundleError(
        422,
        'skill_dependency_cycle',
        `Skill dependency cycle detected: ${params.skillSlug} -> ${params.skillSlug}`,
        { cycle: [params.skillSlug, params.skillSlug] },
      );
    }
  }

  // Load all active team skills + their latest version requires (for unpublished drafts) + availability
  const rows = await tx
    .select({
      id: skills.id,
      slug: skills.slug,
      scope: skills.scope,
      ownerUserId: skills.ownerUserId,
      departmentId: skills.departmentId,
      status: skills.status,
      publishedVersion: skills.publishedVersion,
      currentVersion: skills.currentVersion,
      requires: skills.requires,
      latestRequires: skillVersions.requires,
      available: sql<boolean>`${activePublishedSkill(tx)}`,
    })
    .from(skills)
    .leftJoin(
      skillVersions,
      and(
        eq(skillVersions.skillId, skills.id),
        eq(skillVersions.version, skills.currentVersion),
      ),
    )
    .where(and(eq(skills.teamId, params.teamId), eq(skills.status, 'active')));

  const allowedPrivateDeptIds = new Set<string>();
  if (params.skillScope === 'private' && params.actorUserId) {
    const deptRows = await tx
      .select({ departmentId: departmentMembers.departmentId })
      .from(departmentMembers)
      .where(
        and(
          eq(departmentMembers.teamId, params.teamId),
          eq(departmentMembers.userId, params.actorUserId),
        ),
      );
    for (const d of deptRows) {
      allowedPrivateDeptIds.add(d.departmentId);
    }
  }

  const bySlug = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    bySlug.set(r.slug, r);
  }

  const assertScopeCompatible = (
    parentSlug: string,
    parentScope: 'team' | 'private',
    parentDeptId: string | null,
    target: (typeof rows)[number],
  ) => {
    if (parentScope === 'team' && parentDeptId === null) {
      if (target.scope !== 'team' || target.departmentId !== null) {
        throw new SkillBundleError(
          422,
          'skill_dependency_scope_mismatch',
          `Company-wide skill "${parentSlug}" cannot depend on department or private skill "${target.slug}"`,
          { skillSlug: parentSlug, dependencySlug: target.slug },
        );
      }
      return;
    }
    if (parentScope === 'team' && parentDeptId !== null) {
      if (
        target.scope !== 'team' ||
        (target.departmentId !== null && target.departmentId !== parentDeptId)
      ) {
        throw new SkillBundleError(
          422,
          'skill_dependency_scope_mismatch',
          `Department skill "${parentSlug}" cannot depend on skill "${target.slug}" outside company/same department scope`,
          { skillSlug: parentSlug, dependencySlug: target.slug },
        );
      }
      return;
    }
    if (parentScope === 'private') {
      const isCompanyWide = target.scope === 'team' && target.departmentId === null;
      const isOwnDepartment =
        target.scope === 'team' &&
        target.departmentId !== null &&
        allowedPrivateDeptIds.has(target.departmentId);
      const isOwnPrivate =
        target.scope === 'private' &&
        Boolean(params.actorUserId) &&
        target.ownerUserId === params.actorUserId;
      if (!isCompanyWide && !isOwnDepartment && !isOwnPrivate) {
        throw new SkillBundleError(
          422,
          'skill_dependency_scope_mismatch',
          `Private skill "${parentSlug}" cannot depend on unauthorized skill "${target.slug}"`,
          { skillSlug: parentSlug, dependencySlug: target.slug },
        );
      }
    }
  };

  // Validate direct dependencies
  for (const dep of params.requires) {
    const target = bySlug.get(dep.slug);
    if (!target) {
      throw new SkillBundleError(
        422,
        'skill_dependency_unsatisfied',
        `Required skill "${dep.slug}" does not exist or is not active in this team`,
        { dependencySlug: dep.slug, constraint: dep.constraint ?? null },
      );
    }

    assertScopeCompatible(params.skillSlug, params.skillScope, params.departmentId, target);

    if (params.mode === 'publish') {
      if (
        target.status !== 'active' ||
        target.publishedVersion === null ||
        !target.available
      ) {
        throw new SkillBundleError(
          422,
          'skill_dependency_unsatisfied',
          `Required skill "${dep.slug}" is not published and available`,
          {
            dependencySlug: dep.slug,
            constraint: dep.constraint ?? null,
            publishedVersion: target.publishedVersion ?? null,
          },
        );
      }
      if (!matchesSkillVersionConstraint(target.publishedVersion, dep.constraint)) {
        throw new SkillBundleError(
          422,
          'skill_dependency_unsatisfied',
          `Required skill "${dep.slug}" published version v${target.publishedVersion} does not satisfy constraint "${dep.constraint}"`,
          {
            dependencySlug: dep.slug,
            constraint: dep.constraint ?? null,
            publishedVersion: target.publishedVersion,
          },
        );
      }
    } else {
      if (target.publishedVersion === null || !target.available) {
        warnings.push(`Required skill "${dep.slug}" is not published yet`);
      } else if (!matchesSkillVersionConstraint(target.publishedVersion, dep.constraint)) {
        warnings.push(
          `Required skill "${dep.slug}" (v${target.publishedVersion}) does not currently satisfy "${dep.constraint}"`,
        );
      }
    }
  }

  // Build team-wide adjacency graph (using published requires or latest draft requires) and replace self edges
  const graph = new Map<string, string[]>();
  const specsBySlug = new Map<string, ReadonlyArray<SkillDependencySpec>>();
  for (const r of rows) {
    const effectiveReqs =
      r.publishedVersion !== null
        ? (r.requires ?? [])
        : (r.latestRequires ?? r.requires ?? []);
    graph.set(
      r.slug,
      effectiveReqs.map((d) => d.slug),
    );
    specsBySlug.set(r.slug, effectiveReqs);
  }
  graph.set(
    params.skillSlug,
    params.requires.map((d) => d.slug),
  );
  specsBySlug.set(params.skillSlug, params.requires);

  const cycle = detectSkillDependencyCycle(graph, params.skillSlug);
  if (cycle) {
    throw new SkillBundleError(
      422,
      'skill_dependency_cycle',
      `Skill dependency cycle detected: ${cycle.join(' -> ')}`,
      { cycle },
    );
  }

  // Enforce max transitive dependency depth & transitive publishability
  const expanded = expandSkillDependencies([params.skillSlug], graph, {
    maxDepth: SKILL_BUNDLE_MAX_DEPENDENCY_DEPTH,
  });
  if (expanded.truncated) {
    throw new SkillBundleError(
      422,
      'skill_dependency_unsatisfied',
      `Skill dependency chain exceeds maximum allowed depth (${SKILL_BUNDLE_MAX_DEPENDENCY_DEPTH})`,
    );
  }

  if (params.mode === 'publish') {
    for (const nodeSlug of expanded.ordered) {
      const nodeSpecs = specsBySlug.get(nodeSlug) ?? [];
      for (const edge of nodeSpecs) {
        const depRow = bySlug.get(edge.slug);
        if (
          !depRow ||
          depRow.status !== 'active' ||
          depRow.publishedVersion === null ||
          !depRow.available ||
          !matchesSkillVersionConstraint(depRow.publishedVersion, edge.constraint)
        ) {
          throw new SkillBundleError(
            422,
            'skill_dependency_unsatisfied',
            `Transitive dependency "${edge.raw}" required by "${nodeSlug}" is not satisfied`,
            {
              requiredBy: nodeSlug,
              dependencySlug: edge.slug,
              constraint: edge.constraint ?? null,
              publishedVersion: depRow?.publishedVersion ?? null,
            },
          );
        }
        assertScopeCompatible(
          params.skillSlug,
          params.skillScope,
          params.departmentId,
          depRow,
        );
      }
    }
  }

  return { warnings };
}

// ============================================================
// Multi-File Version Diff & Version File Reads
// ============================================================

export function resolveVersionBundleSnapshot(
  ver: Pick<
    typeof skillVersions.$inferSelect,
    | 'content'
    | 'contentHash'
    | 'bundleHash'
    | 'bundleFiles'
    | 'fileCount'
    | 'totalSizeBytes'
    | 'containsScripts'
    | 'scriptCount'
    | 'subSkills'
    | 'requires'
  >,
): {
  files: SkillBundleFile[];
  bundleHash: string;
  fileCount: number;
  totalSize: number;
  containsScripts: boolean;
  scriptCount: number;
  subSkills: SkillSubSkillInfo[];
  requires: SkillDependencySpec[];
} {
  if (ver.bundleFiles && ver.bundleFiles.length > 0) {
    const files = ver.bundleFiles;
    const bundleHash = ver.bundleHash ?? computeBundleHash(files);
    const totalSize =
      ver.totalSizeBytes > 0
        ? ver.totalSizeBytes
        : files.reduce((sum, f) => sum + f.size, 0);
    const scriptCount =
      ver.scriptCount ?? files.filter((f) => isScriptBundleFile(f)).length;
    return {
      files,
      bundleHash,
      fileCount: files.length,
      totalSize,
      containsScripts: Boolean(ver.containsScripts || scriptCount > 0),
      scriptCount,
      subSkills: ver.subSkills ?? [],
      requires: ver.requires ?? [],
    };
  }

  // Legacy single-file row (pre-bundle): derive canonical UTF-8 SKILL.md metadata
  // and frontmatter requires once here so manifest, rollback, and validation stay 100% consistent.
  const rootBuf = Buffer.from(ver.content, 'utf8');
  const rootSha = sha256(rootBuf);
  const rootFile: SkillBundleFile = {
    path: SKILL_BUNDLE_ENTRY_PATH,
    sha256: rootSha,
    size: rootBuf.byteLength,
    mode: SKILL_BUNDLE_MODE_REGULAR,
    isExecutable: false,
    isScript: false,
    mimeType: 'text/markdown',
  };
  const parsedReq = parseSkillRequiresFromFrontmatter(ver.content);
  const requires =
    ver.requires && ver.requires.length > 0 ? ver.requires : parsedReq.requires;

  return {
    files: [rootFile],
    bundleHash: computeBundleHash([rootFile]),
    fileCount: 1,
    totalSize: rootBuf.byteLength,
    containsScripts: false,
    scriptCount: 0,
    subSkills: ver.subSkills ?? [],
    requires,
  };
}

export async function readVersionFileBytes(
  db: DbExecutor,
  params: {
    teamId: string;
    version: typeof skillVersions.$inferSelect;
    filePath: string;
  },
): Promise<{
  file: SkillBundleFile;
  bytes: Buffer;
  isBinary: boolean;
} | null> {
  const pathCheck = normalizeBundleFilePath(params.filePath);
  if (!pathCheck.ok) {
    return null;
  }
  const normalizedPath = pathCheck.path;
  const snapshot = resolveVersionBundleSnapshot(params.version);
  const file = snapshot.files.find((f) => f.path === normalizedPath);
  if (!file) {
    return null;
  }

  const ext = getLowerExt(file.path);
  const isBinary = Boolean(ext && SKILL_BUNDLE_ALLOWED_BINARY_EXTENSIONS.has(ext));

  // Try tenant skill_blobs first
  const [blob] = await db
    .select({ content: skillBlobs.content })
    .from(skillBlobs)
    .where(
      and(eq(skillBlobs.teamId, params.teamId), eq(skillBlobs.sha256, file.sha256)),
    )
    .limit(1);

  if (blob) {
    return { file, bytes: blob.content, isBinary };
  }

  // Backward compatibility: legacy single-file versions without a skill_blobs row
  if (file.path === SKILL_BUNDLE_ENTRY_PATH) {
    return {
      file,
      bytes: Buffer.from(params.version.content, 'utf8'),
      isBinary: false,
    };
  }

  return null;
}

export async function buildSkillBundleDiffResponse(
  db: DbExecutor,
  params: {
    teamId: string;
    skill: typeof skills.$inferSelect;
    fromVersion: typeof skillVersions.$inferSelect | null;
    toVersion: typeof skillVersions.$inferSelect;
    maxDiffLinesPerFile?: number;
  },
): Promise<SkillBundleDiffResponse> {
  const maxLines = params.maxDiffLinesPerFile ?? 400;
  const fromSnap = params.fromVersion
    ? resolveVersionBundleSnapshot(params.fromVersion)
    : null;
  const toSnap = resolveVersionBundleSnapshot(params.toVersion);

  const summary = diffSkillBundleFiles(fromSnap?.files ?? [], toSnap.files);

  // Batch-load all non-binary blobs needed for added/removed/modified files
  const neededHashes = new Set<string>();
  for (const item of summary.files) {
    if (item.status === 'unchanged' || item.isBinary) continue;
    if (item.oldSha256) neededHashes.add(item.oldSha256);
    if (item.newSha256) neededHashes.add(item.newSha256);
  }

  const blobTextByHash = new Map<string, string>();
  if (neededHashes.size > 0) {
    const rows = await db
      .select({ sha256: skillBlobs.sha256, content: skillBlobs.content })
      .from(skillBlobs)
      .where(
        and(
          eq(skillBlobs.teamId, params.teamId),
          inArray(skillBlobs.sha256, Array.from(neededHashes)),
        ),
      );
    for (const r of rows) {
      if (isValidUtf8Text(r.content)) {
        blobTextByHash.set(r.sha256.toLowerCase(), r.content.toString('utf8'));
      }
    }
  }

  const resolveText = (
    filePath: string,
    sha: string | null | undefined,
    ver: typeof skillVersions.$inferSelect | null,
  ): string | null => {
    if (!sha) return null;
    const fromBlob = blobTextByHash.get(sha.toLowerCase());
    if (fromBlob !== undefined) return fromBlob;
    if (filePath === SKILL_BUNDLE_ENTRY_PATH && ver) {
      return ver.content;
    }
    return null;
  };

  const enrichedFiles = summary.files.map((item) => {
    if (item.isBinary || item.status === 'unchanged') {
      return item;
    }
    const oldText = resolveText(item.path, item.oldSha256, params.fromVersion);
    const newText = resolveText(item.path, item.newSha256, params.toVersion);
    const { unifiedDiff, truncated } = buildUnifiedFileDiff(oldText, newText, maxLines);
    return {
      ...item,
      unifiedDiff,
      ...(truncated ? { truncated: true } : {}),
    };
  });

  return {
    skillId: params.skill.id,
    slug: params.skill.slug,
    fromVersion: params.fromVersion?.version ?? 0,
    toVersion: params.toVersion.version,
    fromBundleHash: fromSnap?.bundleHash ?? null,
    toBundleHash: toSnap.bundleHash,
    addedCount: summary.addedCount,
    removedCount: summary.removedCount,
    modifiedCount: summary.modifiedCount,
    unchangedCount: summary.unchangedCount,
    modeChangedCount: summary.modeChangedCount,
    scriptsChanged: summary.scriptsChanged,
    files: enrichedFiles,
  };
}
