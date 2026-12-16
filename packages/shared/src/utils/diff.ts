/**
 * Pure LCS-based unified diff generator for displaying accurate source-to-Workers diffs.
 */
export interface ComputedUnifiedDiff {
  unifiedDiff: string;
  additions: number;
  deletions: number;
}

export function createUnifiedDiff(params: {
  oldPath: string;
  newPath: string;
  oldContent: string;
  newContent: string;
  contextLines?: number;
}): ComputedUnifiedDiff {
  const { oldPath, newPath, oldContent, newContent, contextLines = 3 } = params;
  const oldLines = oldContent === "" ? [] : oldContent.replace(/\r\n/g, "\n").split("\n");
  const newLines = newContent === "" ? [] : newContent.replace(/\r\n/g, "\n").split("\n");

  // Fast path for identical files
  if (oldContent.replace(/\r\n/g, "\n") === newContent.replace(/\r\n/g, "\n")) {
    return {
      unifiedDiff: `--- a/${oldPath}\n+++ b/${newPath}\n@@ -1,${oldLines.length} +1,${newLines.length} @@\n (identical content)`,
      additions: 0,
      deletions: 0
    };
  }

  // Guard against quadratic LCS blowup on huge files (> 1200 lines)
  if (oldLines.length * newLines.length > 1_500_000) {
    const header = [`--- a/${oldPath}`, `+++ b/${newPath}`, `@@ -1,${oldLines.length} +1,${newLines.length} @@`];
    const body = [
      ...oldLines.map((l) => `-${l}`),
      ...newLines.map((l) => `+${l}`)
    ];
    return {
      unifiedDiff: [...header, ...body].join("\n"),
      additions: newLines.length,
      deletions: oldLines.length
    };
  }

  const m = oldLines.length;
  const n = newLines.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        const a = dp[i + 1]![j]!;
        const b = dp[i]![j + 1]!;
        dp[i]![j] = a >= b ? a : b;
      }
    }
  }

  type Op = { type: "equal" | "delete" | "insert"; line: string; oldLine: number; newLine: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  let additions = 0;
  let deletions = 0;

  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: "equal", line: oldLines[i]!, oldLine: i + 1, newLine: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ type: "delete", line: oldLines[i]!, oldLine: i + 1, newLine: j + 1 });
      deletions++;
      i++;
    } else {
      ops.push({ type: "insert", line: newLines[j]!, oldLine: i + 1, newLine: j + 1 });
      additions++;
      j++;
    }
  }
  while (i < m) {
    ops.push({ type: "delete", line: oldLines[i]!, oldLine: i + 1, newLine: j + 1 });
    deletions++;
    i++;
  }
  while (j < n) {
    ops.push({ type: "insert", line: newLines[j]!, oldLine: i + 1, newLine: j + 1 });
    additions++;
    j++;
  }

  // Group changed ops with context lines into unified hunks
  const changeIndices: number[] = [];
  ops.forEach((op, idx) => {
    if (op.type !== "equal") changeIndices.push(idx);
  });

  if (changeIndices.length === 0) {
    return { unifiedDiff: "", additions: 0, deletions: 0 };
  }

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const out: string[] = [`--- a/${oldPath}`, `+++ b/${newPath}`];
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    const oldStart = slice[0]?.oldLine ?? 1;
    const newStart = slice[0]?.newLine ?? 1;
    const oldCount = slice.filter((o) => o.type !== "insert").length;
    const newCount = slice.filter((o) => o.type !== "delete").length;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      if (op.type === "equal") out.push(` ${op.line}`);
      else if (op.type === "delete") out.push(`-${op.line}`);
      else out.push(`+${op.line}`);
    }
  }

  return {
    unifiedDiff: out.join("\n"),
    additions,
    deletions
  };
}
