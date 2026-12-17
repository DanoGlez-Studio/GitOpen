import type { DiffHunk, LinePick } from "../api";
import { Cell, ViewRow } from "./layout";

/** The chosen lines, as "hunk:index". Only added and removed lines can be chosen. */
export type Picked = ReadonlySet<string>;
export type Side = "left" | "right";

export const NONE: Picked = new Set();
export const keyOf = (hunk: number, index: number) => `${hunk}:${index}`;

const canPick = (cell: Cell | null): cell is Cell & { index: number } => cell !== null && cell.index !== null && (cell.line.kind === "+" || cell.line.kind === "-");

/** The lines that can be chosen in a row. With two columns, only those of `side`, if given. */
export function pickable(row: ViewRow | undefined, side: Side | null = null): string[] {
  if (!row || row.type === "head" || row.type === "tail" || row.hunk === null) return [];
  const cells = row.type === "line" ? [row.cell] : side ? [row[side]] : [row.left, row.right];
  return [...new Set(cells.filter(canPick).map((c) => keyOf(row.hunk!, c.index)))];
}

/** Everything that can be chosen from one row to another, in either order. */
export function between(rows: ViewRow[], a: number, b: number, side: Side | null): string[] {
  return rows.slice(Math.min(a, b), Math.max(a, b) + 1).flatMap((r) => pickable(r, side));
}

export function change(picked: Picked, keys: string[], on: boolean): Picked {
  const next = new Set(picked);
  for (const k of keys) {
    if (on) next.add(k);
    else next.delete(k);
  }
  return next;
}

/** What `applyLines` needs, hunk by hunk. */
export function toPicks(picked: Picked, hunks: DiffHunk[]): LinePick[] {
  const byHunk = new Map<number, number[]>();
  for (const key of picked) {
    const [hunk, index] = key.split(":").map(Number);
    byHunk.set(hunk, [...(byHunk.get(hunk) ?? []), index]);
  }
  return [...byHunk]
    .sort(([a], [b]) => a - b)
    .map(([hunk, lines]) => ({ hunk, fingerprint: hunks[hunk].fingerprint, lines: lines.sort((a, b) => a - b) }));
}
