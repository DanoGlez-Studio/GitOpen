// What the interface works out about pull requests, apart from how it shows them.

import type { BranchInfo, PullRequest, RepoInfo } from "./api";
import { Hosts, remotePage, RequestPage, requestFor, Service } from "./forge";

export type PullFilter = "all" | "mine" | "review";

export const filterPulls = (pulls: PullRequest[], filter: PullFilter) =>
  filter === "all" ? pulls : pulls.filter((p) => (filter === "mine" ? p.mine : p.forMe));

export type PullMark = "failing" | "draft" | "approved" | "open";

/** The one thing worth saying about it in a small mark. What is broken goes first. */
export function pullMark({ checks, draft, review }: PullRequest): PullMark {
  if (checks === "failing") return "failing";
  if (draft) return "draft";
  return review === "approved" ? "approved" : "open";
}

/** "#12", or "!12" in GitLab. */
export const pullRef = (service: Service, number: number) => `${service === "gitlab" ? "!" : "#"}${number}`;

const same = (a: string | null, b: string | null) => a !== null && b !== null && a.toLowerCase() === b.toLowerCase();

/** The repository of each remote, if it is in this server. */
const reposOf = (info: RepoInfo, host: string, hosts: Hosts) =>
  info.remoteUrls.map((url) => {
    const page = remotePage(url, hosts);
    return page?.host === host ? page.repo : null;
  });

/** Whether a branch of a remote, such as "origin/fix", is the one of a pull request. */
const isHeadOf = (p: PullRequest, name: string, info: RepoInfo, repos: (string | null)[]) =>
  info.remotes.some((remote, i) => name === `${remote}/${p.branch}` && same(repos[i], p.headRepo));

/** The same for a local branch, by what it follows. */
function follows(p: PullRequest, b: BranchInfo, info: RepoInfo, repos: (string | null)[], host: string, hosts: Hosts): boolean {
  const { link } = b;
  if (link) {
    if (new RegExp(`^refs/(pull|merge-requests)/${p.number}/head$`).test(link.branch)) return true;
    const page = remotePage(link.remote, hosts);
    return page?.host === host && same(page.repo, p.headRepo) && link.branch === p.branch;
  }
  if (b.upstream) return isHeadOf(p, b.upstream, info, repos);
  return !p.fork && b.name === p.branch && b.target === p.headSha;
}

/**
 * How to call here the branch of a pull request: the one that already follows it, or
 * its own name. If that is taken, or it comes from somebody's repository, a name that
 * can't be taken for one of the user's, such as "main", nor for one of a remote.
 */
export function checkoutName(p: PullRequest, info: RepoInfo, host: string, hosts: Hosts): string {
  const repos = reposOf(info, host, hosts);
  const another = `pr-${p.number}/${p.branch}`;
  // One of another name that only follows it, such as "feature" started on "develop", is
  // the user's own work: as the branch of the pull request, it would be pushed there.
  const here = info.localBranches.filter((b) => (b.link || b.name === p.branch || b.name === another) && follows(p, b, info, repos, host, hosts));
  if (here.length > 0) return (here.find((b) => b.isHead) ?? here.find((b) => b.name === p.branch) ?? here[0]).name;
  const taken = info.localBranches.find((b) => b.name === p.branch);
  const known = !p.fork || repos.some((repo) => same(repo, p.headRepo));
  // One that has never been pushed is the same one, if it is of this repository.
  if (known && (!taken || (!p.fork && !taken.upstream && !taken.link))) return p.branch;
  return another;
}

/** The remote that has the pull requests, to bring their commits from. */
export function remoteOf(info: RepoInfo, home: { host: string; repo: string }, hosts: Hosts): string | null {
  return info.remotes[reposOf(info, home.host, hosts).findIndex((repo) => same(repo, home.repo))] ?? null;
}

/** Where a branch pushes to, as text: "origin/fix", or "grace/engine:fix" for a repository that isn't a remote. */
export function pushTarget({ upstream, link }: Pick<BranchInfo, "upstream" | "link">, hosts: Hosts): string | null {
  return link ? `${remotePage(link.remote, hosts)?.repo ?? link.remote}:${link.branch}` : upstream;
}

/** The open pull request of each branch, by "local:name" or "remote:origin/name". */
export function pullsByBranch(pulls: PullRequest[], info: RepoInfo, host: string, hosts: Hosts): Map<string, PullRequest> {
  const out = new Map<string, PullRequest>();
  if (pulls.length === 0) return out;
  const repos = reposOf(info, host, hosts);
  for (const { name } of info.remoteBranches) {
    const pull = pulls.find((p) => isHeadOf(p, name, info, repos));
    if (pull) out.set(`remote:${name}`, pull);
  }
  for (const b of info.localBranches) {
    const pull = pulls.find((p) => follows(p, b, info, repos, host, hosts));
    if (pull) out.set(`local:${b.name}`, pull);
  }
  return out;
}

/** The remote of a branch's name, such as "origin" for "origin/team/fix": the longest that fits. */
const remoteIn = (remotes: string[], name: string) => remotes.filter((r) => name.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];

/**
 * A pull request of `b` into another branch, local or remote: the page, and why it can't
 * be made from here if it can't. Null if the branch can't be proposed at all.
 */
export function requestInto(info: RepoInfo, b: BranchInfo, into: { name: string; remote: boolean }, hosts: Hosts): { page: RequestPage | null; why: "notPushed" | "notThere" | "same" | null } | null {
  // Without a web page, there is nowhere to propose it.
  const base = b.link ? null : requestFor(info, b.name, b.upstream, hosts, "");
  if (!base) return null;
  const local = into.remote ? null : info.localBranches.find((x) => x.name === into.name);
  const full = into.remote ? into.name : local?.upstream ?? null;
  const remote = full ? remoteIn(info.remotes, full) : undefined;
  const there = remote ? remotePage(info.remoteUrls[info.remotes.indexOf(remote)], hosts) : null;
  if (!full || !remote || !there || there.host !== base.to.host || !same(there.repo, base.to.repo)) return { page: null, why: "notThere" };
  const target = full.slice(remote.length + 1);
  if (base.from.repo === base.to.repo && base.branch === target) return { page: null, why: "same" };
  return { page: requestFor(info, b.name, b.upstream, hosts, target), why: !b.upstream && !b.isHead ? "notPushed" : null };
}

/** The branches a request could go into, as far as it is known here. */
export function targetsFor(info: RepoInfo, { from, branch, to }: RequestPage, hosts: Hosts): string[] {
  const at = info.remoteUrls.findIndex((url) => {
    const page = remotePage(url, hosts);
    return page?.host === to.host && same(page.repo, to.repo);
  });
  if (at < 0) return [];
  const start = `${info.remotes[at]}/`;
  const names = info.remoteBranches.filter((b) => b.name.startsWith(start)).map((b) => b.name.slice(start.length));
  return from.repo === to.repo ? names.filter((name) => name !== branch) : names;
}
