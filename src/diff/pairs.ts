import type { DiffLine } from "../api";
import { changedWords, Range } from "./words";

/** One row of the side-by-side view: indexes into the hunk's lines, null where a side has nothing. */
export interface Row {
  left: number | null;
  right: number | null;
}

/**
 * Lay out the lines of a hunk in two columns. Each run of removed lines faces
 * the run of added lines that follows it, in order. The kinds that only exist
 * in conflict views go on both sides, like context.
 */
export function pairHunk(lines: DiffLine[]): Row[] {
  const rows: Row[] = [];
  let left: number[] = [];
  let right: number[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      rows.push({ left: left[i] ?? null, right: right[i] ?? null });
    }
    left = [];
    right = [];
  };

  // The "no newline at end" note says something about the line before it.
  let side: "left" | "right" | "both" = "both";
  lines.forEach(({ kind }, i) => {
    if (kind === "-") {
      if (right.length) flush();
      side = "left";
    } else if (kind === "+") side = "right";
    else if (kind !== "\\") side = "both";

    if (side === "left") left.push(i);
    else if (side === "right") right.push(i);
    else {
      flush();
      rows.push({ left: i, right: i });
    }
  });
  flush();
  return rows;
}

/**
 * The changed words of each line that faces another version of itself. Lines
 * without a pair, or too different from it, are not in the map.
 */
export function wordRanges(lines: DiffLine[]): Map<number, Range[]> {
  const ranges = new Map<number, Range[]>();
  for (const { left, right } of pairHunk(lines)) {
    if (left === null || right === null || lines[left].kind !== "-" || lines[right].kind !== "+") continue;
    const words = changedWords(lines[left].text, lines[right].text);
    if (!words) continue;
    ranges.set(left, words.old);
    ranges.set(right, words.new);
  }
  return ranges;
}
