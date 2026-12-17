import { describe, expect, it } from "vitest";
import { headRef, olderFirst, refName, tip } from "./compare";

const branch = (name: string, target: string) => ({ name, target, isHead: false, upstream: null, ahead: 0, behind: 0 });

describe("refName", () => {
  it.each([
    ["refs/heads/feat/x", "feat/x"],
    ["refs/remotes/origin/main", "origin/main"],
    ["refs/tags/v1", "v1"],
    ["0123456789abcdef0123456789abcdef01234567", "0123456"],
  ])("%s", (ref, name) => expect(refName(ref)).toBe(name));
});

it("headRef is the branch, the commit of a detached HEAD, or nothing yet", () => {
  expect(headRef({ head: "main", headTarget: "abc" })).toBe("refs/heads/main");
  expect(headRef({ head: null, headTarget: "abc" })).toBe("abc");
  expect(headRef({ head: "main", headTarget: null })).toBeNull();
});

it("tip tells apart a branch and a tag with the same name", () => {
  const info = { localBranches: [branch("v1", "aaa")], remoteBranches: [branch("origin/v1", "bbb")], tags: ["v1"] };
  expect(["refs/heads/v1", "refs/remotes/origin/v1", "refs/tags/v1", "refs/heads/gone"].map((r) => tip(info, r))).toEqual(["aaa", "bbb", "tag", ""]);
});

it("olderFirst puts the oldest commit on the left, whatever was chosen first", () => {
  const log = [{ id: "new" }, { id: "mid" }, { id: "old" }];
  expect(olderFirst(log, "new", "old")).toEqual(["old", "new"]);
  expect(olderFirst(log, "old", "mid")).toEqual(["old", "mid"]);
});
