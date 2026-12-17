// What can be dropped where in the graph, and what it would do. No dropping runs
// anything: it opens a menu with these choices, and the same ones are in the menus.

import type { BranchInfo, RepoInfo, RepoState, Worktree } from "./api";
import { commitOf, History } from "./history";
import type { Key } from "./i18n";
import type { RequestPage } from "./forge";

/** What is dragged, or where it is dropped: a branch by its full name, or a commit. */
export type Thing = { kind: "branch"; ref: string } | { kind: "commit"; id: string };

/** Why something can't be done, as a text to translate. */
export interface Why {
  key: Key;
  params?: Record<string, string | number>;
}

export type Choice =
  /** `from` is a full ref; `into` the name of a local branch, which `switchTo` is if it isn't the current one. */
  | { action: "merge"; from: string; into: string; switchTo: string | null; off: Why | null }
  | { action: "rebase"; branch: string; onto: string; switchTo: string | null; off: Why | null }
  | { action: "request"; branch: BranchInfo; page: RequestPage | null; into: string; off: Why | null }
  | { action: "cherryPick"; id: string; into: string; off: Why | null }
  /** `from` is where the branch is now. */
  | { action: "move"; branch: string; from: string; to: string; current: boolean; off: Why | null };

export interface Drop {
  choices: Choice[];
  /** Why nothing of it can be done. */
  off: Why | null;
}

/** What the repository is like now. */
export interface Facts {
  info: RepoInfo;
  state: RepoState;
  /** There are changes that aren't committed, untracked files included. */
  dirty: boolean;
  log: History | null;
  /** The branches in use in other worktrees. */
  used: Map<string, Pick<Worktree, "path">>;
  /** A pull request of `b` into `into`, as `requestInto` in pulls.ts. */
  request: (b: BranchInfo, into: { name: string; remote: boolean }) => { page: RequestPage | null; why: "notPushed" | "notThere" | "same" | null } | null;
}

const LOCAL = "refs/heads/";
const REMOTE = "refs/remotes/";

/** A branch by its full name, and whether it is a remote one. */
export function branchOf(info: RepoInfo, ref: string): { b: BranchInfo; remote: boolean } | null {
  const remote = ref.startsWith(REMOTE);
  const name = ref.slice(remote ? REMOTE.length : LOCAL.length);
  if (!remote && !ref.startsWith(LOCAL)) return null;
  const b = (remote ? info.remoteBranches : info.localBranches).find((x) => x.name === name);
  return b ? { b, remote } : null;
}

const folder = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;

/** Whether `id` is `from` or one of its ancestors, as far as the history on screen tells. Undefined if it can't tell. */
export function reaches(log: History | null, from: string | null, id: string): boolean | undefined {
  if (!log || !from) return undefined;
  const goal = log.index.get(id);
  const start = log.index.get(from);
  if (goal === undefined || start === undefined) return undefined;
  // Parents come after their children: nothing below the goal can lead to it.
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const at = stack.pop()!;
    if (at === id) return true;
    if (seen.has(at)) continue;
    seen.add(at);
    for (const p of commitOf(log, at)?.parents ?? []) if ((log.index.get(p) ?? Infinity) <= goal) stack.push(p);
  }
  return false;
}

const busyState = (state: RepoState): Why | null => (state === "clean" ? null : { key: "drag.midOperation" });

/** One branch dropped on another. */
function onBranch(f: Facts, from: { b: BranchInfo; remote: boolean }, ref: string, into: { b: BranchInfo; remote: boolean }, intoRef: string): Drop {
  const { info } = f;
  if (ref === intoRef) return { choices: [], off: { key: "drag.itself" } };
  if (from.b.target === into.b.target) return { choices: [], off: { key: "drag.sameCommit", params: { from: from.b.name, into: into.b.name } } };
  const state = busyState(f.state);
  // Git would carry the changes to the other branch, and then the merge or rebase could refuse
  // because of them, leaving the user on that branch.
  const usedBy = (name: string): Why | null => {
    const w = f.used.get(name);
    if (w) return { key: "drag.usedElsewhere", params: { branch: name, folder: folder(w.path) } };
    return f.dirty ? { key: "drag.switchDirty", params: { branch: name } } : null;
  };
  const choices: Choice[] = [];
  if (!into.remote) {
    const current = info.head === into.b.name;
    choices.push({ action: "merge", from: ref, into: into.b.name, switchTo: current ? null : into.b.name, off: state ?? (current ? null : usedBy(into.b.name)) });
  }
  if (!from.remote) {
    const current = info.head === from.b.name;
    choices.push({ action: "rebase", branch: from.b.name, onto: intoRef, switchTo: current ? null : from.b.name, off: state ?? (current ? null : usedBy(from.b.name)) });
    const request = f.request(from.b, { name: into.b.name, remote: into.remote });
    if (request) {
      const why: Why | null =
        request.why === "notPushed" ? { key: "drag.notPushed", params: { branch: from.b.name } }
        : request.why === "notThere" ? { key: "drag.notThere", params: { branch: into.b.name } }
        : request.why === "same" ? { key: "drag.requestSame" }
        : null;
      choices.push({ action: "request", branch: from.b, page: request.page, into: into.b.name, off: why });
    }
  }
  if (choices.length === 0) return { choices, off: { key: "drag.remoteOnRemote" } };
  return { choices, off: choices.every((c) => c.off) ? choices[0].off : null };
}

/** What dropping `what` on `on` would offer. */
export function dropOf(f: Facts, what: Thing, on: Thing): Drop {
  const { info } = f;
  const none = (key: Key, params?: Why["params"]): Drop => ({ choices: [], off: { key, params } });
  if (what.kind === "branch") {
    const from = branchOf(info, what.ref);
    if (!from) return none("drag.gone");
    if (on.kind === "branch") {
      const into = branchOf(info, on.ref);
      return into ? onBranch(f, from, what.ref, into, on.ref) : none("drag.gone");
    }
    if (from.remote) return none("drag.moveRemote");
    if (from.b.target === on.id) return none("drag.itself");
    const current = info.head === from.b.name;
    const w = current ? undefined : f.used.get(from.b.name);
    const off: Why | null = busyState(f.state) ?? (w ? { key: "drag.usedElsewhere", params: { branch: from.b.name, folder: folder(w.path) } } : null);
    return { choices: [{ action: "move", branch: from.b.name, from: from.b.target, to: on.id, current, off }], off };
  }
  // A commit goes to the current branch: its label, or the row of its last commit.
  const head = info.head;
  const onHead = on.kind === "branch" ? on.ref === `${LOCAL}${head}` : on.id === info.headTarget;
  if (on.kind === "commit" && on.id === what.id) return none("drag.itself");
  if (!head || !onHead) return none(head ? "drag.onlyCurrent" : "drag.noBranch", { branch: head ?? "" });
  const c = commitOf(f.log, what.id);
  const off: Why | null =
    busyState(f.state) ??
    (what.id === info.headTarget || reaches(f.log, info.headTarget, what.id) ? { key: "drag.alreadyIn", params: { branch: head } }
    : (c?.parents.length ?? 1) > 1 ? { key: "drag.pickMerge" }
    : null);
  return { choices: [{ action: "cherryPick", id: what.id, into: head, off }], off };
}

/** Whether something can be dropped there, for highlighting it. */
export const canDrop = (f: Facts, what: Thing, on: Thing) => dropOf(f, what, on).off === null;

export const sameThing = (a: Thing | null, b: Thing | null) =>
  !!a && !!b && (a.kind === "branch" ? b.kind === "branch" && a.ref === b.ref : b.kind === "commit" && a.id === b.id);

/** While something is dragged: what, and where it can go, for highlighting it. */
export interface Dragging {
  what: Thing;
  can: (on: Thing) => boolean;
}

/** The classes of something that can be dragged or dropped on. */
export function dragClass(d: Dragging | null, it: Thing, highlight = true): string {
  if (!d) return "";
  if (sameThing(d.what, it)) return " dragged";
  return highlight && d.can(it) ? " drop-ok" : "";
}
