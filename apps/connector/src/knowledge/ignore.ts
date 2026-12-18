import path from 'node:path';

export interface TboatIgnoreRule {
  baseDir: string;
  raw: string;
  negated: boolean;
  dirOnly: boolean;
  hasSlash: boolean;
  regex: RegExp;
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function globPatternToRegex(pattern: string): RegExp {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i += 1;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return new RegExp(`^${out}$`);
}

export function parseTboatIgnore(
  content: string,
  baseDir: string,
): TboatIgnoreRule[] {
  const rules: TboatIgnoreRule[] = [];
  const resolvedBase = path.resolve(baseDir);

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    let pattern = trimmed;
    let negated = false;
    if (pattern.startsWith('!')) {
      negated = true;
      pattern = pattern.slice(1).trim();
    }
    if (!pattern) continue;

    const dirOnly = pattern.endsWith('/');
    if (dirOnly) {
      pattern = pattern.replace(/\/+$/, '');
    }
    const anchored = pattern.startsWith('/');
    if (anchored) {
      pattern = pattern.replace(/^\/+/, '');
    }
    if (!pattern) continue;

    const hasSlash = anchored || pattern.includes('/');
    const matchTarget = dirOnly ? `${pattern}(?:/.*)?` : pattern;
    const regex = dirOnly
      ? new RegExp(
          `^${globPatternToRegex(pattern).source.slice(1, -1)}(?:/.*)?$`,
        )
      : globPatternToRegex(matchTarget);

    rules.push({
      baseDir: resolvedBase,
      raw: trimmed,
      negated,
      dirOnly,
      hasSlash,
      regex,
    });
  }

  return rules;
}

export function matchesTboatIgnore(
  targetPath: string,
  rules: TboatIgnoreRule[],
): boolean {
  if (rules.length === 0) return false;
  const resolvedTarget = path.resolve(targetPath);
  let ignored = false;

  for (const rule of rules) {
    const rel = path.relative(rule.baseDir, resolvedTarget);
    // Home-level `.tboatignore` applies to paths under homeDir; workspace `.tboatignore` applies under workspaceDir.
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      continue;
    }
    const posixRel = toPosixPath(rel);
    const segments = posixRel.split('/');

    let matched = false;
    if (rule.hasSlash) {
      matched = rule.regex.test(posixRel);
    } else {
      // Match basename, full relative path, or any path segment (so `secrets/` or `*.env` matches nested paths)
      matched =
        rule.regex.test(posixRel) ||
        segments.some((seg) => rule.regex.test(seg));
      if (!matched && rule.dirOnly) {
        // Also check partial prefixes from each segment
        for (let idx = 0; idx < segments.length; idx += 1) {
          if (rule.regex.test(segments.slice(idx).join('/'))) {
            matched = true;
            break;
          }
        }
      }
    }

    if (matched) {
      ignored = !rule.negated;
    }
  }

  return ignored;
}
