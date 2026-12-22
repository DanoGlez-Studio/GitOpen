// New files that must not go into the history: a build's output, a log, the assets
// of someone else. Each rule is checked with git, which is who reads the file.
import { expect, fileList, openRepo, test } from "./fixtures";

test("ignores a new file, the files of its kind and a folder", async ({ page, repo }) => {
  repo.write("notes ñ.txt", "Mine\n");
  repo.write("debug.log", "one\n");
  repo.write("logs/old.log", "two\n");
  repo.write("build/out/app.bin", "three\n");
  repo.write("build/readme.md", "four\n");
  repo.write("src/main.ts", "five\n");
  // Already followed by git: a rule can't make git forget it.
  repo.write("notes.txt", "one\ntwo\nthree\nfour\n");
  await openRepo(page, repo);
  const unstaged = fileList(page, "Unstaged");
  const ignored = (file: string) => repo.expect(["status", "--porcelain", "--ignored", "--", file], `!! ${file}`);

  await test.step("a file", async () => {
    await unstaged.getByRole("option", { name: "notes ñ.txt" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Ignore this file" }).click();
    await expect(page.getByText("Added to .gitignore")).toBeVisible();
    await expect(unstaged.getByRole("option", { name: "notes ñ.txt" })).toHaveCount(0);
    await expect(unstaged.getByRole("option", { name: ".gitignore" })).toBeVisible();
    expect(repo.read(".gitignore")).toBe("/notes ñ.txt\n");
  });

  await test.step("every file of its kind", async () => {
    await unstaged.getByRole("option", { name: "debug.log" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Ignore all *.log files" }).click();
    await expect(unstaged.getByRole("option", { name: /\.log/ })).toHaveCount(0);
    await ignored("debug.log");
    await ignored("logs/");
  });

  await test.step("a folder", async () => {
    await page.getByRole("button", { name: "Show as folders" }).click();
    await unstaged.getByRole("treeitem").filter({ hasText: "build" }).first().click({ button: "right" });
    await page.getByRole("menuitem", { name: "Ignore this folder" }).click();
    await expect(unstaged.getByRole("treeitem").filter({ hasText: "build" })).toHaveCount(0);
    await ignored("build/");
    expect(repo.read(".gitignore")).toBe("/notes ñ.txt\n*.log\n/build/\n");
    // What is left is what was there, with the rules themselves.
    await repo.expect(["-c", "core.quotePath=false", "status", "--porcelain"], " M notes.txt\n?? .gitignore\n?? src/");
  });

  await test.step("not what git already follows", async () => {
    await unstaged.getByRole("treeitem", { name: "notes.txt" }).click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /^Ignore/ })).toHaveCount(0);
  });
});
