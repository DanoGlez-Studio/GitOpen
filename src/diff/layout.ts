import type { DiffHunk, DiffLine } from "../api";
import { pairHunk } from "./pairs";

/** A line on screen. `index` is its place in the hunk, or null if it comes from the file around it. */
export interface Cell {
  line: DiffLine;
  index: number | null;
}

export type ViewRow =
  /** The bar above a hunk, with the lines hidden before it. */
  | { type: "head"; hunk: number; hidden: number }
  | { type: "line"; hunk: number | null; cell: Cell }
  | { type: "pair"; hunk: number | null; left: Cell | null; right: Cell | null }
  /** What is hidden after the last hunk. */
  | { type: "tail"; hidden: number };

/** Unchanged lines between hunks, by their number in the new file. `delta` takes them to the old one. */
export interface Gap {
  from: number;
  to: number;
  delta: number;
}

/** How many lines of a gap are shown: after the hunk above it, and before the hunk below. */
export interface Shown {
  top: number;
  bottom: number;
}

const HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Before each hunk, and after the last one. Empty if the hunks have no line numbers, as in conflicts. */
export function gapsOf(hunks: DiffHunk[], totalLines: number): Gap[] {
  const gaps: Gap[] = [];
  let from = 1;
  let delta = 0;
  for (const h of hunks) {
    const m = h.header.match(HEADER);
    if (!m) return [];
    const [oldStart, oldCount, newStart, newCount] = [m[1], m[2] ?? "1", m[3], m[4] ?? "1"].map(Number);
    // With no lines on a side, git gives the number of the line before.
    const oldFirst = oldCount === 0 ? oldStart + 1 : oldStart;
    const newFirst = newCount === 0 ? newStart + 1 : newStart;
    gaps.push({ from, to: newFirst - 1, delta: oldFirst - newFirst });
    from = newFirst + newCount;
    delta = oldFirst + oldCount - from;
  }
  gaps.push({ from, to: totalLines, delta });
  return gaps;
}

export const sizeOf = (g: Gap | undefined) => (g ? Math.max(0, g.to - g.from + 1) : 0);

interface Options {
  split: boolean;
  /** The new file, to show unchanged lines around the hunks. Null if it can't be read as text. */
  file: string[] | null;
  shown: Record<number, Shown>;
}

export function layout(hunks: DiffHunk[], { split, file, shown }: Options): ViewRow[] {
  const rows: ViewRow[] = [];
  const gaps = file ? gapsOf(hunks, file.length) : [];

  const context = (gap: Gap, from: number, to: number) => {
    for (let n = from; n <= to; n++) {
      const cell: Cell = { line: { kind: " ", oldNo: n + gap.delta, newNo: n, text: file![n - 1] }, index: null };
      rows.push(split ? { type: "pair", hunk: null, left: cell, right: cell } : { type: "line", hunk: null, cell });
    }
  };
  /** Draw what is shown of a gap around its bar, and say how many lines stay hidden. */
  const around = (i: number, bar: (hidden: number) => void) => {
    const gap = gaps[i];
    const size = sizeOf(gap);
    const top = Math.min(shown[i]?.top ?? 0, size);
    const bottom = Math.min(shown[i]?.bottom ?? 0, size - top);
    if (top) context(gap, gap.from, gap.from + top - 1);
    bar(size - top - bottom);
    if (bottom) context(gap, gap.to - bottom + 1, gap.to);
  };

  hunks.forEach((h, hunk) => {
    around(hunk, (hidden) => rows.push({ type: "head", hunk, hidden }));
    const cell = (index: number | null): Cell | null => (index === null ? null : { line: h.lines[index], index });
    if (split) for (const { left, right } of pairHunk(h.lines)) rows.push({ type: "pair", hunk, left: cell(left), right: cell(right) });
    else h.lines.forEach((line, index) => rows.push({ type: "line", hunk, cell: { line, index } }));
  });
  if (gaps.length) around(hunks.length, (hidden) => hidden > 0 && rows.push({ type: "tail", hidden }));
  return rows;
}

const isChange = (row: ViewRow) => {
  const kinds = row.type === "line" ? [row.cell.line.kind] : row.type === "pair" ? [row.left?.line.kind, row.right?.line.kind] : [];
  return kinds.some((k) => k !== undefined && k !== " " && k !== "\\");
};

/** The first row of each run of changes, for "next change" and "previous change". */
export function changeStarts(rows: ViewRow[]): number[] {
  return rows.flatMap((row, i) => (isChange(row) && !(i > 0 && isChange(rows[i - 1])) ? [i] : []));
}

export interface Piece {
  text: string;
  light?: string;
  dark?: string;
  /** Part of a changed word. */
  strong: boolean;
}

interface Colour {
  start: number;
  end: number;
  light: string;
  dark: string;
}

/** Cut a line where its colours or its changed words change. Offsets past the end are ignored. */
export function pieces(text: string, tokens: Colour[] | undefined, words: [number, number][] | undefined): Piece[] {
  if (!tokens?.length && !words?.length) return [{ text, strong: false }];
  const cuts = new Set([0, text.length]);
  for (const t of tokens ?? []) cuts.add(Math.min(t.start, text.length)).add(Math.min(t.end, text.length));
  for (const [start, end] of words ?? []) cuts.add(Math.min(start, text.length)).add(Math.min(end, text.length));
  const at = [...cuts].sort((a, b) => a - b);
  if (at.length < 2) return [{ text, strong: false }];
  const out: Piece[] = [];
  let t = 0;
  let w = 0;
  for (let i = 0; i + 1 < at.length; i++) {
    const [start, end] = [at[i], at[i + 1]];
    while (tokens && t < tokens.length && tokens[t].end <= start) t++;
    while (words && w < words.length && words[w][1] <= start) w++;
    const token = tokens?.[t] && tokens[t].start <= start ? tokens[t] : undefined;
    const strong = !!words?.[w] && words[w][0] <= start;
    out.push({ text: text.slice(start, end), light: token?.light, dark: token?.dark, strong });
  }
  return out;
}
