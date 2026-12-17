import { describe, expect, it } from "vitest";
import { BranchInfo, RepoInfo, Worktree } from "./api";
import { firstFew, freeBranches, inTurn, isFolderName, joinPath, proposeFolder, RepoTab, settleTabs, splitPath, tabLabel, usedElsewhere, withBranches } from "./worktrees";

const tree = (over: Partial<Worktree>): Worktree => ({
  id: "/app/.git", path: "/app", main: false, current: false, bare: false, branch: null, head: "abcdef0123", locked: null, missing: false, changes: 0, state: "clean", ...over,
});
const branch = (name: string, isHead = false): BranchInfo => ({ name, target: "", isHead, upstream: null, ahead: 0, behind: 0 });

describe("paths", () => {
  it.each([
    ["/code/app", "/code", "app"],
    ["/app/", "/", "app"],
    ["C:/code/app", "C:/code", "app"],
    ["C:\\code\\mi app", "C:\\code", "mi app"],
    ["C:\\app", "C:\\", "app"],
    ["//server/share/app", "//server/share", "app"],
  ])("%s", (path, parent, name) => {
    expect(splitPath(path)).toEqual([parent, name]);
    expect(joinPath(parent, name)).toBe(path.replace(/\/$/, ""));
  });
});

describe("proposeFolder", () => {
  const propose = (name: string, taken: string[] = []) => proposeFolder("app", name, "/code", taken);

  it("gives a name that every system takes", () => {
    expect(propose("feat/login")).toBe("app-feat-login");
    expect(propose('a<b>c:"d"|e?*\\f')).toBe("app-a-b-c-d-e-f");
    expect(propose("año/árbol 🌳")).toBe("app-año-árbol-🌳");
    expect(propose("v1...")).toBe("app-v1");
    expect(propose("")).toBe("app");
    expect(proposeFolder("", "con", "/code", [])).toBe("con");
  });

  it("is never too long, nor cuts an emoji in two", () => {
    const name = propose("🌳".repeat(200));
    expect([...name]).toHaveLength(100);
    expect(name.endsWith("🌳")).toBe(true);
  });

  it("avoids the ones there are, whatever their capitals", () => {
    expect(propose("x", ["/code/app-x", "/other/app-x-2"])).toBe("app-x-2");
    expect(propose("x", ["/code/App-X", "/code/app-x-2"])).toBe("app-x-3");
    expect(proposeFolder("app", "x", "C:\\code", ["C:/code/app-x"])).toBe("app-x-2");
  });

  it("knows a name from a path", () => {
    expect(["app", "a b", ".app", "..", "a/b", "a\\b"].map(isFolderName)).toEqual([true, true, true, false, false, false]);
  });
});

describe("branches", () => {
  const trees = [tree({ main: true, current: true, branch: "main" }), tree({ id: "w", path: "/w", branch: "feature" }), tree({ id: "d" })];

  it("finds the ones in use in the others", () => {
    expect([...usedElsewhere(trees).keys()]).toEqual(["feature"]);
    expect(usedElsewhere([tree({ main: true, bare: true, branch: "main" })]).size).toBe(0);
  });

  it("offers the ones that are free", () => {
    const info = {
      localBranches: [branch("main", true), branch("feature"), branch("free")],
      remoteBranches: [branch("origin/main"), branch("origin/feat/new"), branch("origin/free")],
    } as RepoInfo;
    const free = freeBranches(info, trees);
    expect(free.local.map((b) => b.name)).toEqual(["free"]);
    expect(free.remote.map((b) => b.name)).toEqual(["origin/feat/new"]);
  });
});

describe("tabs", () => {
  const main: RepoTab = { path: "/app", name: "app", id: "g", common: "g", branch: "main" };
  const linked: RepoTab = { path: "/app-x", name: "app-x", id: "g/w/x", common: "g", worktreeOf: "app", branch: "x" };
  const other: RepoTab = { path: "/b/app", name: "app", id: "h", common: "h", branch: "main" };

  it("adds the branch only to tell worktrees apart", () => {
    expect(tabLabel(main, [main, other])).toEqual({ name: "app" });
    expect(tabLabel(main, [main, linked])).toEqual({ name: "app", branch: "main" });
    expect(tabLabel(linked, [linked])).toEqual({ name: "app", branch: "x" });
    // Until it is read, and the ones saved by older versions.
    expect(tabLabel({ path: "/old", name: "old" }, [{ path: "/old", name: "old" }, { path: "/2", name: "2" }])).toEqual({ name: "old" });
  });

  it("keeps one tab for each repository, at the path that works", () => {
    const { branch: _, ...read } = { ...linked, path: "/moved/x", name: "x" };
    // Moved in a terminal, with its old tab still open.
    const tabs = [main, linked, other, { path: "/moved/x", name: "x" }];
    expect(settleTabs(tabs, "/moved/x", read)).toEqual([main, { ...read, branch: "x" }, other]);
    // Opened on a subfolder, alone and with its own tab.
    const { branch: __, ...app } = main;
    expect(settleTabs([{ path: "/app/src", name: "src" }, other], "/app/src", app)).toEqual([{ ...app, branch: undefined }, other]);
    expect(settleTabs([other, main, { path: "/app/src", name: "src" }], "/app/src", app)).toEqual([other, main]);
    // Nothing new, or closed meanwhile.
    expect(settleTabs(tabs, "/app", app)).toBe(tabs);
    expect(settleTabs([other], "/app", app)).toEqual([other]);
  });

  it("follows the branches of the others", () => {
    const tabs = [main, linked, other];
    expect(withBranches(tabs, [tree({ id: "g", branch: "main" }), tree({ id: "g/w/x", branch: "x" })])).toBe(tabs);
    const moved = withBranches(tabs, [tree({ id: "g", branch: "dev" }), tree({ id: "g/w/x" })]);
    expect(moved.map((x) => x.branch)).toEqual(["dev", "abcdef0", "main"]);
  });
});

it("reads one at a time, and skips what nobody waits for any more", async () => {
  const log: string[] = [];
  const read = (name: string) => async () => {
    log.push(`${name} starts`);
    await new Promise((r) => setTimeout(r, 5));
    log.push(`${name} ends`);
    if (name === "a") throw new Error(name);
    return name;
  };
  let wanted = true;
  const all = [inTurn(() => true, read("a")).catch(() => "failed"), inTurn(() => wanted, read("b")), inTurn(() => true, read("c"))];
  wanted = false;
  expect(await Promise.all(all)).toEqual(["failed", null, "c"]);
  expect(log).toEqual(["a starts", "a ends", "c starts", "c ends"]);
});

it("names only the first few", () => {
  expect(firstFew(["a", "b"], 2)).toEqual({ names: "a, b", rest: 0 });
  expect(firstFew(["a", "b", "c"], 2)).toEqual({ names: "a, b, c", rest: 0 }); // "and 1 more" would be as long
  expect(firstFew(["a", "b", "c", "d"], 2)).toEqual({ names: "a, b", rest: 2 });
  expect(firstFew(["a", "b", "c"], 2, 250)).toEqual({ names: "a, b", rest: 248 });
});
