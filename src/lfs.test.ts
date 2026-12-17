import { describe, expect, it } from "vitest";
import type { LargeFile } from "./api";
import { isPattern, patternFor, trackingFor } from "./lfs";

const file = (path: string, over: Partial<LargeFile> = {}): LargeFile => ({ path, size: 6e7, tracked: false, stored: false, ...over });

describe("patternFor", () => {
  it.each([
    ["art/año nuevo.psd", "*.psd"],
    ["a.tar.gz", "*.gz"],
    ["A.PSD", "*.PSD"],
    ["folder.d/model", null],
    [".env", null],
    ["odd.[x]", null],
    ["ends.", null],
  ])("%s", (path, pattern) => expect(patternFor(path)).toBe(pattern));
});

it("sends files to LFS by their kind, by name, or again if they already had a pattern", () => {
  expect(trackingFor([file("a.psd", { stored: true }), file("b/c.psd"), file("data/model"), file("old.bin", { tracked: true, stored: true })])).toEqual({
    patterns: ["*.psd"],
    names: ["data/model"],
    stored: ["a.psd", "old.bin"],
  });
});

it("knows what can't be a pattern", () => {
  expect(["*.psd", "my art/**", "a-b", "#x", "!*.psd", "-x", 'a"b'].map(isPattern)).toEqual([true, true, true, false, false, false, false]);
});
