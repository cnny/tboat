/**
 * Build a compact unified-style line diff between `expectedText` and `latestText`
 * so MCP `version_conflict` responses show exactly what changed without bloating context.
 */
export function buildCompactLineDiff(
  expectedText: string | null | undefined,
  latestText: string,
  maxLines = 40,
): string {
  const nextLines = latestText.split(/\r?\n/);
  if (expectedText == null) {
    const shown = nextLines.slice(0, maxLines).map((l) => `+ ${l}`);
    if (nextLines.length > maxLines) {
      shown.push(`... (+${nextLines.length - maxLines} more lines)`);
    }
    return shown.join('\n');
  }

  const prevLines = expectedText.split(/\r?\n/);
  if (expectedText === latestText) {
    return '(no content diff; metadata or version changed)';
  }

  // Trim shared prefix and suffix first so LCS stays tiny and fast.
  let prefix = 0;
  while (
    prefix < prevLines.length &&
    prefix < nextLines.length &&
    prevLines[prefix] === nextLines[prefix]
  ) {
    prefix += 1;
  }

  let prevEnd = prevLines.length - 1;
  let nextEnd = nextLines.length - 1;
  while (
    prevEnd >= prefix &&
    nextEnd >= prefix &&
    prevLines[prevEnd] === nextLines[nextEnd]
  ) {
    prevEnd -= 1;
    nextEnd -= 1;
  }

  const midPrev = prevLines.slice(prefix, prevEnd + 1);
  const midNext = nextLines.slice(prefix, nextEnd + 1);
  const diffLines: string[] = [];

  if (prefix > 0) {
    diffLines.push(`  ${prevLines[prefix - 1]}`);
  }

  // Use exact LCS when the changed middle region is bounded; otherwise emit hunk replacement.
  if (midPrev.length * midNext.length <= 40_000) {
    const m = midPrev.length;
    const n = midNext.length;
    const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i]![j] =
          midPrev[i] === midNext[j]
            ? dp[i + 1]![j + 1]! + 1
            : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m || j < n) {
      if (i < m && j < n && midPrev[i] === midNext[j]) {
        diffLines.push(`  ${midPrev[i]}`);
        i += 1;
        j += 1;
      } else if (j < n && (i === m || dp[i]![j + 1]! >= dp[i + 1]![j]!)) {
        diffLines.push(`+ ${midNext[j]}`);
        j += 1;
      } else {
        diffLines.push(`- ${midPrev[i]}`);
        i += 1;
      }
    }
  } else {
    for (const line of midPrev) diffLines.push(`- ${line}`);
    for (const line of midNext) diffLines.push(`+ ${line}`);
  }

  if (prevEnd + 1 < prevLines.length) {
    diffLines.push(`  ${prevLines[prevEnd + 1]}`);
  }

  if (diffLines.length <= maxLines) {
    return diffLines.join('\n');
  }
  return `${diffLines.slice(0, maxLines).join('\n')}\n... (${diffLines.length - maxLines} more diff lines)`;
}

export interface UnifiedFileDiffResult {
  unifiedDiff: string;
  truncated: boolean;
}

/**
 * Builds a bounded line-level unified diff for Skill Bundle multi-file review.
 * Supports added, removed, and modified files with configurable `maxLines` (default 400).
 */
export function buildUnifiedFileDiff(
  oldText: string | null | undefined,
  newText: string | null | undefined,
  maxLines = 400,
): UnifiedFileDiffResult {
  const limit = Math.max(1, maxLines);

  if (oldText == null && newText == null) {
    return { unifiedDiff: '', truncated: false };
  }

  if (oldText == null && newText != null) {
    const nextLines = newText.length === 0 ? [] : newText.split(/\r?\n/);
    const header = `@@ -0,0 +1,${nextLines.length} @@`;
    const body = nextLines.map((l) => `+${l}`);
    const all = [header, ...body];
    if (all.length <= limit) {
      return { unifiedDiff: all.join('\n'), truncated: false };
    }
    return {
      unifiedDiff: `${all.slice(0, limit).join('\n')}\n... (+${all.length - limit} more diff lines)`,
      truncated: true,
    };
  }

  if (oldText != null && newText == null) {
    const prevLines = oldText.length === 0 ? [] : oldText.split(/\r?\n/);
    const header = `@@ -1,${prevLines.length} +0,0 @@`;
    const body = prevLines.map((l) => `-${l}`);
    const all = [header, ...body];
    if (all.length <= limit) {
      return { unifiedDiff: all.join('\n'), truncated: false };
    }
    return {
      unifiedDiff: `${all.slice(0, limit).join('\n')}\n... (+${all.length - limit} more diff lines)`,
      truncated: true,
    };
  }

  const prev = oldText ?? '';
  const next = newText ?? '';
  if (prev === next) {
    return { unifiedDiff: '', truncated: false };
  }

  const prevLines = prev.split(/\r?\n/);
  const nextLines = next.split(/\r?\n/);

  let prefix = 0;
  while (
    prefix < prevLines.length &&
    prefix < nextLines.length &&
    prevLines[prefix] === nextLines[prefix]
  ) {
    prefix += 1;
  }

  let prevEnd = prevLines.length - 1;
  let nextEnd = nextLines.length - 1;
  while (
    prevEnd >= prefix &&
    nextEnd >= prefix &&
    prevLines[prevEnd] === nextLines[nextEnd]
  ) {
    prevEnd -= 1;
    nextEnd -= 1;
  }

  const contextLines = 3;
  const ctxStart = Math.max(0, prefix - contextLines);
  const ctxPrevEnd = Math.min(prevLines.length - 1, prevEnd + contextLines);
  const ctxNextEnd = Math.min(nextLines.length - 1, nextEnd + contextLines);

  const oldCount = Math.max(0, ctxPrevEnd - ctxStart + 1);
  const newCount = Math.max(0, ctxNextEnd - ctxStart + 1);
  const out: string[] = [`@@ -${ctxStart + 1},${oldCount} +${ctxStart + 1},${newCount} @@`];

  for (let i = ctxStart; i < prefix; i += 1) {
    out.push(` ${prevLines[i]}`);
  }

  const midPrev = prevLines.slice(prefix, prevEnd + 1);
  const midNext = nextLines.slice(prefix, nextEnd + 1);

  if (midPrev.length * midNext.length <= 200_000) {
    const m = midPrev.length;
    const n = midNext.length;
    const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i]![j] =
          midPrev[i] === midNext[j]
            ? dp[i + 1]![j + 1]! + 1
            : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m || j < n) {
      if (i < m && j < n && midPrev[i] === midNext[j]) {
        out.push(` ${midPrev[i]}`);
        i += 1;
        j += 1;
      } else if (j < n && (i === m || dp[i]![j + 1]! >= dp[i + 1]![j]!)) {
        out.push(`+${midNext[j]}`);
        j += 1;
      } else {
        out.push(`-${midPrev[i]}`);
        i += 1;
      }
    }
  } else {
    for (const line of midPrev) out.push(`-${line}`);
    for (const line of midNext) out.push(`+${line}`);
  }

  for (let i = prevEnd + 1; i <= ctxPrevEnd; i += 1) {
    out.push(` ${prevLines[i]}`);
  }

  if (out.length <= limit) {
    return { unifiedDiff: out.join('\n'), truncated: false };
  }
  return {
    unifiedDiff: `${out.slice(0, limit).join('\n')}\n... (+${out.length - limit} more diff lines)`,
    truncated: true,
  };
}
