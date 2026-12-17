import { describe, expect, it } from "vitest";
import type { BranchInfo, PullRequest, RepoInfo } from "./api";
import { requestFor } from "./forge";
import { checkoutName, filterPulls, pullMark, pullRef, pullsByBranch, pushTarget, remoteOf, targetsFor } from "./pulls";

const pull = (number: number, change: Partial<PullRequest> = {}): PullRequest => ({
  number, title: `Change ${number}`, author: "grace", url: "", branch: "fix", target: "main", headRepo: "ada/engine", headSha: "aaa", fork: false,
  draft: false, review: null, checks: null, updatedAt: "2026-12-01T10:00:00Z", mine: false, forMe: false, ...change,
});
const branch = (name: string, upstream: string | null = null, target = "aaa"): BranchInfo => ({ name, upstream, target, isHead: false, ahead: 0, behind: 0 });
const info = (local: BranchInfo[], remote: string[], urls: Record<string, string> = { origin: "git@github.com:ada/engine.git" }): RepoInfo => ({
  path: "/x", name: "x", id: "/x/.git", common: "/x/.git", worktreeOf: null, head: null, headTarget: null, localBranches: local, remoteBranches: remote.map((n) => branch(n)), tags: [],
  remotes: Object.keys(urls), remoteUrls: Object.values(urls), remoteHeads: Object.keys(urls).map(() => "main"), stashes: 0, changedFiles: 0,
});

it("filters", () => {
  const list = [pull(1, { mine: true }), pull(2, { forMe: true }), pull(3), pull(4, { mine: true, forMe: true })];
  const numbers = (f: Parameters<typeof filterPulls>[1]) => filterPulls(list, f).map((p) => p.number);
  expect([numbers("all"), numbers("mine"), numbers("review")]).toEqual([[1, 2, 3, 4], [1, 4], [2, 4]]);
});

it("says the one thing that matters most in its mark", () => {
  expect(pullMark(pull(1))).toBe("open");
  expect(pullMark(pull(1, { review: "approved", checks: "passing" }))).toBe("approved");
  expect(pullMark(pull(1, { review: "approved", draft: true }))).toBe("draft");
  expect(pullMark(pull(1, { review: "approved", draft: true, checks: "failing" }))).toBe("failing");
  expect(pullMark(pull(1, { review: "changes", checks: "pending" }))).toBe("open");
});

it("names them as each service does", () => expect([pullRef("github", 1234), pullRef("gitlab", 5)]).toEqual(["#1234", "!5"]));

describe("checkoutName", () => {
  const name = (p: PullRequest, i: RepoInfo) => checkoutName(p, i, "github.com", {});
  const linked = (n: string, remote: string, there: string): BranchInfo => ({ ...branch(n, null, "older"), link: { remote, branch: there, readOnly: there.startsWith("refs/") } });
  const fork = (change: Partial<PullRequest> = {}) => pull(7, { fork: true, headRepo: "grace/engine", ...change });

  it("keeps its name if it is free, or of the same branch", () => {
    expect(name(pull(1), info([branch("main", "origin/main")], []))).toBe("fix");
    expect(name(pull(1), info([branch("fix", "origin/fix")], []))).toBe("fix");
    expect(name(pull(1), info([branch("fix", null, "other")], []))).toBe("fix");
  });

  it("uses the branch that already follows it, whatever its name", () => {
    expect(name(pull(1), info([branch("fix", "origin/other"), branch("pr-1/fix", "origin/fix")], []))).toBe("pr-1/fix");
    // A pull request from one's own fork, which is the origin here.
    const own = { origin: "git@github.com:me/engine.git", upstream: "git@github.com:ada/engine.git" };
    expect(name(fork({ headRepo: "me/engine" }), info([branch("fix", "origin/fix")], [], own))).toBe("fix");
    expect(name(fork(), info([linked("grace/fix", "https://github.com/Grace/engine.git", "fix")], []))).toBe("grace/fix");
    expect(name(fork(), info([linked("theirs", "origin", "refs/pull/7/head")], []))).toBe("theirs");
    expect(name(fork(), info([linked("theirs", "origin", "refs/pull/77/head")], []))).toBe("pr-7/fix");
  });

  it("never lands on a branch of the user's, nor takes the name of a remote one", () => {
    // Started on the branch of the pull request, with work of its own.
    expect(name(pull(1), info([branch("mine", "origin/fix")], []))).toBe("fix");
    expect(name(pull(1), info([branch("fix", "origin/other"), branch("mine", "origin/fix")], []))).toBe("pr-1/fix");
    expect(name(pull(7), info([branch("fix", "origin/other")], []))).toBe("pr-7/fix");
    expect(name(fork({ branch: "main" }), info([branch("main", "origin/main")], []))).toBe("pr-7/main");
    expect(name(fork({ headRepo: null }), info([], []))).toBe("pr-7/fix");
    const urls = { origin: "git@github.com:ada/engine.git", grace: "git@github.com:grace/engine.git" };
    expect(name(fork(), info([], [], urls))).toBe("fix");
    expect(name(fork(), info([branch("fix", null)], [], urls))).toBe("pr-7/fix");
  });
});

it("says where a branch pushes to", () => {
  expect(pushTarget(branch("fix", "origin/fix"), {})).toBe("origin/fix");
  expect(pushTarget(branch("fix"), {})).toBeNull();
  expect(pushTarget({ upstream: null, link: { remote: "git@github.com:grace/engine.git", branch: "fix", readOnly: false } }, {})).toBe("grace/engine:fix");
});

it("knows the remote that has the pull requests", () => {
  const i = info([], [], { origin: "git@github.com:me/engine.git", upstream: "https://github.com/ada/engine" });
  expect(remoteOf(i, { host: "github.com", repo: "Ada/engine" }, {})).toBe("upstream");
  expect(remoteOf(i, { host: "gitlab.com", repo: "ada/engine" }, {})).toBeNull();
});

describe("pullsByBranch", () => {
  const marks = (pulls: PullRequest[], i: RepoInfo) => [...pullsByBranch(pulls, i, "github.com", {})].map(([key, p]) => `${key} ${p.number}`);

  it("finds the branches of the repository, here and in the remote", () => {
    const i = info([branch("mine", "origin/fix"), branch("main", "origin/main"), branch("fix", "origin/other")], ["origin/fix", "origin/main", "origin/other"]);
    expect(marks([pull(1), pull(2, { branch: "gone" })], i)).toEqual(["remote:origin/fix 1", "local:mine 1"]);
    // The name of the repository may be written in another way.
    expect(marks([pull(1, { headRepo: "Ada/Engine" })], i)).toHaveLength(2);
  });

  it("doesn't take the branch of a fork for one's own with the same name", () => {
    const theirs = pull(1, { fork: true, headRepo: "grace/engine", branch: "main" });
    const urls = { origin: "git@github.com:ada/engine.git", grace: "https://github.com/grace/engine", copy: "https://gitlab.com/grace/engine" };
    expect(marks([theirs], info([branch("main", "origin/main")], ["origin/main"], urls))).toEqual([]);
    expect(marks([theirs], info([], ["origin/main", "grace/main", "copy/main"], urls))).toEqual(["remote:grace/main 1"]);
    // Brought from a fork that isn't a remote.
    const brought = { ...branch("pr-1/main", null, "older"), link: { remote: "https://github.com/grace/engine.git", branch: "main", readOnly: false } };
    expect(marks([theirs], info([brought, branch("main", null, "other")], []))).toEqual(["local:pr-1/main 1"]);
  });

  it("knows a branch without a remote one by its commit", () => {
    expect(marks([pull(1)], info([branch("fix")], []))).toEqual(["local:fix 1"]);
    expect(marks([pull(1)], info([branch("fix", null, "bbb")], []))).toEqual([]);
  });
});

it("offers the branches of where it goes", () => {
  const own = info([], ["origin/main", "origin/fix", "origin/release/1"]);
  expect(targetsFor(own, requestFor(own, "fix", "origin/fix")!, {})).toEqual(["main", "release/1"]);
  const fork = info([], ["origin/fix", "upstream/main", "upstream/fix"], { origin: "git@github.com:me/engine.git", upstream: "git@github.com:ada/engine.git" });
  expect(targetsFor(fork, requestFor(fork, "fix", "origin/fix")!, {})).toEqual(["main", "fix"]);
});
