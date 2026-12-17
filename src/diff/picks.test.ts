import { expect, it } from "vitest";
import type { DiffHunk, DiffLine } from "../api";
import { layout } from "./layout";
import { between, change, NONE, pickable, toPicks } from "./picks";

const lines = (kinds: string) => [...kinds].map((kind, i) => ({ kind, oldNo: i, newNo: i, text: "" }) as DiffLine);
const hunks = ["  -- ++ ", "+-"].map((k, i) => ({ header: "", fingerprint: `f${i}`, lines: lines(k) }) as DiffHunk);
const unified = layout(hunks, { split: false, file: null, shown: {} });
const split = layout(hunks, { split: true, file: null, shown: {} });

it("only offers added and removed lines", () => {
  expect(unified.flatMap((r) => pickable(r))).toEqual(["0:2", "0:3", "0:5", "0:6", "1:0", "1:1"]);
  expect(pickable(undefined)).toEqual([]);
});

it("takes a range in either order, over blocks, and in one column", () => {
  expect(between(unified, 4, 7, null)).toEqual(["0:3", "0:5", "0:6"]);
  expect(between(unified, 10, 6, null)).toEqual(["0:5", "0:6", "1:0"]);
  expect(between(split, 0, split.length, "left")).toEqual(["0:2", "0:3", "1:1"]);
  expect(between(split, 0, split.length, "right")).toEqual(["0:5", "0:6", "1:0"]);
});

it("turns the choice into what is applied", () => {
  const picked = change(change(NONE, ["1:1", "0:6", "0:2", "0:3"], true), ["0:3"], false);
  expect(toPicks(picked, hunks)).toEqual([
    { hunk: 0, fingerprint: "f0", lines: [2, 6] },
    { hunk: 1, fingerprint: "f1", lines: [1] },
  ]);
});
