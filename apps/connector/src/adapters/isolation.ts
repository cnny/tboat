import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readlink,
  realpath,
  rm,
  symlink,
} from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_AGY_APP_DATA_DIR = 'tboat-agy';

export interface PrepareIsolatedCodexHomeOptions {
  /** The desktop's selected account, including the local CLI when using the system default. */
  sourceAuthFilePath?: string | null;
  /** An embedded connector may keep the desktop's existing link within this account directory. */
  codexAccountsDir?: string;
  /** Replace the previous account's auth.json, or remove it when signing out. */
  forceSync?: boolean;
}

export interface IsolatedCodexHomeResult {
  codexHomeDir: string;
  skillsDir: string;
  authBridged: 'symlink' | 'copied' | 'kept' | 'none';
}

export interface IsolatedAgyGeminiDirResult {
  agyGeminiDir: string;
  skillsDir: string;
  appDataDir: string;
  appDataDirName: string;
}

async function managedAuthStat(file: string) {
  // A managed account must have its own regular file, never a link back to Codex.
  if (path.basename(path.dirname(file)) === '.codex') return null;
  const info = await lstat(file).catch(() => null);
  if (!info?.isFile()) return null;
  const resolved = await realpath(file);
  return path.basename(path.dirname(resolved)) === '.codex' ? null : info;
}

/**
 * If Codex atomically replaced the isolated auth.json symlink with a regular file
 * (e.g. during an OAuth token refresh), write the fresher file back to the previous
 * account's source auth.json before switching accounts so refreshed tokens aren't lost.
 */
export async function syncBackRefreshedCodexAuth(
  codexHomeDir: string,
  sourceAuthFilePath: string,
): Promise<boolean> {
  const resolvedCodexHome = path.resolve(codexHomeDir);
  const isolatedAuthPath = path.join(resolvedCodexHome, 'auth.json');
  const resolvedSource = path.resolve(sourceAuthFilePath);
  if (isolatedAuthPath === resolvedSource) return false;

  try {
    const isolatedLst = await lstat(isolatedAuthPath);
    if (!isolatedLst.isFile() || isolatedLst.isSymbolicLink()) return false;

    const sourceStat = await managedAuthStat(resolvedSource);
    if (!sourceStat || isolatedLst.mtimeMs <= sourceStat.mtimeMs) {
      return false;
    }

    await copyFile(isolatedAuthPath, resolvedSource);
    await chmod(resolvedSource, 0o600).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

/**
 * Only desktop-selected credentials enter the isolated space. A standalone
 * connector never inherits the host login or keeps a legacy link to it.
 */
export async function prepareIsolatedCodexHome(
  codexHomeDir: string,
  nativeHomeDir: string = os.homedir(),
  options: PrepareIsolatedCodexHomeOptions = {},
): Promise<IsolatedCodexHomeResult> {
  const resolvedCodexHome = path.resolve(codexHomeDir);
  if (resolvedCodexHome === path.resolve(nativeHomeDir, '.codex')) {
    throw new Error('TBoat requires a separate Codex home.');
  }
  const nativeAuth = path.resolve(nativeHomeDir, '.codex', 'auth.json');
  const skillsDir = path.join(resolvedCodexHome, 'skills');
  await mkdir(skillsDir, { recursive: true });

  const isolatedAuthPath = path.join(resolvedCodexHome, 'auth.json');
  const isolatedStat = await lstat(isolatedAuthPath).catch(() => null);
  const linkTarget = isolatedStat?.isSymbolicLink()
    ? path.resolve(resolvedCodexHome, await readlink(isolatedAuthPath))
    : null;
  let sourceAuthPath = options.sourceAuthFilePath?.trim()
    ? path.resolve(options.sourceAuthFilePath.trim())
    : null;

  // An embedded headless run shares a desktop space, where the account manager
  // already chose the active credential. Standalone connectors have no such link.
  if (!sourceAuthPath && !options.forceSync && linkTarget && options.codexAccountsDir) {
    const rel = path.relative(options.codexAccountsDir, linkTarget);
    if (linkTarget === nativeAuth || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      sourceAuthPath = linkTarget;
    }
  }

  const sourceStat = sourceAuthPath === nativeAuth
    ? await lstat(nativeAuth).then(stat => stat.isFile() ? stat : null).catch(() => null)
    : sourceAuthPath ? await managedAuthStat(sourceAuthPath) : null;
  if (!sourceAuthPath || !sourceStat) {
    if (linkTarget || (options.forceSync && isolatedStat)) {
      await rm(isolatedAuthPath, { force: true });
    } else if (isolatedStat?.isFile()) {
      return { codexHomeDir: resolvedCodexHome, skillsDir, authBridged: 'kept' };
    }
    return { codexHomeDir: resolvedCodexHome, skillsDir, authBridged: 'none' };
  }

  if (linkTarget === sourceAuthPath) {
    return { codexHomeDir: resolvedCodexHome, skillsDir, authBridged: 'symlink' };
  }
  if (isolatedAuthPath === sourceAuthPath) {
    return { codexHomeDir: resolvedCodexHome, skillsDir, authBridged: 'kept' };
  }

  if (isolatedStat) {
    // Codex can atomically replace a managed link with a refreshed credential.
    if (!options.forceSync && isolatedStat.isFile() && isolatedStat.mtimeMs >= sourceStat.mtimeMs) {
      return { codexHomeDir: resolvedCodexHome, skillsDir, authBridged: 'kept' };
    }
    await rm(isolatedAuthPath, { force: true });
  }

  try {
    await symlink(sourceAuthPath, isolatedAuthPath);
    return { codexHomeDir: resolvedCodexHome, skillsDir, authBridged: 'symlink' };
  } catch {
    try {
      await copyFile(sourceAuthPath, isolatedAuthPath, constants.COPYFILE_EXCL);
      await chmod(isolatedAuthPath, 0o600).catch(() => undefined);
      return { codexHomeDir: resolvedCodexHome, skillsDir, authBridged: 'copied' };
    } catch {
      return { codexHomeDir: resolvedCodexHome, skillsDir, authBridged: 'none' };
    }
  }
}

/**
 * Prepares an isolated Antigravity Gemini directory owned by TBoat so `agy acp`
 * conversations, brain artifacts, logs, and skills stay strictly inside TBoat's
 * workspace instead of ~/.gemini/antigravity-cli or ~/.gemini/config.
 */
export async function prepareIsolatedAgyGeminiDir(
  agyGeminiDir: string,
  appDataDirName: string = DEFAULT_AGY_APP_DATA_DIR,
): Promise<IsolatedAgyGeminiDirResult> {
  const resolvedGeminiDir = path.resolve(agyGeminiDir);
  const skillsDir = path.join(resolvedGeminiDir, 'config', 'skills');
  const appDataDir = path.join(resolvedGeminiDir, appDataDirName);
  await Promise.all([
    mkdir(skillsDir, { recursive: true }),
    mkdir(appDataDir, { recursive: true }),
  ]);
  return {
    agyGeminiDir: resolvedGeminiDir,
    skillsDir,
    appDataDir,
    appDataDirName,
  };
}
