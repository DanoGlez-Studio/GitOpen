// Opens the installed app, not the interface in a browser: it has to show a repository
// and commit to it. For Linux and Windows; the WebView of macOS can't be driven.
//
//     node e2e/installed.mjs /usr/bin/gitopen
//
// On Linux it talks to the WebDriver of the system's WebView, as `tauri-driver` does:
// WebKitWebDriver, in the package webkit2gtk-driver; WEBDRIVER says where it is. On Windows,
// to WebView2 itself, through its debugging port: Edge's driver hangs, without a word, when
// it isn't of the same version. That needs the packages of the project installed.
// WebView2 takes that port from the environment, but if the app runs as an administrator,
// only from a policy of the system: see .github/workflows/installed.yml.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const app = process.argv[2];
if (!app || !existsSync(app)) throw new Error(`Usage: node e2e/installed.mjs <the installed app>${app ? `: there is no ${app}` : ""}`);
const windows = process.platform === "win32";
const WAIT = 60_000;

const home = realpathSync.native(mkdtempSync(join(tmpdir(), "gitopen-installed-")));
const repo = join(home, "my repo");
const env = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", TERM: process.env.TERM || "dumb" };
const git = (...args) => execFileSync("git", args, { env, encoding: "utf8" }).trim();
writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Ada\n\temail = ada@example.com\n[core]\n\tautocrlf = false\n");
git("init", "-q", repo);
writeFileSync(join(repo, "first.txt"), "first\n");
git("-C", repo, "add", "-A");
git("-C", repo, "commit", "-q", "-m", "First commit");
writeFileSync(join(repo, "second.txt"), "second\n");

async function until(what, attempt) {
  const end = Date.now() + WAIT;
  for (let last; ; ) {
    try {
      const done = await attempt();
      if (done) return done;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`Waited too long: ${what}`, { cause: last });
    await new Promise((next) => setTimeout(next, 200));
  }
}

const port = 4445;

/** What the test does with the app: `find` waits for an element, and gives a way to use it. */
async function throughWebDriver() {
  const driver = process.env.WEBDRIVER || "WebKitWebDriver";
  const server = spawn(driver, [`--port=${port}`, "--host=127.0.0.1"], { env: { ...env, TAURI_WEBVIEW_AUTOMATION: "true" }, stdio: ["ignore", "ignore", "inherit"] });
  server.once("error", (e) => {
    console.error(`Couldn't start ${driver}: ${e.message}`);
    process.exit(1);
  });
  const ask = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, body: body && JSON.stringify(body), headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(WAIT) });
    const { value } = await response.json();
    if (value?.error) throw new Error(`${method} ${path}: ${value.error}: ${value.message}`);
    return value;
  };
  let session;
  const close = async () => {
    if (session) await ask("DELETE", session).catch(() => {});
    server.kill();
  };
  try {
    await until("the WebDriver", () => ask("GET", "/status"));
    const { sessionId } = await ask("POST", "/session", { capabilities: { alwaysMatch: { "webkitgtk:browserOptions": { binary: app, args: [repo] } } } });
    session = `/session/${sessionId}`;
  } catch (e) {
    await close();
    throw e;
  }
  const find = async (xpath) => {
    const id = await until(xpath, async () => Object.values(await ask("POST", `${session}/element`, { using: "xpath", value: xpath }))[0]);
    const element = `${session}/element/${id}`;
    return { type: (text) => ask("POST", `${element}/value`, { text }), click: () => ask("POST", `${element}/click`, {}) };
  };
  return { find, close };
}

async function throughWebView2() {
  const { chromium } = await import("@playwright/test");
  const debugging = { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, WEBVIEW2_USER_DATA_FOLDER: join(home, "webview") };
  const running = spawn(app, [repo], { env: { ...env, ...debugging }, stdio: "inherit" });
  let ended = false;
  running.once("exit", (code) => {
    ended = true;
    console.log(`The app ended with ${code}`);
  });
  let browser;
  const close = async () => {
    await browser?.close().catch(() => {});
    if (!ended) running.kill();
  };
  try {
    browser = await until("the WebView of the app", () => {
      if (ended) throw new Error("The app isn't running");
      return chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5_000 });
    });
    const page = await until("its page", () => browser.contexts().flatMap((c) => c.pages())[0]);
    const find = async (xpath) => {
      const element = page.locator(`xpath=${xpath}`).first();
      await element.waitFor({ timeout: WAIT });
      return { type: (text) => element.pressSequentially(text), click: () => element.click() };
    };
    return { find, close };
  } catch (e) {
    await close();
    throw e;
  }
}

let ui;
try {
  ui = windows ? await throughWebView2() : await throughWebDriver();
  await ui.find("//*[@role='option'][contains(., 'First commit')]");
  console.log("It opens, and shows the history.");
  await (await ui.find("//form//input[@type='text' or not(@type)]")).type("From the installed app");
  await (await ui.find("//form//button[@type='submit'][not(@disabled)]")).click();
  await until("the commit", () => git("-C", repo, "log", "-1", "--format=%s by %an") === "From the installed app by Ada");
  if (git("-C", repo, "show", "HEAD:second.txt") !== "second" || git("-C", repo, "status", "--porcelain")) throw new Error("The commit doesn't have what it should");
  await ui.find("//*[@role='option'][contains(., 'From the installed app')]");
  console.log("It commits.");
} finally {
  await ui?.close();
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (e) {
    console.warn(`Left behind: ${e.message}`);
  }
}
