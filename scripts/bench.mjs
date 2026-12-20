// How GitOpen does with a history of 100,000 commits. The numbers are in docs/performance.md.
//
//   node scripts/bench.mjs                     the core and the interface, in a browser
//   node scripts/bench.mjs --app <GitOpen.app> also how the app starts on a Mac (see the document first)
//   --commits 20000   another size
//   --runs 3          how many times to open it; the number given is the one in the middle
//
// It needs Node 22.18 or later. Everything goes to a temporary folder, deleted at the end.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import { channel } from "../e2e/browser.ts";
import { gitEnv, newHome, remove, startServers, tempFolder } from "../e2e/servers.ts";

const { values: options } = parseArgs({ options: { commits: { type: "string", default: "100000" }, runs: { type: "string", default: "5" }, app: { type: "string" } } });
const COMMITS = Number(options.commits);
const RUNS = Number(options.runs);

const results = [];
const note = (what, value) => {
  results.push([what, value]);
  console.log(`${what}: ${value}`);
};
const middle = (all) => all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)];
const ms = (n) => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`);
const mb = (bytes) => `${Math.round(bytes / 1024 / 1024)} MB`;
const several = (all) => `${ms(middle(all))} (${ms(Math.min(...all))} to ${ms(Math.max(...all))})`;
const timed = async (work) => {
  const start = performance.now();
  const value = await work();
  return [performance.now() - start, value];
};

// --- The repository ----------------------------------------------------------

/** Always the same: up to ten branches open at once, merges, tags and 2,000 files. */
async function makeRepo(path, env) {
  const git = (...args) => execFileSync("git", ["-C", path, ...args], { env, encoding: "utf8", maxBuffer: 1 << 28 }).trim();
  mkdirSync(path);
  git("init", "-q");
  let seed = 12345;
  const random = (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const importer = spawn("git", ["-C", path, "fast-import", "--quiet"], { env, stdio: ["pipe", "inherit", "inherit"] });
  const write = async (text) => importer.stdin.write(text) || (await once(importer.stdin, "drain"));
  const words = ["parser", "window", "cache", "login", "theme", "report", "upload", "search", "index", "layout"];
  const heads = [];
  let mark = 0;
  let chunk = "";
  while (mark < COMMITS) {
    mark++;
    const lane = mark === 1 ? 0 : random(10);
    const merge = lane === 0 && mark > 1 ? 1 + heads.slice(1).findIndex((h) => h && random(3) === 0) : 0;
    const from = heads[lane] ?? heads[0];
    const who = random(40);
    const message = `${merge ? "Merge" : "Change"} the ${words[random(10)]} of the ${words[random(10)]} (${mark})`;
    chunk += `commit refs/heads/${lane === 0 ? "main" : `feat/${lane}`}\nmark :${mark}\ncommitter Person ${who} <person${who}@example.com> ${1_500_000_000 + mark * 600} +0000\ndata ${message.length}\n${message}\n`;
    if (from) chunk += `from :${from}\n`;
    if (merge) chunk += `merge :${heads[merge]}\n`;
    const file = random(2000);
    const text = `${words[random(10)]} ${mark}\n`.repeat(1 + random(30));
    chunk += `M 100644 inline src/part${file % 40}/file${file}.txt\ndata ${text.length}\n${text}\n`;
    heads[lane] = mark;
    // The next commit of that branch starts again from main.
    if (merge) heads[merge] = undefined;
    if (mark % 500 === 0) chunk += `reset refs/tags/v${mark / 500}\nfrom :${mark}\n\n`;
    if (mark % 1000 === 0) chunk += `reset refs/remotes/origin/topic-${mark / 1000}\nfrom :${mark}\n\n`;
    if (chunk.length > 1 << 16) {
      await write(chunk);
      chunk = "";
    }
  }
  importer.stdin.end(chunk);
  const [code] = await once(importer, "exit");
  if (code !== 0) throw new Error("git fast-import failed");
  git("repack", "-adq");
  git("reset", "-q", "--hard");
  return git;
}

// --- The interface in a browser, with the core built for release ----------------

/** Runs in the page: when its first commits are on screen, from the moment it started to load. */
const watchFirstRows = () => {
  new MutationObserver((_, me) => {
    if (!document.querySelector("[data-commit]")) return;
    me.disconnect();
    requestAnimationFrame(() => setTimeout(() => (window.firstRows = performance.now())));
  }).observe(document, { childList: true, subtree: true });
};

const memoryOf = (pid) => Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" })) * 1024;

async function openIt(path, firstCommit, git, whole) {
  const servers = await startServers({ release: true });
  const browser = await chromium.launch({ channel });
  const found = {};
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
    const page = await context.newPage();
    await page.addInitScript(watchFirstRows);
    const url = `${servers.url}&repo=${encodeURIComponent(path)}`;
    const memory = process.platform === "win32" ? null : { before: memoryOf(servers.pid) };
    await page.goto(url);
    found.first = await (await page.waitForFunction(() => window.firstRows)).jsonValue();
    await page.getByRole("button", { name: "Refresh the repository" }).and(page.locator(":enabled")).waitFor();
    if (!whole) return found;
    if (memory) memory.opened = memoryOf(servers.pid);

    const session = await context.newCDPSession(page);
    const heap = async () => {
      await session.send("HeapProfiler.collectGarbage");
      return (await session.send("Runtime.getHeapUsage")).usedSize;
    };
    note("Memory of the page (JavaScript) with the first commits", mb(await heap()));

    // The wheel, over rows already loaded and over those that come as they are needed.
    const list = page.getByRole("listbox", { name: "History" });
    await list.hover();
    await page.evaluate(() => {
      window.frames = [];
      const tick = (now) => (window.frames.push(now), (window.ticking = requestAnimationFrame(tick)));
      tick(performance.now());
    });
    for (let i = 0; i < 300; i++) await page.mouse.wheel(0, 400);
    const frames = await page.evaluate(() => (cancelAnimationFrame(window.ticking), window.frames.slice(1).map((t, i) => t - window.frames[i]).slice(1)));
    note("Scrolling: time between frames", `${middle(frames).toFixed(1)} ms in the middle, ${frames.toSorted((a, b) => a - b)[Math.floor(frames.length * 0.99)].toFixed(1)} ms at worst in 99 of 100, ${Math.max(...frames).toFixed(1)} ms the longest of ${frames.length}`);

    const [end] = await timed(async () => {
      await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
      await page.locator(`[data-commit="${firstCommit}"]`).waitFor();
    });
    note("Going to the first commit, which loads the whole history", ms(end));
    note("Memory of the page with the whole history", mb(await heap()));
    if (memory) {
      memory.whole = memoryOf(servers.pid);
      note("Memory of the core", `${mb(memory.before)} without a repository, ${mb(memory.opened)} with the first commits, ${mb(memory.whole)} with the whole history`);
    }

    const search = page.getByRole("textbox", { name: "Search commits" });
    const [typed] = await timed(async () => {
      await search.fill("parser of the window (9");
      await page.locator(".commit-row.hit, .commit-row.dim").first().waitFor();
    });
    note("Quick search, in the whole history", ms(typed));
    await search.fill("");
    await list.evaluate((el) => (el.scrollTop = 0));

    for (const [what, name] of [["with the whole history loaded", "Second"], ["having just opened it", "Third"]]) {
      if (name === "Third") {
        await page.reload();
        await page.waitForFunction(() => window.firstRows);
      }
      const refresh = page.getByRole("button", { name: "Refresh the repository" }).and(page.locator(":enabled"));
      await refresh.waitFor();
      git("commit", "-q", "--allow-empty", "-m", `${name} commit from outside`);
      const [seen] = await timed(async () => {
        await refresh.click();
        await page.getByRole("option", { name: `${name} commit from outside` }).waitFor();
      });
      note(`A new commit, from pressing Refresh to seeing it, ${what}`, ms(seen));
    }

    const query = { message: "", author: "", since: "", until: "", file: "", text: "", regex: false };
    for (const [what, change] of [["by message", { message: "parser of the window" }], ["by author", { author: "Person 7 " }], ["by file", { file: "src/part7/file7.txt" }], ["by a text in the changes", { text: "parser 99" }]]) {
      const { count, first, all } = await page.evaluate(async ({ path, query }) => {
        const { invoke } = window.__TAURI_INTERNALS__;
        const start = performance.now();
        const id = await invoke("search_start", { path, query });
        for (let count = 0, first = null; ; ) {
          const { commits, done } = await invoke("search_next", { id });
          if (commits.length) first ??= performance.now() - start;
          count += commits.length;
          if (done) return { count, first, all: performance.now() - start };
        }
      }, { path, query: { ...query, ...change } });
      note(`Search ${what}`, `first results in ${ms(first ?? all)}, all ${count} in ${ms(all)}`);
    }

    const pages = await page.evaluate(async (path) => {
      const filter = { only: [], hidden: [] };
      const times = [];
      for (let from = 0, refs = null, total = 1; from < total; ) {
        const start = performance.now();
        const page = await window.__TAURI_INTERNALS__.invoke("commit_log", { path, filter, refs, from });
        times.push(performance.now() - start);
        from += page.commits.length;
        ({ refs, total } = page);
      }
      return times;
    }, path);
    note("The whole history, read again in pages of 5,000", `${ms(pages.reduce((a, b) => a + b))}, ${ms(middle(pages))} each page`);
    for (const cmd of ["refs_state", "repo_info", "working_status"]) {
      note(`The command ${cmd}`, ms(await page.evaluate(async ([cmd, path]) => {
        const start = performance.now();
        await window.__TAURI_INTERNALS__.invoke(cmd, { path });
        return performance.now() - start;
      }, [cmd, path])));
    }
    return found;
  } finally {
    await browser.close();
    await servers.stop();
  }
}

// --- The app on a Mac ----------------------------------------------------------

const WINDOW = `
import CoreGraphics
import Foundation
let pid = Int32(CommandLine.arguments[1])!
while true {
  let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
  if all.contains(where: { $0[kCGWindowOwnerPID as String] as? Int32 == pid && $0[kCGWindowLayer as String] as? Int == 0 }) { break }
  usleep(2000)
}
`;

async function startApp(app, path, folder) {
  const id = execFileSync("defaults", ["read", join(app, "Contents/Info"), "CFBundleIdentifier"], { encoding: "utf8" }).trim();
  // With the same one, it would open and change the tabs of whoever runs this.
  if (id === "dev.gitopen.app") throw new Error("Build it with another identifier: see docs/performance.md");
  const running = () => execFileSync("ps", ["-axo", "pid=,comm="], { encoding: "utf8" }).split("\n").map((l) => l.trim().split(/ (.*)/)).filter(([pid]) => pid);
  if (running().some(([, name]) => name.endsWith("MacOS/gitopen"))) throw new Error("Close GitOpen first");
  const watcher = join(folder, "window");
  writeFileSync(`${watcher}.swift`, WINDOW);
  execFileSync("swiftc", ["-O", `${watcher}.swift`, "-o", watcher]);

  for (const [what, args] of [["without a repository", []], ["with the big repository", [path]]]) {
    const windows = [];
    const settled = [];
    let memory;
    for (let i = 0; i < RUNS; i++) {
      const before = new Set(running().map(([pid]) => pid));
      const start = performance.now();
      const child = spawn(join(app, "Contents/MacOS/gitopen"), args, { stdio: "ignore" });
      try {
        await once(spawn(watcher, [String(child.pid)]), "exit");
        windows.push(performance.now() - start);
        // Its WebView runs in processes of the system, started for it.
        const mine = () => running().filter(([pid, name]) => Number(pid) === child.pid || (!before.has(pid) && name.includes("com.apple.WebKit"))).map(([pid]) => pid);
        const stat = (field) => execFileSync("ps", ["-o", `${field}=`, "-p", mine().join()], { encoding: "utf8" }).trim().split("\n");
        const cpu = () => stat("cputime").reduce((sum, t) => sum + t.split(":").reduce((all, n) => all * 60 + Number(n), 0), 0);
        // When it stops working: less than 2% of a core for a second.
        let [quietSince, last] = [performance.now(), cpu()];
        while (performance.now() - quietSince < 1000) {
          await new Promise((next) => setTimeout(next, 50));
          const now = cpu();
          if (now - last > 0.02) [quietSince, last] = [performance.now(), now];
        }
        settled.push(quietSince - start);
        memory = `${mb(memoryOf(child.pid))} of its own, ${mb(stat("rss").reduce((sum, kb) => sum + Number(kb) * 1024, 0))} with its WebView (${mine().length} processes)`;
      } finally {
        child.kill();
        await once(child, "exit");
      }
    }
    note(`The app ${what}: until its window is there`, several(settled.length ? windows : [0]));
    note(`The app ${what}: until it has nothing left to do`, several(settled));
    note(`The app ${what}: memory`, memory);
  }
}

// -------------------------------------------------------------------------------

const home = newHome();
const folder = tempFolder("bench");
try {
  console.log(`${cpus()[0].model}, ${cpus().length} cores, ${mb(totalmem())}, ${process.platform} ${release()}, Node ${process.version}`);
  const path = `${folder}/big`;
  const [making, git] = await timed(() => makeRepo(path, gitEnv(home)));
  console.log(`${git("rev-list", "--all", "--count")} commits, ${git("rev-list", "--all", "--merges", "--count")} merges, ${git("for-each-ref").split("\n").length} references, ${git("count-objects", "-vH").match(/size-pack: (.*)/)[1]} packed, made in ${ms(making)}`);
  const firstCommit = git("rev-list", "--max-parents=0", "main");
  const first = [];
  for (let i = 0; i < RUNS; i++) first.push((await openIt(path, firstCommit, git, i === RUNS - 1)).first);
  note("From opening the interface to the first commits on screen", several(first));
  if (options.app) await startApp(options.app, path, folder);
  console.log(`\n| What | Measured |\n|---|---|\n${results.map(([what, value]) => `| ${what} | ${value} |`).join("\n")}`);
} finally {
  remove(folder);
  remove(home);
}
