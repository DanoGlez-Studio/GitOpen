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

/** Not `in` nor `[]`: "constructor" is a possible name too. */
const has = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);

/** Hosts that only serve git, when the usual port is closed. */
const ALIASES: Record<string, string> = { "ssh.github.com": "github.com", "altssh.gitlab.com": "gitlab.com" };

/** Where a remote lives on the web. Null for local folders. The address never carries its user or password. */
export function remotePage(remoteUrl: string, hosts: Hosts = {}): RemotePage | null {
  const url = remoteUrl.trim();
  const m =
    url.match(/^https?:\/\/(?:[^@/]*@)?([^/]+)\/(.+?)(?:\.git)?\/?$/) ??
    url.match(/^ssh:\/\/(?:[^@/]*@)?([^:/]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/) ??
    // git@host:owner/name. Not C:\folder: a host has more than one letter.
    url.match(/^(?:[^@/:]+@)?([^:/\\]{2,}):(?!\/\/)(.+?)(?:\.git)?\/?$/);
  if (!m) return null;
  let host = m[1].toLowerCase();
  const name = host.replace(/:\d+$/, "");
  if (has(ALIASES, name)) host = ALIASES[name];
  const guess: Service = name.includes("gitlab") ? "gitlab" : name.includes("bitbucket") ? "bitbucket" : name === "codeberg.org" || name.includes("gitea") || name.includes("forgejo") ? "codeberg" : "github";
  return { host, repo: m[2].replace(/^\/+/, ""), service: has(hosts, name) ? hosts[name] : guess };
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

/**
 * Where the pull requests of a repository are: in the one it was forked from, if
 * there is a remote called "upstream". Null without a web page.
 */
export function requestsHome(info: Remotes, hosts?: Hosts): RemotePage | null {
  const at = (name: string | undefined) => (name === undefined ? null : remotePage(info.remoteUrls[info.remotes.indexOf(name)] ?? "", hosts));
  const own = at(info.remotes.includes("origin") ? "origin" : info.remotes[0]);
  const original = info.remotes.includes("upstream") ? at("upstream") : null;
  return original && (!own || original.host === own.host) ? original : own;
}

/**
 * Whether `gh` or `glab` can be run for this server without asking. Their token
 * may travel to it, so for a server of one's own the user says yes first, by
 * choosing its service.
 */
export function isTrusted({ host }: RemotePage, hosts: Hosts): boolean {
  const name = host.replace(/:\d+$/, "");
  return name === "github.com" || name === "gitlab.com" || name.endsWith(".ghe.com") || has(hosts, name);
}

export interface RequestPage {
  url: string;
  /** The repository and the name there of the branch to propose. */
  from: RemotePage;
  branch: string;
  to: RemotePage;
  /** Where it would be merged. */
  service: Service;
  target: string | null;
}

/**
 * The page to propose a branch, or null if its remote has none or it is the main
 * branch itself. `upstream` is the branch it tracks, such as "origin/feature".
 * With a remote called "upstream", the repository is a fork of that one. `into` is the
 * branch there to propose it to, if it isn't the main one.
 */
export function requestFor(info: Remotes, branch: string, upstream: string | null, hosts?: Hosts, into?: string): RequestPage | null {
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
  const target = into ?? to.head ?? null;
  const name = tracked ? upstream!.slice(tracked.length + 1) : branch;
  if (to === from && name === target) return null;
  return { url: newPullRequestUrl({ from: from.page, branch: name, to: to.page, target }), from: from.page, branch: name, to: to.page, service: to.page.service, target };
}
