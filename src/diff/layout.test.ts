import { describe, expect, it } from "vitest";
import type { DiffHunk, DiffLine } from "../api";
import { changeStarts, gapsOf, layout, pieces, ViewRow } from "./layout";

const line = (kind: DiffLine["kind"], oldNo: number | null, newNo: number | null, text = ""): DiffLine => ({ kind, oldNo, newNo, text });
const hunk = (header: string, lines: DiffLine[]) => ({ header, lines, fingerprint: "" }) as DiffHunk;

// A file of 20 lines: line 5 changed, and one added after the old line 12.
const file = Array.from({ length: 20 }, (_, i) => `n${i + 1}`);
const hunks = [
  hunk("@@ -4,3 +4,3 @@ fn", [line(" ", 4, 4, "n4"), line("-", 5, null, "old"), line("+", null, 5, "n5"), line(" ", 6, 6, "n6")]),
  hunk("@@ -12,0 +13 @@", [line("+", null, 13, "n13")]),
];

const show = (r: ViewRow) => {
  if (r.type === "head") return `@${r.hidden}`;
  if (r.type === "tail") return `end ${r.hidden}`;
  if (r.type === "line") return `${r.cell.line.oldNo ?? "_"}/${r.cell.line.newNo ?? "_"} ${r.cell.line.text}`;
  return `${r.left?.line.text ?? "."}|${r.right?.line.text ?? "."}`;
};

describe("gapsOf", () => {
  it("finds the lines between hunks and where they were", () => {
    expect(gapsOf(hunks, 20)).toEqual([
      { from: 1, to: 3, delta: 0 },
      { from: 7, to: 12, delta: 0 },
      { from: 14, to: 20, delta: -1 },
    ]);
  });
  it("has nothing to say about conflicts and whole files", () => {
    expect(gapsOf([hunk("1 conflicto", [])], 9)).toEqual([]);
    expect(gapsOf([hunk("@@ -0,0 +1,2 @@", [])], 2)).toEqual([{ from: 1, to: 0, delta: 0 }, { from: 3, to: 2, delta: -2 }]);
  });
});

describe("layout", () => {
  it("shows only the hunks at first", () => {
    expect(layout(hunks, { split: false, file, shown: {} }).map(show)).toEqual(["@3", "4/4 n4", "5/_ old", "_/5 n5", "6/6 n6", "@6", "_/13 n13", "end 7"]);
    expect(layout(hunks, { split: true, file: null, shown: {} }).map(show)).toEqual(["@0", "n4|n4", "old|n5", "n6|n6", "@0", ".|n13"]);
  });
  it("adds the lines asked for, above and below each hunk", () => {
    const shown = { 0: { top: 0, bottom: 99 }, 1: { top: 2, bottom: 1 }, 2: { top: 2, bottom: 0 } };
    expect(layout(hunks, { split: false, file, shown }).map(show)).toEqual([
      "@0", "1/1 n1", "2/2 n2", "3/3 n3", "4/4 n4", "5/_ old", "_/5 n5", "6/6 n6",
      "7/7 n7", "8/8 n8", "@3", "12/12 n12", "_/13 n13", "13/14 n14", "14/15 n15", "end 5",
    ]);
  });
});

it("finds where each run of changes starts", () => {
  expect(changeStarts(layout(hunks, { split: false, file, shown: {} }))).toEqual([2, 6]);
  expect(changeStarts(layout(hunks, { split: true, file, shown: {} }))).toEqual([2, 5]);
});

describe("pieces", () => {
  const colour = (start: number, end: number, c: string) => ({ start, end, light: c, dark: c });
  it("mixes colours and changed words", () => {
    const cut = pieces("let total = 1;", [colour(0, 3, "k"), colour(4, 9, "v"), colour(12, 13, "n")], [[6, 13]]);
    expect(cut.map((p) => [p.text, p.light, p.strong])).toEqual([
      ["let", "k", false], [" ", undefined, false], ["to", "v", false], ["tal", "v", true], [" = ", undefined, true], ["1", "n", true], [";", undefined, false],
    ]);
  });
  it("copes with no colours and with offsets past the end", () => {
    expect(pieces("ab", undefined, undefined)).toEqual([{ text: "ab", strong: false }]);
    expect(pieces("ab", [colour(0, 9, "x")], [[1, 5]]).map((p) => p.text)).toEqual(["a", "b"]);
    expect(pieces("", [colour(0, 1, "x")], undefined)).toEqual([{ text: "", strong: false }]);
  });
});
