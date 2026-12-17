import { describe, expect, it } from "vitest";
import type { DiffLine } from "../api";
import { pairHunk, wordRanges } from "./pairs";

/** Lines written as in a patch: the first character is the kind. */
const hunk = (...lines: string[]): DiffLine[] =>
  lines.map((line) => ({ kind: line[0] as DiffLine["kind"], text: line.slice(1), oldNo: null, newNo: null }));

const rows = (...lines: string[]) => pairHunk(hunk(...lines)).map(({ left, right }) => [left, right]);

describe("pairHunk", () => {
  it("puts context on both sides and pairs the changes in order", () =>
    expect(rows(" a", "-b", "-c", "+B", "+C", " d")).toEqual([[0, 0], [1, 3], [2, 4], [5, 5]]));

  it("leaves a gap for what has no pair", () => {
    expect(rows("-a", "-b", "+A")).toEqual([[0, 2], [1, null]]);
    expect(rows("-a", "+A", "+B")).toEqual([[0, 1], [null, 2]]);
    expect(rows(" a", "+b", " c")).toEqual([[0, 0], [null, 1], [2, 2]]);
    expect(rows("-a", " b")).toEqual([[0, null], [1, 1]]);
  });

  it("doesn't pair added lines with removed ones that come later", () =>
    expect(rows("+a", "-b", "+B")).toEqual([[null, 0], [1, 2]]));

  it("keeps the missing newline next to its line", () => {
    expect(rows("-a", "\\", "+A", "\\")).toEqual([[0, 2], [1, 3]]);
    expect(rows("-a", "\\", "+A")).toEqual([[0, 2], [1, null]]);
    expect(rows("-a", "+A", "\\")).toEqual([[0, 1], [null, 2]]);
    expect(rows("-a", "+A", " b", "\\")).toEqual([[0, 1], [2, 2], [3, 3]]);
  });

  it("accepts an empty hunk", () => expect(rows()).toEqual([]));
});

describe("wordRanges", () => {
  it("marks each line against its pair", () =>
    expect([...wordRanges(hunk(" x", "-let a = 1;", "-old", "+let b = 1;", "+let c = 2;"))]).toEqual([
      [1, [[4, 5]]],
      [3, [[4, 5]]],
    ]));

  it("never marks the missing newline", () =>
    expect([...wordRanges(hunk("-same", "\\ No newline", "+same", "+ No newline")).keys()]).toEqual([0, 2]));
});
