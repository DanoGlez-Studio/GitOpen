import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { CommitRow, RefFilter, RepoInfo } from "./api";
import { activeFilter, ALL_BRANCHES, canHide, commitOf, hideRefs, HistoryReader, isFiltering, isShown, readHistory, showRefs } from "./history";
import { OnScreen, readRepo, RepoData } from "./readRepo";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const PAGE = 10;

/** A repository as the Rust side gives it, with pages of ten commits. */
const repo = { refs: "r1", total: 95, prefix: "c", changed: [] as string[], fail: null as string | null, calls: [] as string[] };
/** Run once, in the middle of a page. */
let during: (() => void) | null = null;

const id = (i: number) => `${repo.prefix}${i}`;
const row = (i: number) => ({ id: id(i), parents: [], refs: [], graph: { column: 0, color: 0, segments: [] } }) as unknown as CommitRow;

async function answer(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  repo.calls.push(cmd);
  const { refs, from = 0, targets } = args as { refs?: string | null; from?: number; targets?: string[] };
  if (refs && refs !== repo.refs) throw { code: "historyChanged" };
  switch (cmd) {
    case "commit_log": {
      if (repo.fail && from > 0) throw { code: "", detail: repo.fail };
      const page = { commits: Array.from({ length: Math.max(0, Math.min(PAGE, repo.total - from)) }, (_, i) => row(from + i)), total: repo.total, broken: [], refs: repo.refs };
      await Promise.resolve();
      if (from > 0) {
        during?.();
        during = null;
      }
      return page;
    }
    case "commit_places":
      return targets!.map((t) => {
        const i = t === "refs/tags/first" ? repo.total - 1 : t === "hidden" ? null : Number(t.replace(repo.prefix, ""));
        return i === null ? { id: t, index: null } : i < repo.total && (t.startsWith(repo.prefix) || t.startsWith("refs/")) ? { id: id(i), index: i } : null;
      });
    case "refs_state":
      return repo.refs;
    case "repo_info":
      return { changedFiles: 0, localBranches: [], remoteBranches: [] };
    case "working_status":
      return { staged: [], unstaged: repo.changed.map((path) => ({ path })), conflicted: [], state: "clean" };
    case "stash_list":
    case "submodules":
      return [];
  }
}

const count = (cmd: string) => repo.calls.filter((c) => c === cmd).length;

beforeEach(() => {
  Object.assign(repo, { refs: "r1", total: 95, prefix: "c", changed: [], fail: null, calls: [] });
  during = null;
  vi.mocked(invoke).mockImplementation((cmd, args) => answer(cmd, args as Record<string, unknown>) as Promise<never>);
});

describe("readRepo", () => {
  let last: RepoData | null = null;
  let filter: RefFilter = ALL_BRANCHES;
  const read = async (keep: string[] = []) => (last = await readRepo("/repo", true, (): OnScreen => ({ last, filter, keep })));
  beforeEach(() => void ((last = null), (filter = ALL_BRANCHES)));

  it("doesn't read the history again when only files change", async () => {
    const first = await read();
    repo.calls = [];
    repo.changed = ["a.txt", "ñ 🦤.txt"];
    const second = await read();
    expect(repo.calls.sort()).toEqual(["refs_state", "submodules", "working_status"]);
    expect(second.status.unstaged).toHaveLength(2);
    expect(second.info.changedFiles).toBe(2);
    expect(second.history).toBe(first.history);
  });

  it("reads it again when a branch moves, or with another filter", async () => {
    await read();
    repo.refs = "r2";
    await read();
    expect(count("commit_log")).toBe(2);
    filter = { only: [], hidden: ["refs/heads/x"] };
    await read();
    expect(count("commit_log")).toBe(3);
    await read();
    expect(count("commit_log")).toBe(3);
  });

  it("notices a branch that moves while reading", async () => {
    const answered = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      const result = await answered(cmd, args);
      if (cmd === "refs_state" && repo.refs === "r1") repo.refs = "r2";
      return result as never;
    });
    await read();
    expect(count("commit_log")).toBe(1);
    await read();
    expect(count("commit_log")).toBe(2);
  });

  it("reads up to the commits on screen, if they are still there", async () => {
    await read();
    repo.refs = "r2";
    const { history } = await read(["c34", "gone", "hidden"]);
    expect(history.commits).toHaveLength(40);
    expect(history.commits.map((c) => c.id)).toEqual(Array.from({ length: 40 }, (_, i) => `c${i}`));
  });
});

describe("HistoryReader", () => {
  const open = async () => {
    const shown: number[] = [];
    const reader: HistoryReader = new HistoryReader("/repo", (h) => shown.push(h.commits.length), async () => reader.show(await readHistory("/repo", ALL_BRANCHES)));
    reader.show(await readHistory("/repo", ALL_BRANCHES));
    return { reader, shown };
  };

  it("loads pages up to what is needed, once for everyone who asks", async () => {
    const { reader, shown } = await open();
    await Promise.all([reader.loadTo(25), reader.loadTo(12), reader.loadTo(31)]);
    expect(shown).toEqual([10, 20, 30, 40]);
    await reader.loadTo(1e9);
    expect(reader.current!.commits.map((c) => c.id)).toEqual(Array.from({ length: 95 }, (_, i) => `c${i}`));
    expect(commitOf(reader.current, "c94")).toBe(reader.current!.commits[94]);
    expect(count("commit_log")).toBe(10);
  });

  it("reaches a commit that isn't loaded, by id or name", async () => {
    const { reader } = await open();
    expect(await reader.reach("c42")).toEqual({ id: "c42", shown: true });
    expect(reader.current!.commits).toHaveLength(50);
    expect(await reader.reach("refs/tags/first")).toEqual({ id: "c94", shown: true });
    expect(await reader.reach("hidden")).toEqual({ id: "hidden", shown: false });
    expect(await reader.reach("nope")).toBeNull();
  });

  it("starts again if a branch moves halfway", async () => {
    const { reader } = await open();
    during = () => (repo.refs = "r2");
    expect(await reader.reach("c42")).toEqual({ id: "c42", shown: true });
    expect(reader.current!.refs).toBe("r2");
    expect(reader.current!.commits.map((c) => c.id)).toEqual(Array.from({ length: 50 }, (_, i) => `c${i}`));
  });

  it("never mixes a page with another reading", async () => {
    const { reader } = await open();
    const other = { ...(await readHistory("/repo", ALL_BRANCHES)), total: 10 };
    during = () => reader.show(other);
    await reader.loadTo(40);
    expect(reader.current).toBe(other);
    expect(other.index.size).toBe(10);
  });

  it("says once that it can't go on, until asked to try again", async () => {
    const { reader } = await open();
    repo.fail = "disk on fire";
    const errors: (() => void)[] = [];
    const need = (i: number) => reader.need(i, (e, retry) => (expect(String(e)).toBe("disk on fire"), errors.push(retry)));
    await need(15);
    await need(16);
    expect(errors).toHaveLength(1);
    repo.fail = null;
    errors[0]();
    await vi.waitFor(() => expect(reader.current!.commits).toHaveLength(20));
  });

  it("has nothing to load without commits", async () => {
    repo.total = 0;
    const { reader } = await open();
    await reader.loadTo(1500);
    expect(reader.current).toMatchObject({ commits: [], total: 0 });
    expect(count("commit_log")).toBe(1);
  });
});

describe("filter by branch", () => {
  const branch = (name: string) => ({ name });
  const info = { localBranches: ["main", "a", "b"].map(branch), remoteBranches: ["origin/a"].map(branch) } as unknown as RepoInfo;
  const [a, b, main, remote] = ["refs/heads/a", "refs/heads/b", "refs/heads/main", "refs/remotes/origin/a"];

  it("hides and shows", () => {
    const hidden = hideRefs(ALL_BRANCHES, [a, remote]);
    expect(hidden).toEqual({ only: [], hidden: [a, remote] });
    expect([a, b, main, remote].map((r) => isShown(hidden, r))).toEqual([false, true, true, false]);
    expect(hideRefs(hidden, [a, b]).hidden).toEqual([a, remote, b]);
    expect(isFiltering(showRefs(hidden, [a, remote]))).toBe(false);
  });

  it("adds to and takes from the only ones shown", () => {
    const only = { only: [a], hidden: [] };
    expect([a, b].map((r) => isShown(only, r))).toEqual([true, false]);
    expect(showRefs(only, [b, a]).only).toEqual([a, b]);
    expect(hideRefs({ only: [a, b], hidden: [] }, [a])).toEqual({ only: [b], hidden: [] });
  });

  it("never hides the only one shown, which would bring back all the others", () => {
    const only = { only: [a], hidden: [] };
    expect([a, b].map((r) => canHide(only, r))).toEqual([false, true]);
    expect(hideRefs(only, [a])).toEqual(only);
    expect(canHide({ only: [a, remote], hidden: [] }, a)).toBe(true);
    expect(canHide({ only: [], hidden: [a] }, b)).toBe(true);
  });

  it("forgets branches that no longer exist", () => {
    expect(activeFilter({ only: [], hidden: ["refs/heads/gone", a] }, info)).toEqual({ only: [], hidden: [a] });
    expect(activeFilter({ only: ["refs/heads/gone"], hidden: [b] }, info)).toEqual({ only: [], hidden: [b] });
    expect(activeFilter({ only: [remote], hidden: [b] }, info)).toEqual({ only: [remote], hidden: [] });
  });
});
