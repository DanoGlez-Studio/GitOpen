import { beforeEach, describe, expect, it } from "vitest";
import type { BranchInfo, CommitRow, RepoInfo } from "../api";
import { setLanguage } from "../i18n";
import { entriesOf, find, hold, keyOf, NOTHING, Offer, placeOf, SHOWN, weights } from "./find";
import { fold, marks, score, words } from "./fuzzy";
import { Action, resolve } from "./registry";
import { use, weight } from "./used";

beforeEach(() => setLanguage("en"));

const DAY = 86_400_000;
const branch = (name: string, isHead = false): BranchInfo => ({ name, target: "a".repeat(40), isHead, upstream: null, ahead: 0, behind: 0 });
const commit = (i: number, summary: string): CommitRow => ({ id: i.toString(16).padStart(40, "0"), shortId: i.toString(16).padStart(7, "0"), summary, author: "Ada", email: "", time: 0, parents: [], refs: [], graph: { column: 0, color: 0, segments: [] } });
const offer = (change: { local?: string[]; remote?: string[]; tags?: string[]; commits?: CommitRow[] }): Offer => ({
  info: { localBranches: (change.local ?? []).map((b) => branch(b)), remoteBranches: (change.remote ?? []).map((b) => branch(b)), tags: change.tags ?? [], common: "/r/.git" } as unknown as RepoInfo,
  log: { commits: change.commits ?? [], total: 0, broken: [], refs: "", filter: { only: [], hidden: [] }, index: new Map() },
  status: { state: "clean", staged: [{ path: "src/new.ts", status: "added" }], unstaged: [{ path: "src/App.tsx", status: "modified" }], conflicted: [] } as unknown as Offer["status"],
  trees: [],
  pulls: [],
});
const actions: Action[] = [resolve("push", { push: { run: () => {} } }), resolve("pull", { pull: { off: "No upstream", run: () => {} } }), resolve("newBranch", { newBranch: { run: () => {} } })];
const none = new Map();
const texts = (o: Offer | null, query: string, used = none) => find(entriesOf(o, actions, [], null), query, used).map((f) => f.entry.text);

describe("fuzzy", () => {
  const points = (query: string, text: string) => score(words(query), fold(text));
  it("finds letters in order, words in any order, and forgives capitals and accents", () => {
    expect(points("fl", "feature/login")).toBeGreaterThan(0);
    expect(points("login feat", "feature/login")).toBeGreaterThan(0);
    expect(points("pagina", "Página")).toBeGreaterThan(0);
    expect(points("zz", "feature/login")).toBe(0);
    expect(points("login nope", "feature/login")).toBe(0);
  });
  it("prefers the exact, the start of a word, and the shorter", () => {
    expect(points("main", "main")).toBeGreaterThan(points("main", "maintenance"));
    expect(points("log", "feature/login")).toBeGreaterThan(points("log", "catalogue"));
    expect(points("login", "fix/login")).toBeGreaterThan(points("fiin", "fix/login"));
  });
  it("marks the letters found", () => {
    expect(marks(words("log"), "fix/Login")).toEqual(["fix/", "Log", "in"]);
    expect(marks(words("fl"), "feature/login")).toEqual(["", "f", "eature/", "l", "ogin"]);
    expect(marks([], "main")).toEqual(["main"]);
    expect(marks(words("e"), "ﬁe").join("")).toBe("ﬁe");
  });
});

describe("the palette", () => {
  const repo = offer({ local: ["main", "feature/push-button"], remote: ["origin/main"], tags: ["v1.0.0"], commits: [commit(0xabc123, "Push harder"), commit(2, "Fix the maintenance page")] });

  it("finds actions, branches, files, tags and commits", () => {
    expect(texts(repo, "push")[0]).toBe("Push");
    expect(texts(repo, "push")).toEqual(expect.arrayContaining(["feature/push-button", "Push harder"]));
    expect(texts(repo, "main").slice(0, 2)).toEqual(["main", "origin/main"]);
    expect(texts(repo, "app")[0]).toBe("src/App.tsx");
    expect(texts(repo, "v1")).toEqual(["v1.0.0"]);
  });

  it("finds a commit by the start of its SHA", () => {
    expect(texts(repo, repo.log!.commits[0].id.slice(0, 38))[0]).toBe("Push harder");
  });

  it("shows what can't be done, after what can", () => {
    expect(texts(null, "pu")).toEqual(["Push", "Pull"]);
    expect(texts(null, "")).toEqual(["Push", "New branch…", "Pull"]);
  });

  it("puts first what is used most, only in its own repository", () => {
    let used = use([], { kind: "branch", id: "feature/push-button", repo: "/r/.git" }, 0);
    for (let i = 0; i < 5; i++) used = use(used, { kind: "action", id: "newBranch", repo: null }, 0);
    expect(texts(repo, "", weights(used, "/r/.git", DAY)).slice(0, 2)).toEqual(["New branch…", "feature/push-button"]);
    expect(texts(repo, "", weights(used, "/other/.git", DAY))).not.toContain("feature/push-button");
    // Gone since then: it doesn't come back.
    expect(texts(offer({}), "", weights(used, "/r/.git", DAY))).not.toContain("feature/push-button");
  });

  it("leaves at the end what can't be done, however much it is used", () => {
    let used = use([], { kind: "action", id: "pull", repo: null }, 0);
    for (let i = 0; i < 20; i++) used = use(used, { kind: "action", id: "pull", repo: null }, 0);
    expect(texts(null, "", weights(used, null, DAY))).toEqual(["Push", "New branch…", "Pull"]);
  });

  it("keeps chosen the same thing when the list changes, or nothing if it is gone", () => {
    const list = (o: Offer, query = "") => find(entriesOf(o, actions, [], null), query, none);
    const before = list(repo, "p");
    const first = hold(NOTHING, "p", before);
    expect(placeOf(first, before)).toBe(0);
    const third = { query: "p", key: keyOf(before[2].entry) };
    const after = [before[4], before[3], before[0], before[2], before[1]];
    expect(placeOf(hold(third, "p", after), after)).toBe(3);
    // Also the first one, which nobody moved to.
    expect(placeOf(hold(first, "p", after), after)).toBe(2);
    const gone = after.filter((f) => keyOf(f.entry) !== third.key);
    expect(placeOf(hold(third, "p", gone), gone)).toBe(-1);
    // Other answers start again from the first.
    expect(placeOf(hold(third, "pu", after), after)).toBe(0);
    expect(hold(hold(NOTHING, "x", []), "x", before).key).toBe(keyOf(before[0].entry));
  });

  it("counts more what is used often and lately, and keeps only so much", () => {
    const one = { kind: "branch", id: "a", repo: null } as const;
    expect(weight({ ...one, times: 5, at: 0 }, DAY)).toBeGreaterThan(weight({ ...one, times: 1, at: 0 }, DAY));
    expect(weight({ ...one, times: 5, at: 0 }, 200 * DAY)).toBeLessThan(weight({ ...one, times: 5, at: 0 }, DAY));
    let used = use([], one, 0);
    for (let i = 0; i < 500; i++) used = use(used, { ...one, id: `b${i}` }, i);
    expect(used).toHaveLength(200);
    expect(used[0].id).toBe("b499");
  });

  it("stays quick with 10,000 branches and a long history", () => {
    const names = Array.from({ length: 10_000 }, (_, i) => `feature/team-${i % 40}/task-${i}`);
    const big = offer({ local: names, remote: names.map((n) => `origin/${n}`), commits: Array.from({ length: 50_000 }, (_, i) => commit(i + 1, `Change number ${i} in the feature of the team`)) });
    const entries = entriesOf(big, actions, [], null);
    const slowest = Math.max(
      ...["f", "te", "team 9", "ftt99", "feature/team-3/task-9963", "change number 49999", "zzzz", ""].map((query) => {
        const start = performance.now();
        expect(find(entries, query, none).length).toBeLessThanOrEqual(SHOWN);
        return performance.now() - start;
      }),
    );
    // A tenth of this on a laptop; the machines of the checks are slower.
    expect(slowest).toBeLessThan(1500);
    expect(find(entries, "task-9963", none)[0].entry.text).toBe("feature/team-3/task-9963");
  });
});
