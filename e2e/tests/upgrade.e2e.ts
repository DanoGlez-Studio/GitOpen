// Someone who updates finds their tabs and settings as they left them. What each version
// kept is written here by hand, as its code did: see `localStorage` and `useStored` in its tag.
import { Page } from "@playwright/test";
import { expect, Repo, start, test } from "./fixtures";

type Stored = Record<string, unknown>;

/** What both versions had. The language is the only one that isn't JSON. */
const common = (): Stored => ({
  "gitopen.theme": "light",
  "gitopen.pullMode": "rebase",
  "gitopen.autoFetchMinutes": 30,
  "gitopen.autoUpdate": false,
  "gitopen.diffSplit": true,
  "gitopen.diffWrap": false,
  "gitopen.cloneParent": "/somewhere",
  "gitopen.cloneSubmodules": false,
  "gitopen.sideWidth": 300,
  "gitopen.panelWidth": 400,
  "gitopen.hosts": { "git.example.com": "gitlab" },
  "gitopen.section.tags": false,
});

const asText = (stored: Stored) => Object.fromEntries(Object.entries(stored).map(([key, value]) => [key, key === "gitopen.language" ? String(value) : JSON.stringify(value)]));

async function checkCommon(page: Page, stored: Stored, first: Repo, second: Repo) {
  // The tabs, in their order, and the one that was open.
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveText([new RegExp(`^${first.name}`), new RegExp(`^${second.name}`)]);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("listbox", { name: "Historial" }).getByRole("option", { name: "Second repository" })).toBeVisible();

  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("html")).toHaveAttribute("lang", "es");
  const side = page.getByRole("complementary", { name: "Ramas y etiquetas" });
  await expect(side.getByRole("button", { name: /^Etiquetas/ })).toHaveAttribute("aria-expanded", "false");
  expect((await side.boundingBox())!.width).toBeCloseTo(300, 0);

  // The settings say the same.
  await page.getByRole("button", { name: "Ajustes", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Ajustes" });
  await expect(settings.getByRole("radio", { name: "Claro" })).toBeChecked();
  await expect(settings.getByRole("combobox", { name: "Idioma" })).toHaveValue("es");
  await expect(settings.getByRole("radio", { name: "Rebase" })).toBeChecked();
  await expect(settings.getByRole("radio", { name: "30 min" })).toBeChecked();
  await expect(settings.getByRole("checkbox", { name: /versiones nuevas/ })).not.toBeChecked();
  await settings.getByRole("button", { name: "Cerrar", exact: true }).click();

  // The other tab opens too, and nothing that was stored has been lost on the way.
  await tabs.nth(0).click();
  await expect(page.getByRole("listbox", { name: "Historial" }).getByRole("option", { name: "First commit" })).toBeVisible();
  const now = await page.evaluate(() => ({ ...localStorage }));
  const { "gitopen.tabs": _tabs, "gitopen.recent": _recent, "gitopen.active": _active, ...settled } = asText(stored);
  expect(now).toMatchObject(settled);
  const paths = (key: string) => JSON.parse(now[key]).map((t: { path: string }) => t.path).sort();
  expect(paths("gitopen.tabs")).toEqual([first.path, second.path].sort());
  expect(paths("gitopen.recent")).toEqual([first.path, second.path, "/gone/for long"].sort());
}

test("updates from 0.8.0", async ({ page, repo, newRepo }) => {
  const second = newRepo("second");
  second.commit("Second repository", { "a.txt": "a\n" });
  const tabs = [{ path: repo.path, name: repo.name, lane: 0 }, { path: second.path, name: second.name, lane: 0 }];
  const stored = {
    ...common(),
    "gitopen.language": "es",
    "gitopen.tabs": tabs,
    "gitopen.recent": [...tabs, { path: "/gone/for long", name: "for long", lane: 2 }],
    "gitopen.active": second.path,
  };
  await start(page, asText(stored));
  await checkCommon(page, stored, repo, second);
});

test("updates from 0.13.0", async ({ page, repo, newRepo }) => {
  const second = newRepo("second");
  second.commit("Second repository", { "a.txt": "a\n" });
  second.git("branch", "hidden");
  second.write("docs/new.txt", "new\n");
  // It also kept which worktree each tab is, and its branch.
  const tab = (r: Repo) => ({ path: r.path, name: r.name, lane: 0, id: `${r.path}/.git/`, common: `${r.path}/.git/`, worktreeOf: null, branch: "main" });
  const tabs = [tab(repo), tab(second)];
  const stored = {
    ...common(),
    "gitopen.language": "es",
    "gitopen.tabs": tabs,
    "gitopen.recent": [...tabs, { path: "/gone/for long", name: "for long", lane: 2 }],
    "gitopen.active": second.path,
    "gitopen.fileView": "tree",
    "gitopen.svgText": true,
    "gitopen.imageMode": "over",
    "gitopen.pullFilter": "mine",
    "gitopen.notifications": false,
    "gitopen.notificationsAsked": true,
    [`gitopen.graph.${second.path}`]: { only: [], hidden: ["refs/heads/hidden"] },
  };
  await start(page, asText(stored));
  await expect(page.getByRole("treeitem", { name: "docs" })).toBeVisible();
  // The branch that the graph was hiding is still hidden.
  const row = page.getByRole("listbox", { name: "Historial" }).getByRole("option", { name: "Second repository" });
  await expect(row).toContainText("main");
  await expect(row).not.toContainText("hidden");
  await checkCommon(page, stored, repo, second);
});
