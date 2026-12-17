import { CompareMode, RepoInfo } from "./api";

/** Both sides are commits or full ref names, so that a tag and a branch can share a name. */
export interface CompareTarget {
  from: string;
  to: string;
  mode: CompareMode;
}

export const branchRef = (name: string, remote: boolean) => `refs/${remote ? "remotes" : "heads"}/${name}`;
export const tagRef = (name: string) => `refs/tags/${name}`;

/** How to call one side: the name of its branch or tag, or the start of its SHA. */
export const refName = (ref: string) => (ref.startsWith("refs/") ? ref.replace(/^refs\/(heads|remotes|tags)\//, "") : ref.slice(0, 7));

/** What HEAD is, as a side. Null before the first commit. */
export const headRef = (info: Pick<RepoInfo, "head" | "headTarget">) => (info.headTarget && info.head ? branchRef(info.head, false) : info.headTarget);

/** Changes when the side moves to another commit, or is gone. */
export function tip(info: Pick<RepoInfo, "localBranches" | "remoteBranches" | "tags">, ref: string): string {
  const branch = (list: RepoInfo["localBranches"], remote: boolean) => list.find((b) => branchRef(b.name, remote) === ref)?.target;
  return branch(info.localBranches, false) ?? branch(info.remoteBranches, true) ?? (info.tags.some((t) => tagRef(t) === ref) ? "tag" : "");
}

/** Two commits in the order they were made, from the history, which is newest first. */
export function olderFirst(commits: { id: string }[], a: string, b: string): [from: string, to: string] {
  const at = (id: string) => commits.findIndex((c) => c.id === id);
  return at(a) > at(b) ? [a, b] : [b, a];
}
