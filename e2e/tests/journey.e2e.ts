// What people do every day, from opening a repository to pushing it. Each step is
// checked in the repository itself, with git.
import { branches, commit, expect, fileList, history, openRepo, test, tool } from "./fixtures";

test("opens a repository, and commits a file, a folder and some lines", async ({ page, repo }) => {
  repo.write("notes.txt", "one\ntwo\nthree\nfour\nfive\n");
  repo.write("docs/guide ñ.md", "# Guide\n");
  repo.write("docs/deep/more.md", "More\n");
  repo.write("plan.txt", "Plan\n");
  await openRepo(page, repo);

  await test.step("a file", async () => {
    const row = fileList(page, "Unstaged").getByRole("option", { name: "plan.txt" });
    await row.hover();
    await row.getByRole("button", { name: "Stage", exact: true }).click();
    await repo.expect(["diff", "--cached", "--name-only"], "plan.txt");
    await expect(fileList(page, "Staged").getByRole("option", { name: "plan.txt" })).toBeVisible();
    await commit(page, "Add the plan");
    await repo.expect(["log", "-1", "--format=%s by %an", "--name-only"], "Add the plan by Ada\n\nplan.txt");
    await expect(history(page).getByRole("option", { name: "Add the plan" })).toBeVisible();
  });

  await test.step("a folder", async () => {
    await page.getByRole("button", { name: "Show as folders" }).click();
    const folder = fileList(page, "Unstaged").getByRole("treeitem", { name: "docs", exact: false }).first();
    await folder.hover();
    await folder.getByRole("button", { name: "Stage the whole folder" }).click();
    await repo.expect(["-c", "core.quotePath=false", "diff", "--cached", "--name-only"], "docs/deep/more.md\ndocs/guide ñ.md");
    await commit(page, "Add the docs");
    await repo.expect(["log", "-1", "--format=%s"], "Add the docs");
    await repo.expect(["status", "--porcelain"], " M notes.txt");
  });

  await test.step("some lines", async () => {
    await fileList(page, "Unstaged").getByRole("treeitem", { name: "notes.txt" }).click();
    const lines = page.getByRole("listbox", { name: "Diff lines" });
    // By the number of the line, which is at its left.
    await lines.getByRole("option", { name: "four" }).click({ position: { x: 10, y: 8 } });
    await page.getByRole("button", { name: "Stage 1 line" }).click();
    await repo.expect(["show", ":notes.txt"], "one\ntwo\nthree\nfour");
    await commit(page, "Four");
    await repo.expect(["show", "HEAD:notes.txt"], "one\ntwo\nthree\nfour");
    expect(repo.read("notes.txt")).toBe("one\ntwo\nthree\nfour\nfive\n");
    await repo.expect(["status", "--porcelain"], " M notes.txt");
  });
});

test("creates a branch, switches, and undoes", async ({ page, repo }) => {
  const first = repo.git("rev-parse", "HEAD");
  await openRepo(page, repo);

  await test.step("a new branch", async () => {
    await tool(page, "Branch").click();
    const dialog = page.getByRole("dialog", { name: "New branch" });
    await dialog.getByRole("textbox", { name: "Name" }).fill("feat/login");
    await dialog.getByRole("button", { name: "Create branch" }).click();
    await repo.expect(["branch", "--show-current"], "feat/login");
  });

  await test.step("a commit, and its undo", async () => {
    repo.write("login.txt", "login\n");
    await tool(page, "Refresh the repository").click();
    await commit(page, "Add the login", /^Stage all and commit/);
    await repo.expect(["log", "-1", "--format=%s"], "Add the login");
    await tool(page, "Undo").click();
    await repo.expect(["rev-parse", "HEAD"], first);
    // Its changes are not lost.
    expect(repo.read("login.txt")).toBe("login\n");
    await expect(fileList(page, "Staged").or(fileList(page, "Unstaged")).getByRole("option", { name: "login.txt" })).toBeVisible();
    await commit(page, "Add the login", /^(Stage all and commit|Commit \d)/);
    await repo.expect(["log", "-1", "--format=%s"], "Add the login");
  });

  await test.step("back to main, and its undo", async () => {
    await branches(page).getByRole("button", { name: "main", exact: true }).dblclick();
    await repo.expect(["branch", "--show-current"], "main");
    await expect(fileList(page, "Unstaged")).toHaveCount(0);
    expect(() => repo.read("login.txt")).toThrow();
    await tool(page, "Undo").click();
    await repo.expect(["branch", "--show-current"], "feat/login");
    expect(repo.read("login.txt")).toBe("login\n");
  });
});

test("merges a branch, and solves its conflict in the editor", async ({ page, repo }) => {
  repo.git("switch", "-q", "-c", "topic");
  const topic = repo.commit("Topic", { "notes.txt": "one\ntopic\nthree\n", "other.txt": "other\n" });
  repo.git("switch", "-q", "main");
  const main = repo.commit("Main", { "notes.txt": "one\nmain\nthree\n" });
  await openRepo(page, repo);

  await branches(page).getByRole("button", { name: "topic", exact: true }).click({ button: "right" });
  const merge = page.getByRole("menuitem", { name: "Merge topic into main" });
  await expect(merge).toContainText("Conflicts in 1 file");
  await merge.click();
  await repo.expect(["rev-parse", "MERGE_HEAD"], topic);
  await expect(page.getByText("Merge in progress")).toBeVisible();

  await fileList(page, "Conflicted").getByRole("option", { name: "notes.txt" }).click();
  const save = page.getByRole("button", { name: "Save and mark as resolved" });
  await expect(save).toBeDisabled();
  await page.getByRole("region", { name: "Branch being merged" }).getByRole("button", { name: "Use both, this one first" }).click();
  const result = page.getByRole("textbox", { name: "Result" });
  await expect(result).toContainText("topic");
  // And something written by hand, at the end of the file.
  await result.press("ControlOrMeta+End");
  await result.pressSequentially("four");
  await save.click();
  await repo.expect(["ls-files", "--unmerged"], "");
  expect(repo.read("notes.txt").trimEnd()).toBe("one\ntopic\nmain\nthree\nfour");

  // Git has the message ready.
  await expect(page.getByRole("textbox", { name: "Commit summary" })).toHaveValue(/^Merge branch 'topic'/);
  await page.getByRole("button", { name: /^Commit \d+ files?$/ }).click();
  await repo.expect(["log", "-1", "--format=%P"], `${main} ${topic}`);
  await repo.expect(["status", "--porcelain"], "");
  expect(repo.git("show", "HEAD:notes.txt")).toBe("one\ntopic\nmain\nthree\nfour");
  await expect(page.getByText("Merge in progress")).toBeHidden();
});

test("pushes to a remote, and brings what others push", async ({ page, repo, folder }) => {
  const remote = `${folder}/remote.git`;
  repo.git("init", "-q", "--bare", remote);
  repo.git("remote", "add", "origin", remote);
  const inRemote = ["--git-dir", remote, "rev-parse", "refs/heads/main"];
  await openRepo(page, repo);

  await test.step("a branch that the remote doesn't have", async () => {
    await tool(page, /^Push/).first().click();
    await repo.expect(inRemote, repo.git("rev-parse", "HEAD"));
    await repo.expect(["rev-parse", "--abbrev-ref", "main@{upstream}"], "origin/main");
  });

  await test.step("one more commit", async () => {
    repo.write("more.txt", "more\n");
    await tool(page, "Refresh the repository").click();
    await commit(page, "More", /^Stage all and commit/);
    await repo.expect(["log", "-1", "--format=%s"], "More");
    await tool(page, "Push (1)").click();
    await repo.expect(inRemote, repo.git("rev-parse", "HEAD"));
    await expect(tool(page, "Push")).toBeVisible();
  });

  await test.step("someone else's", async () => {
    const other = repo.git("commit-tree", "-p", "HEAD", "-m", "From someone else", "HEAD^{tree}");
    repo.git("push", "-q", remote, `${other}:refs/heads/main`);
    await tool(page, /^Pull( \(\d+\))?$/).click();
    await repo.expect(["rev-parse", "HEAD"], other);
    await expect(history(page).getByRole("option", { name: "From someone else" })).toBeVisible();
  });
});
