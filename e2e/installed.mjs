// Opens the installed app, not the interface in a browser: it has to show a repository
// and commit to it. For Linux and Windows; the WebView of macOS can't be driven.
//
//     node e2e/installed.mjs /usr/bin/gitopen
//
// It talks to the WebDriver of the system's WebView, as `tauri-driver` does:
// WebKitWebDriver (the package webkit2gtk-driver) or Edge's. WEBDRIVER says where it is.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const app = process.argv[2];
if (!app || !existsSync(app)) throw new Error(`Usage: node e2e/installed.mjs <the installed app>${app ? `: there is no ${app}` : ""}`);
const windows = process.platform === "win32";
const driver = process.env.WEBDRIVER || (windows ? join(process.env.EDGEWEBDRIVER ?? "", "msedgedriver.exe") : "WebKitWebDriver");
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
const server = spawn(driver, [`--port=${port}`, ...(windows ? [] : ["--host=127.0.0.1"])], { env: { ...env, TAURI_WEBVIEW_AUTOMATION: "true" }, stdio: ["ignore", "ignore", "inherit"] });
server.once("error", (e) => {
  console.error(`Couldn't start ${driver}: ${e.message}`);
  process.exit(1);
});

async function ask(method, path, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, body: body && JSON.stringify(body), headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(WAIT) });
  const { value } = await response.json();
  if (value?.error) throw new Error(`${method} ${path}: ${value.error}: ${value.message}`);
  return value;
}

let session;
try {
  await until("the WebDriver", () => ask("GET", "/status"));
  const options = { binary: app, args: [repo] };
  const alwaysMatch = windows ? { browserName: "webview2", "ms:edgeChromium": true, "ms:edgeOptions": options } : { "webkitgtk:browserOptions": options };
  const { sessionId } = await ask("POST", "/session", { capabilities: { alwaysMatch } });
  session = `/session/${sessionId}`;
  const find = (xpath) =>
    until(xpath, async () => Object.values(await ask("POST", `${session}/element`, { using: "xpath", value: xpath }))[0]);

  await find("//*[@role='option'][contains(., 'First commit')]");
  console.log("It opens, and shows the history.");
  await ask("POST", `${session}/element/${await find("//form//input[@type='text' or not(@type)]")}/value`, { text: "From the installed app" });
  await ask("POST", `${session}/element/${await find("//form//button[@type='submit'][not(@disabled)]")}/click`, {});
  await until("the commit", () => git("-C", repo, "log", "-1", "--format=%s by %an") === "From the installed app by Ada");
  if (git("-C", repo, "show", "HEAD:second.txt") !== "second" || git("-C", repo, "status", "--porcelain")) throw new Error("The commit doesn't have what it should");
  await find("//*[@role='option'][contains(., 'From the installed app')]");
  console.log("It commits.");
} finally {
  if (session) await ask("DELETE", session).catch(() => {});
  server.kill();
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (e) {
    console.warn(`Left behind: ${e.message}`);
  }
}
