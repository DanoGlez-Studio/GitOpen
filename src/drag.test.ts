import { describe, expect, it } from "vitest";
import type { BranchInfo, CommitRow, RepoInfo } from "./api";
import { canDrop, dropOf, Facts, reaches, Thing } from "./drag";
import type { History } from "./history";
import { requestInto } from "./pulls";

const branch = (name: string, target: string, change: Partial<BranchInfo> = {}): BranchInfo => ({ name, target, isHead: false, upstream: null, ahead: 0, behind: 0, ...change });

// c4 (main) ─ c3 (feature) ┐
//  └ c2 ─────────────── c1 (base, origin/main)
// c5 is a merge on "joined".
const commits: [string, string[]][] = [["c5", ["c4", "c3"]], ["c4", ["c2"]], ["c3", ["c1"]], ["c2", ["c1"]], ["c1", []]];
const log: History = {
  commits: commits.map(([id, parents]) => ({ id, parents }) as unknown as CommitRow),
  total: commits.length,
  broken: [],
  refs: "",
  filter: { only: [], hidden: [] },
  index: new Map(commits.map(([id], i) => [id, i])),
};

const info = (head: string | null = "main"): RepoInfo => {
  const local = [
    branch("main", "c4", { upstream: "origin/main" }),
    branch("feature", "c3", { upstream: "origin/feature" }),
    branch("draft", "c2"),
    branch("joined", "c5"),
    branch("twin", "c4"),
  ].map((b) => ({ ...b, isHead: b.name === head }));
  return {
    path: "/x", name: "x", id: "/x/.git", common: "/x/.git", worktreeOf: null, head, headTarget: head ? local.find((b) => b.isHead)!.target : "c2",
    localBranches: local, remoteBranches: [branch("origin/main", "c1"), branch("origin/feature", "c3")], tags: [],
    remotes: ["origin"], remoteUrls: ["git@github.com:ada/engine.git"], remoteHeads: ["main"], stashes: 0, changedFiles: 0,
  };
};

const facts = (change: Partial<Facts> = {}, head?: string | null): Facts => {
  const i = info(head);
  return { info: i, state: "clean", dirty: false, log, used: new Map(), request: (b, into) => requestInto(i, b, into, {}), ...change };
};
const ref = (name: string): Thing => ({ kind: "branch", ref: name.includes("/") && name.startsWith("origin") ? `refs/remotes/${name}` : `refs/heads/${name}` });
const commit = (id: string): Thing => ({ kind: "commit", id });
const actions = (f: Facts, what: Thing, on: Thing) => dropOf(f, what, on).choices.map((c) => [c.action, c.off?.key ?? null, "switchTo" in c ? c.switchTo : undefined]);

describe("a branch on another branch", () => {
  it("merges into the current one, or switches first, and rebases the other way round", () => {
    expect(actions(facts(), ref("feature"), ref("main"))).toEqual([["merge", null, null], ["rebase", null, "feature"], ["request", null, undefined]]);
    expect(actions(facts(), ref("main"), ref("feature"))).toEqual([["merge", null, "feature"], ["rebase", null, null], ["request", null, undefined]]);
    const merge = dropOf(facts(), ref("feature"), ref("main")).choices[0];
    expect(merge).toMatchObject({ from: "refs/heads/feature", into: "main" });
  });

  it("can't merge into a remote branch, nor move one", () => {
    expect(actions(facts(), ref("feature"), ref("origin/main"))).toEqual([["rebase", null, "feature"], ["request", null, undefined]]);
    expect(actions(facts(), ref("origin/feature"), ref("main"))).toEqual([["merge", null, null]]);
    expect(dropOf(facts(), ref("origin/feature"), ref("origin/main")).off?.key).toBe("drag.remoteOnRemote");
  });

  it("proposes it to the branch dropped on, as it is called in the server", () => {
    const request = dropOf(facts(), ref("feature"), ref("main")).choices.find((c) => c.action === "request");
    expect(request).toMatchObject({ page: { branch: "feature", target: "main" } });
    const notPushed = actions(facts(), ref("draft"), ref("main")).find(([a]) => a === "request");
    expect(notPushed?.[1]).toBe("drag.notPushed");
    expect(actions(facts(), ref("main"), ref("draft")).find(([a]) => a === "request")?.[1]).toBe("drag.notThere");
    expect(actions(facts(), ref("main"), ref("origin/main")).find(([a]) => a === "request")?.[1]).toBe("drag.requestSame");
    // Without a web page, there is no such thing.
    const away = facts({ request: () => null });
    expect(actions(away, ref("feature"), ref("main")).map(([a]) => a)).toEqual(["merge", "rebase"]);
  });

  it("isn't anything on itself, or on the same commit", () => {
    expect(dropOf(facts(), ref("main"), ref("main")).off?.key).toBe("drag.itself");
    expect(dropOf(facts(), ref("twin"), ref("main")).off?.key).toBe("drag.sameCommit");
    expect(dropOf(facts(), ref("gone"), ref("main")).off?.key).toBe("drag.gone");
  });

  it("never switches to a branch that is in use in another worktree", () => {
    const f = facts({ used: new Map([["feature", { path: "/code/x-feature/" }]]) });
    expect(actions(f, ref("main"), ref("feature"))[0]).toEqual(["merge", "drag.usedElsewhere", "feature"]);
    expect(dropOf(f, ref("main"), ref("feature")).choices[0].off?.params).toEqual({ branch: "feature", folder: "x-feature" });
    expect(actions(f, ref("feature"), ref("main"))[1]).toEqual(["rebase", "drag.usedElsewhere", "feature"]);
    // The current one is here.
    expect(canDrop(f, ref("feature"), ref("main"))).toBe(true);
  });

  it("doesn't switch branch with changes that aren't committed, but works on the current one", () => {
    const f = facts({ dirty: true });
    expect(actions(f, ref("feature"), ref("main"))).toEqual([["merge", null, null], ["rebase", "drag.switchDirty", "feature"], ["request", null, undefined]]);
    expect(dropOf(f, ref("main"), ref("feature")).choices[0].off).toEqual({ key: "drag.switchDirty", params: { branch: "feature" } });
    expect(dropOf(f, ref("feature"), commit("c1")).off).toBeNull();
  });

  it("waits for a merge or rebase halfway", () => {
    const f = facts({ state: "rebase" });
    expect(dropOf(f, ref("feature"), ref("main")).choices[0].off?.key).toBe("drag.midOperation");
    expect(dropOf(f, ref("origin/feature"), ref("main")).off?.key).toBe("drag.midOperation");
    // A pull request has nothing to do with it.
    expect(actions(f, ref("feature"), ref("main"))[2]).toEqual(["request", null, undefined]);
  });
});

describe("a branch on a commit", () => {
  it("moves it there, if it is local and free", () => {
    expect(dropOf(facts(), ref("feature"), commit("c1")).choices).toEqual([{ action: "move", branch: "feature", from: "c3", to: "c1", current: false, off: null }]);
    expect(dropOf(facts(), ref("main"), commit("c1")).choices[0]).toMatchObject({ current: true, off: null });
    expect(dropOf(facts(), ref("main"), commit("c4")).off?.key).toBe("drag.itself");
    expect(dropOf(facts(), ref("origin/main"), commit("c4")).off?.key).toBe("drag.moveRemote");
    expect(dropOf(facts({ used: new Map([["feature", { path: "C:\\code\\f" }]]) }), ref("feature"), commit("c1")).off).toEqual({ key: "drag.usedElsewhere", params: { branch: "feature", folder: "f" } });
    expect(dropOf(facts({ state: "merge" }), ref("feature"), commit("c1")).off?.key).toBe("drag.midOperation");
  });
});

describe("a commit", () => {
  it("is picked into the current branch, on its label or its last commit", () => {
    expect(actions(facts(), commit("c3"), ref("main"))).toEqual([["cherryPick", null, undefined]]);
    expect(actions(facts(), commit("c3"), commit("c4"))).toEqual([["cherryPick", null, undefined]]);
  });

  it("goes nowhere else", () => {
    expect(dropOf(facts(), commit("c3"), ref("feature")).off?.key).toBe("drag.onlyCurrent");
    expect(dropOf(facts(), commit("c3"), commit("c2")).off?.key).toBe("drag.onlyCurrent");
    expect(dropOf(facts(), commit("c3"), commit("c3")).off?.key).toBe("drag.itself");
    expect(dropOf(facts({}, null), commit("c3"), commit("c2")).off?.key).toBe("drag.noBranch");
  });

  it("isn't picked if the branch has it already, or if it is a merge", () => {
    expect(dropOf(facts(), commit("c2"), ref("main")).off?.key).toBe("drag.alreadyIn");
    expect(dropOf(facts(), commit("c4"), ref("main")).off?.key).toBe("drag.alreadyIn");
    expect(dropOf(facts({}, "feature"), commit("c5"), ref("feature")).off?.key).toBe("drag.pickMerge");
    expect(dropOf(facts({}, "feature"), commit("c2"), ref("feature")).off).toBeNull();
  });
});

it("tells ancestors apart with what is loaded", () => {
  expect(reaches(log, "c5", "c1")).toBe(true);
  expect(reaches(log, "c3", "c2")).toBe(false);
  expect(reaches(log, "c4", "c4")).toBe(true);
  expect(reaches(log, "c4", "c0")).toBeUndefined();
  expect(reaches(null, "c4", "c1")).toBeUndefined();
});
