// What the interface needs to run in a browser against the real commands: the bridge
// (src-tauri/examples/bridge.rs) and the interface, built as it is for the app.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { build, preview } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));

/** A folder of its own, as the commands write its path: the real one, with "/" on Windows too. */
export const tempFolder = (name: string) => realpathSync.native(mkdtempSync(join(tmpdir(), `gitopen-${name}-`))).replaceAll("\\", "/");

export const remove = (folder: string) => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

/** Git as if it were just installed: nothing of the user's is read, nor written. */
export function gitEnv(home: string): NodeJS.ProcessEnv {
  const config = join(home, ".gitconfig");
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
    // With it, the bridge keeps this PATH instead of asking the user's shell.
    TERM: process.env.TERM || "dumb",
  };
}

export function newHome(): string {
  const home = tempFolder("home");
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Ada\n\temail = ada@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n");
  return home;
}

const freePort = () =>
  new Promise<number>((done, fail) => {
    const server = createServer().once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });

/** Build the bridge, and say where it is. */
function buildBridge(release: boolean): string {
  const out = execFileSync("cargo", ["build", "--example", "bridge", "--message-format=json-render-diagnostics", ...(release ? ["--release"] : [])], {
    cwd: join(root, "src-tauri"),
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const built = out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  return built.find((m) => m.reason === "compiler-artifact" && m.target.name === "bridge" && m.executable).executable;
}

export interface Servers {
  /** Where the interface is, with the port of its bridge. */
  url: string;
  home: string;
  /** The process that runs the commands. */
  pid: number;
  stop: () => Promise<void>;
}

export async function startServers({ release = false } = {}): Promise<Servers> {
  const program = buildBridge(release);
  const home = newHome();
  const dist = join(home, "dist");
  const configFile = join(root, "e2e/vite.config.ts");
  await build({ configFile, logLevel: "error", build: { outDir: dist } });
  const [port, bridgePort] = [await freePort(), await freePort()];
  const origin = `http://127.0.0.1:${port}`;
  const site = await preview({ configFile, logLevel: "error", build: { outDir: dist }, preview: { host: "127.0.0.1", port, strictPort: true } });

  const bridge = spawn(program, [String(bridgePort), origin], { env: gitEnv(home), stdio: ["ignore", "pipe", "inherit"] });
  const gone = new Promise<void>((done) => bridge.once("exit", () => done()));
  await new Promise<void>((ready, fail) => {
    createInterface(bridge.stdout).on("line", (line) => line === "ready" && ready());
    bridge.once("error", fail);
    bridge.once("exit", (code) => fail(new Error(`The bridge ended with ${code}`)));
  });

  return {
    url: `${origin}/?bridge=${bridgePort}`,
    home,
    pid: bridge.pid!,
    stop: async () => {
      bridge.kill();
      await gone;
      await site.close();
      remove(home);
    },
  };
}
