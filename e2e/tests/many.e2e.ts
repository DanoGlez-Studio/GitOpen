// A folder with hundreds of new files, as when a project is added to a repository
// for the first time: the lists stay light, and everything is still within reach.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, fileList, openRepo, test } from "./fixtures";

test("shows hundreds of changed files without drawing them all", async ({ page, repo }) => {
  // Git stores 300 new files at the end: on a Windows runner, with its antivirus, that alone has taken over 15 s.
  test.slow();
  for (const area of ["area 1", "area 2", "area 3"]) for (let i = 1; i <= 300; i++) repo.write(`${area}/stream/file ${i}.bin`, `${area} ${i}\n`);
  repo.write("zz last.txt", "Last\n");
  await openRepo(page, repo);
  const unstaged = fileList(page, "Unstaged");
  await expect(page.getByText("Unstaged · 901")).toBeVisible();

  await test.step("as a list", async () => {
    const rows = unstaged.getByRole("option");
    await expect(rows.first()).toHaveAccessibleName(/file 1\.bin/);
    expect(await rows.count()).toBeLessThan(80);
    // The list is as tall as if they were all there.
    expect(await unstaged.evaluate((el) => el.scrollHeight)).toBeGreaterThan(901 * 30);

    await rows.first().focus();
    await page.keyboard.press("End");
    await expect(unstaged.getByRole("option", { name: "zz last.txt" })).toBeFocused();
    await expect(unstaged.getByRole("option", { name: "zz last.txt" })).toBeInViewport();
    expect(await rows.count()).toBeLessThan(80);
    await page.keyboard.press("ArrowUp");
    await expect(unstaged.getByRole("option", { name: /file 99\.bin/ })).toBeFocused();
    await page.keyboard.press("Home");
    await expect(rows.first()).toBeFocused();
    await expect(rows.first()).toBeInViewport();
  });

  await test.step("as folders, closed to begin with", async () => {
    await page.getByRole("button", { name: "Show as folders" }).click();
    const items = unstaged.getByRole("treeitem");
    await expect(items).toHaveCount(4);
    const folder = items.filter({ hasText: "area 2/stream" });
    await expect(folder).toHaveAttribute("aria-expanded", "false");

    await folder.click();
    await expect(folder).toHaveAttribute("aria-expanded", "true");
    await expect(unstaged.getByRole("treeitem", { name: "file 1.bin" })).toBeVisible();
    expect(await items.count()).toBeLessThan(80);
    // The ones after it are further down, not gone.
    await unstaged.hover();
    await page.mouse.wheel(0, 301 * 30);
    await expect(unstaged.getByRole("treeitem", { name: "zz last.txt" })).toBeInViewport();

    await folder.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open all the folders" }).click();
    // Three folders and 901 files, of which only some are drawn.
    await expect.poll(() => unstaged.evaluate((el) => el.scrollHeight)).toBeGreaterThanOrEqual(904 * 30);
    expect(await items.count()).toBeLessThan(80);
    await folder.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Close all the folders" }).click();
    await expect(items).toHaveCount(4);
  });

  await test.step("a whole folder is staged at once", async () => {
    const folder = unstaged.getByRole("treeitem").filter({ hasText: "area 1/stream" });
    await folder.hover();
    await folder.getByRole("button", { name: "Stage the whole folder" }).click();
    await expect(page.getByText("Staged · 300")).toBeVisible({ timeout: 90_000 });
    await expect.poll(() => repo.git("diff", "--cached", "--name-only").split("\n").length).toBe(300);
    // The list it went to starts closed too.
    await expect(fileList(page, "Staged").getByRole("treeitem")).toHaveCount(1);
    await expect(unstaged.getByRole("treeitem")).toHaveCount(3);
  });
});

test("says what each folder holds: new, changed and deleted files", async ({ page, repo }) => {
  repo.commit("Docs", { "docs/a.md": "a\n", "docs/b.md": "b\n", "docs/old/c.md": "c\n" });
  repo.write("docs/a.md", "a\nmore\n");
  rmSync(join(repo.path, "docs/b.md"));
  rmSync(join(repo.path, "docs/old/c.md"));
  repo.write("docs/new 1.md", "one\n");
  repo.write("docs/new 2.md", "two\n");
  repo.write("docs/new 3.md", "three\n");
  repo.write("assets/logo.bin", "x\n");
  await openRepo(page, repo);
  const unstaged = fileList(page, "Unstaged");
  await page.getByRole("button", { name: "Show as folders" }).click();
  const folder = (name: string) => unstaged.getByRole("treeitem", { name, exact: false }).first();

  // Only what there is: a folder of new files says nothing about the rest.
  await expect(folder("assets")).toHaveText("assets+1");
  await expect(folder("docs")).toHaveText("docs+3~1−2");
  await expect(folder("old")).toHaveText("old−1");
  await expect(folder("docs").getByTitle("New: 3 · Changed: 1 · Deleted: 2")).toBeVisible();

  // Closed, which is when it is needed most.
  await folder("docs").click();
  await expect(folder("docs")).toHaveAttribute("aria-expanded", "false");
  await expect(folder("docs")).toHaveText("docs+3~1−2");
});
