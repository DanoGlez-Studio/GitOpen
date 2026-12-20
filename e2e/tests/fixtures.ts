import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { expect, Page, test as base } from "@playwright/test";
import { gitEnv, remove, tempFolder } from "../servers";

export const url = () => process.env.GITOPEN_E2E_URL!;

/** A repository on disk, looked at and changed from outside the app. */
export class Repo {
  constructor(readonly path: string) {}

  get name() {
    return basename(this.path);
  }

  git(...args: string[]): string {
    return execFileSync("git", ["-C", this.path, ...args], { env: gitEnv(process.env.GITOPEN_E2E_HOME!), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
  }

  write(file: string, text: string) {
    const path = join(this.path, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }

  read(file: string) {
    return readFileSync(join(this.path, file), "utf8");
  }

  commit(message: string, files: Record<string, string>) {
    for (const [file, text] of Object.entries(files)) this.write(file, text);
    this.git("add", "-A");
    this.git("commit", "-q", "-m", message);
    return this.git("rev-parse", "HEAD");
  }

  /** Wait until git answers this. Until then it may well fail, as when the branch isn't there yet. */
  async expect(args: string[], answer: string) {
    const ask = () => {
      try {
        return this.git(...args);
      } catch (e) {
        return String(e);
      }
    };
    await expect.poll(ask, { message: `git ${args.join(" ")}`, intervals: [50, 100, 250] }).toBe(answer);
  }
}

interface Fixtures {
  /** A folder for this test, with the kind of name that breaks things. */
  folder: string;
  newRepo: (name: string) => Repo;
  /** With one commit in `main`. */
  repo: Repo;
}

export const test = base.extend<Fixtures>({
  folder: async ({}, use) => {
    const folder = tempFolder("e2e ñ");
    await use(folder);
    remove(folder);
  },
  newRepo: async ({ folder }, use) => {
    await use((name) => {
      const path = `${folder}/${name}`;
      mkdirSync(path);
      const repo = new Repo(path);
      repo.git("init", "-q");
      return repo;
    });
  },
  repo: async ({ newRepo }, use) => {
    const repo = newRepo("my repo");
    repo.commit("First commit", { "notes.txt": "one\ntwo\nthree\n" });
    await use(repo);
  },
  // With `folder`, so that it isn't deleted while the app still looks at it.
  page: async ({ page, folder: _ }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await use(page);
    await page.close();
    expect(errors, "errors in the page").toEqual([]);
  },
});

export { expect };

/** Start the app with what it had stored, only the first time it loads. */
export async function start(page: Page, stored: Record<string, string> = {}) {
  await page.addInitScript((stored) => {
    if (sessionStorage.getItem("started")) return;
    sessionStorage.setItem("started", "yes");
    for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
  }, stored);
  await page.goto(url());
}

/** From the welcome screen, with the folder that the system's dialog would give. */
export async function openRepo(page: Page, repo: Repo) {
  await start(page);
  await page.evaluate((path) => ((window as any).gitopen.folder = path), normalize(repo.path));
  await page.getByRole("main").getByRole("button", { name: /^Open/ }).first().click();
  await expect(page.getByRole("tab", { name: repo.name })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("toolbar").getByRole("button", { name: "Refresh the repository" })).toBeEnabled();
}

/** What is in a list of the panel, "Staged" or "Unstaged". */
export const fileList = (page: Page, name: "Staged" | "Unstaged" | "Conflicted") =>
  page.getByRole("listbox", { name: new RegExp(`^${name} ·`) }).or(page.getByRole("tree", { name: new RegExp(`^${name} ·`) }));

export const history = (page: Page) => page.getByRole("listbox", { name: "History" });
export const branches = (page: Page) => page.getByRole("complementary", { name: "Branches and tags" });
export const tool = (page: Page, name: string | RegExp) => page.getByRole("toolbar").getByRole("button", { name, exact: typeof name === "string" });

export async function commit(page: Page, message: string, button: RegExp = /^Commit \d+ files?$/) {
  await page.getByRole("textbox", { name: "Commit summary" }).fill(message);
  await page.getByRole("button", { name: button }).click();
}
