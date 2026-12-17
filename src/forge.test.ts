import { describe, expect, it } from "vitest";
import { commitWebUrl, isTrusted, newPullRequestUrl, remotePage, requestFor, requestsHome } from "./forge";

describe("remotePage", () => {
  it.each([
    ["https://github.com/ada/engine.git", "github.com", "ada/engine", "github"],
    ["https://ada:secret@github.com/ada/engine", "github.com", "ada/engine", "github"],
    ["git@github.com:ada/engine.git", "github.com", "ada/engine", "github"],
    ["github.com:ada/engine", "github.com", "ada/engine", "github"],
    ["ssh://git@gitlab.example.com:2222/group/sub/engine.git", "gitlab.example.com", "group/sub/engine", "gitlab"],
    ["https://git.example.com:8443/ada/engine/", "git.example.com:8443", "ada/engine", "codeberg"],
    ["ssh://git@ssh.github.com:443/ada/engine.git", "github.com", "ada/engine", "github"],
    ["git@bitbucket.org:ada/engine.git", "bitbucket.org", "ada/engine", "bitbucket"],
    ["https://codeberg.org/ada/engine", "codeberg.org", "ada/engine", "codeberg"],
  ])("%s", (url, host, repo, service) => expect(remotePage(url, { "git.example.com": "codeberg" })).toEqual({ host, repo, service }));

  it.each(["/srv/git/engine.git", "../engine", "C:\\code\\engine", "file:///srv/engine", ""])("%s has no page", (url) => expect(remotePage(url)).toBeNull());
});

it("never puts credentials in an address", () => {
  expect(commitWebUrl("https://ada:secret@github.com/ada/engine.git", "abc")).toBe("https://github.com/ada/engine/commit/abc");
});

describe("newPullRequestUrl", () => {
  const page = (url: string) => remotePage(url)!;
  const branch = "feat/año #1";

  it("opens it in the same repository", () => {
    const url = (remote: string, target: string | null = "main") => newPullRequestUrl({ from: page(remote), to: page(remote), branch, target });
    expect(url("git@github.com:ada/engine.git")).toBe("https://github.com/ada/engine/compare/main...feat/a%C3%B1o%20%231?expand=1");
    expect(url("git@github.com:ada/engine.git", null)).toBe("https://github.com/ada/engine/compare/feat/a%C3%B1o%20%231?expand=1");
    expect(url("https://codeberg.org/ada/engine")).toBe("https://codeberg.org/ada/engine/compare/main...feat/a%C3%B1o%20%231");
    expect(url("https://gitlab.com/g/s/engine")).toBe("https://gitlab.com/g/s/engine/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fa%C3%B1o+%231&merge_request%5Btarget_branch%5D=main");
    expect(url("git@bitbucket.org:ada/engine.git")).toBe("https://bitbucket.org/ada/engine/pull-requests/new?source=feat%2Fa%C3%B1o+%231&dest=main");
  });

  it("opens it from a fork to the original", () => {
    const url = (host: string) => newPullRequestUrl({ from: page(`https://${host}/me/engine`), to: page(`https://${host}/ada/engine`), branch: "fix", target: "main" });
    expect(url("github.com")).toBe("https://github.com/ada/engine/compare/main...me:fix?expand=1");
    expect(url("codeberg.org")).toBe("https://codeberg.org/ada/engine/compare/main...me%2Fengine:fix");
    expect(url("gitlab.com")).toContain("https://gitlab.com/me/engine/-/merge_requests/new?");
    expect(url("bitbucket.org")).toBe("https://bitbucket.org/me/engine/pull-requests/new?source=me%2Fengine%3A%3Afix&dest=ada%2Fengine%3A%3Amain");
  });
});

describe("requestFor", () => {
  const info = { remotes: ["origin"], remoteUrls: ["git@github.com:ada/engine.git"], remoteHeads: ["main"] };
  const fork = { remotes: ["origin", "upstream"], remoteUrls: ["git@github.com:me/engine.git", "https://github.com/ada/engine"], remoteHeads: ["main", "develop"] };

  it("proposes a branch to the main one", () => {
    expect(requestFor(info, "fix", null)).toMatchObject({ url: "https://github.com/ada/engine/compare/main...fix?expand=1", service: "github", target: "main" });
    // The remote name of the branch, not the local one.
    expect(requestFor(info, "mine", "origin/team/fix")?.url).toContain("main...team/fix?");
  });
  it("has nothing to propose for the main branch, or without a web page", () => {
    expect(requestFor(info, "main", "origin/main")).toBeNull();
    expect(requestFor({ remotes: ["origin"], remoteUrls: ["/srv/engine.git"], remoteHeads: [null] }, "fix", null)).toBeNull();
    expect(requestFor({ remotes: [], remoteUrls: [], remoteHeads: [] }, "fix", null)).toBeNull();
  });
  it("goes from a fork to the original, its main branch included", () => {
    expect(requestFor(fork, "fix", "origin/fix")?.url).toBe("https://github.com/ada/engine/compare/develop...me:fix?expand=1");
    expect(requestFor(fork, "main", "origin/main")?.url).toBe("https://github.com/ada/engine/compare/develop...me:main?expand=1");
  });
  it("lets the website choose when the main branch isn't known", () => {
    expect(requestFor({ ...info, remoteHeads: [null] }, "fix", null)).toMatchObject({ url: "https://github.com/ada/engine/compare/fix?expand=1", target: null });
  });
  it("uses the service chosen for a server of one's own", () => {
    const own = { remotes: ["origin"], remoteUrls: ["https://git.example.com/ada/engine"], remoteHeads: ["main"] };
    expect(requestFor(own, "fix", null, { "git.example.com": "gitlab" })?.service).toBe("gitlab");
  });
});

describe("requestsHome", () => {
  const home = (remotes: Record<string, string>) => requestsHome({ remotes: Object.keys(remotes), remoteUrls: Object.values(remotes), remoteHeads: [] })?.repo;
  it("is the original of a fork, or the repository itself", () => {
    expect(home({ origin: "git@github.com:me/engine.git", upstream: "https://github.com/ada/engine" })).toBe("ada/engine");
    expect(home({ other: "git@github.com:x/engine.git", origin: "git@github.com:me/engine.git" })).toBe("me/engine");
    expect(home({ mine: "git@github.com:me/engine.git" })).toBe("me/engine");
    // A copy in another service isn't a fork.
    expect(home({ origin: "git@github.com:me/engine.git", upstream: "https://gitlab.com/ada/engine" })).toBe("me/engine");
    expect(home({ origin: "/srv/engine.git", upstream: "https://github.com/ada/engine" })).toBe("ada/engine");
    expect(home({ origin: "/srv/engine.git" })).toBeUndefined();
    expect(home({})).toBeUndefined();
  });
});

it("asks before running gh or glab for a server of one's own", () => {
  const trusted = (url: string) => isTrusted(remotePage(url)!, { "git.example.com": "gitlab" });
  expect(["https://github.com/a/b", "git@gitlab.com:a/b", "https://acme.ghe.com/a/b", "https://git.example.com:8443/a/b"].map(trusted)).toEqual([true, true, true, true]);
  expect(["https://gitlab.example.com/a/b", "https://github.com.example.com/a/b", "https://constructor/a/b"].map(trusted)).toEqual([false, false, false]);
});
