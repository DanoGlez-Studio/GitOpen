// The web side of a remote: which service hosts it, and the address of its pages.

export type Service = "github" | "gitlab" | "bitbucket" | "codeberg";

export interface RemotePage {
  host: string;
  /** "owner/name"; GitLab also has groups inside groups. */
  repo: string;
  service: Service;
}

/** Services the user has chosen for their own servers, by domain. */
export type Hosts = Record<string, Service>;

/** Where a remote lives on the web. Null for local folders. The address never carries its user or password. */
export function remotePage(remoteUrl: string, hosts: Hosts = {}): RemotePage | null {
  const url = remoteUrl.trim();
  const m =
    url.match(/^https?:\/\/(?:[^@/]*@)?([^/]+)\/(.+?)(?:\.git)?\/?$/) ??
    url.match(/^ssh:\/\/(?:[^@/]*@)?([^:/]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/) ??
    // git@host:owner/name. Not C:\folder: a host has more than one letter.
    url.match(/^(?:[^@/:]+@)?([^:/\\]{2,}):(?!\/\/)(.+?)(?:\.git)?\/?$/);
  if (!m) return null;
  const host = m[1].toLowerCase();
  const name = host.replace(/:\d+$/, "");
  const guess: Service = name.includes("gitlab") ? "gitlab" : name.includes("bitbucket") ? "bitbucket" : name === "codeberg.org" || name.includes("gitea") || name.includes("forgejo") ? "codeberg" : "github";
  return { host, repo: m[2].replace(/^\/+/, ""), service: hosts[name] ?? guess };
}

const base = (p: RemotePage) => `https://${p.host}/${p.repo.split("/").map(encodeURIComponent).join("/")}`;
/** A branch inside a path: its "/" stay. */
const inPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

/** The web page of a commit. */
export function commitWebUrl(remoteUrl: string, sha: string, hosts?: Hosts): string | null {
  const page = remotePage(remoteUrl, hosts);
  if (!page) return null;
  const path = { github: "commit", codeberg: "commit", gitlab: "-/commit", bitbucket: "commits" }[page.service];
  return `${base(page)}/${path}/${sha}`;
}

export interface NewPullRequest {
  /** Where the branch is pushed. */
  from: RemotePage;
  branch: string;
  /** Where it should be merged: the same repository, or the one it was forked from. */
  to: RemotePage;
  /** Null to let the website choose its main branch. */
  target: string | null;
}

/** The page to create a pull request with the branches already chosen. */
export function newPullRequestUrl({ from, branch, to, target }: NewPullRequest): string {
  const fork = from.repo !== to.repo;
  const owner = from.repo.split("/")[0];
  switch (to.service) {
    case "github": {
      const head = fork ? `${encodeURIComponent(owner)}:${inPath(branch)}` : inPath(branch);
      return `${base(to)}/compare/${target ? `${inPath(target)}...` : ""}${head}?expand=1`;
    }
    case "codeberg": {
      const head = fork ? `${encodeURIComponent(from.repo)}:${inPath(branch)}` : inPath(branch);
      return `${base(to)}/compare/${target ? `${inPath(target)}...` : ""}${head}`;
    }
    case "gitlab": {
      // GitLab takes the request from the fork, and offers the original project as its target.
      const q = new URLSearchParams({ "merge_request[source_branch]": branch });
      if (target) q.set("merge_request[target_branch]", target);
      return `${base(from)}/-/merge_requests/new?${q}`;
    }
    case "bitbucket": {
      const q = new URLSearchParams({ source: fork ? `${from.repo}::${branch}` : branch });
      if (target) q.set("dest", fork ? `${to.repo}::${target}` : target);
      return `${base(from)}/pull-requests/new?${q}`;
    }
  }
}

interface Remotes {
  remotes: string[];
  remoteUrls: string[];
  remoteHeads: (string | null)[];
}

export interface RequestPage {
  url: string;
  /** Where it would be merged. */
  service: Service;
  target: string | null;
}

/**
 * The page to propose a branch, or null if its remote has none or it is the main
 * branch itself. `upstream` is the branch it tracks, such as "origin/feature".
 * With a remote called "upstream", the repository is a fork of that one.
 */
export function requestFor(info: Remotes, branch: string, upstream: string | null, hosts?: Hosts): RequestPage | null {
  const tracked = upstream ? info.remotes.filter((r) => upstream.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0] : undefined;
  const at = (name: string | undefined) => {
    const i = name === undefined ? -1 : info.remotes.indexOf(name);
    const page = i < 0 ? null : remotePage(info.remoteUrls[i], hosts);
    return page && { page, head: info.remoteHeads[i] };
  };
  const from = at(tracked ?? (info.remotes.includes("origin") ? "origin" : info.remotes[0]));
  if (!from) return null;
  const original = at("upstream");
  const to = original && original.page.host === from.page.host && original.page.repo !== from.page.repo ? original : from;
  const target = to.head ?? null;
  const name = tracked ? upstream!.slice(tracked.length + 1) : branch;
  if (to === from && name === target) return null;
  return { url: newPullRequestUrl({ from: from.page, branch: name, to: to.page, target }), service: to.page.service, target };
}
