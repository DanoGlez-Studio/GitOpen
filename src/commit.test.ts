import { expect, it } from "vitest";
import type { StatusEntry } from "./api";
import { whyNoCommit } from "./commit";

const file = { path: "a", status: "modified" } as StatusEntry;
// A submodule with changes inside, at the same commit: nothing of it can be staged.
const inside = { path: "sub", status: "modified", submodule: { from: "a", to: "a", foreign: false } } as unknown as StatusEntry;
const status = (change: Partial<Record<"staged" | "unstaged" | "conflicted", StatusEntry[]>>) => ({ staged: [], unstaged: [], conflicted: [], ...change });

it("says why there can't be a commit", () => {
  expect(whyNoCommit(status({}), false)).toBe("commands.noChanges");
  expect(whyNoCommit(status({ unstaged: [inside] }), false)).toBe("commands.nothingToCommit");
  expect(whyNoCommit(status({ unstaged: [file] }), false)).toBeNull();
  expect(whyNoCommit(status({ staged: [file] }), false)).toBeNull();
  expect(whyNoCommit(status({ staged: [file], conflicted: [file] }), true)).toBe("panels.resolveFirst");
});

it("lets the message alone be amended", () => {
  expect(whyNoCommit(status({ unstaged: [inside] }), true)).toBeNull();
});
