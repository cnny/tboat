import os from 'node:os';
import path from 'node:path';

/**
 * Builds a deduplicated PATH string that always includes common macOS/Linux CLI
 * installation directories (Homebrew, /usr/local/bin, ~/.local/bin) ahead of
 * minimal GUI launch PATH values like `/usr/bin:/bin`.
 */
export function buildAugmentedPath(
  currentPath: string | undefined = process.env.PATH,
  homeDir: string = os.homedir(),
): string {
  const delimiter = path.delimiter;
  const preferredDirs = [
    '/usr/local/bin',
    '/opt/homebrew/bin',
    path.join(homeDir, '.local', 'bin'),
  ];
  const existingDirs = (currentPath ?? '')
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const fallbackDirs = ['/usr/bin', '/bin'];

  const seen = new Set<string>();
  const ordered: string[] = [];

  for (const dir of [...preferredDirs, ...existingDirs, ...fallbackDirs]) {
    if (!seen.has(dir)) {
      seen.add(dir);
      ordered.push(dir);
    }
  }

  return ordered.join(delimiter);
}

/**
 * Returns a child-process environment object with an augmented PATH so local
 * CLIs (`codex`, `agy`, `git`) resolve cleanly even when launched from a macOS
 * Electron GUI app where `process.env.PATH` is minimal.
 */
export function buildAugmentedEnv(
  overrides: Record<string, string | undefined> = {},
  baseEnv: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  merged.PATH = buildAugmentedPath(
    overrides.PATH ?? baseEnv.PATH,
    homeDir,
  );
  return merged;
}
