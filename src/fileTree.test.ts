import { describe, expect, it } from "vitest";
import { fileTree, MANY_FILES, rowsInView, startsClosed, treeRows } from "./fileTree";

const files = (...paths: string[]) => paths.map((path) => ({ path }));
const none = new Set<string>();
/** Each line with its indentation; folders with how many files they have. */
const drawn = (list: { path: string }[], closed: ReadonlySet<string> = none) =>
  treeRows(fileTree(list), closed).map(({ node, depth }) => "  ".repeat(depth) + ("file" in node ? node.file.path.split("/").pop() : `${node.name}/ ${node.files.length}`));

describe("fileTree", () => {
  it("is empty without files, and flat with files of the root", () => {
    expect(drawn([])).toEqual([]);
    expect(drawn(files("b.txt", "a.txt"))).toEqual(["a.txt", "b.txt"]);
  });

  it("puts folders first, then goes by name", () => {
    expect(drawn(files("a.txt", "src/z.ts", "src/lib/b.ts", "docs/x10.md", "docs/x9.md"))).toEqual(["docs/ 2", "  x9.md", "  x10.md", "src/ 2", "  lib/ 1", "    b.ts", "  z.ts", "a.txt"]);
  });

  it("joins a chain of folders that only have another one in them", () => {
    const list = files("src/main/java/App.java", "src/main/java/util/Text.java", "one/two/three/file");
    expect(drawn(list)).toEqual(["one/two/three/ 1", "  file", "src/main/java/ 2", "  util/ 1", "    Text.java", "  App.java"]);
    expect(fileTree(list).map((n) => "folder" in n && n.folder)).toEqual(["one/two/three", "src/main/java"]);
    // A folder with files of its own, or with two folders, stays.
    expect(drawn(files("a/b/c/1", "a/b/d/2"))).toEqual(["a/b/ 2", "  c/ 1", "    1", "  d/ 1", "    2"]);
  });

  it("keeps accents, spaces and emojis, and sorts accents where they belong", () => {
    expect(drawn(files("zeta/ñandú.txt", "árbol/🎉 x.txt", "bosque/a"))).toEqual(["árbol/ 1", "  🎉 x.txt", "bosque/ 1", "  a", "zeta/ 1", "  ñandú.txt"]);
  });

  it("shows a renamed file where it is now, as the same object", () => {
    const renamed = { path: "new/place.ts", oldPath: "old/place.ts" };
    const [folder] = fileTree([renamed]);
    expect("folder" in folder && folder.folder).toBe("new");
    expect("folder" in folder && folder.files[0]).toBe(renamed);
  });

  it("copes with a file where there is now a folder, and with a path twice", () => {
    expect(drawn(files("a", "a/b", "x", "x"))).toEqual(["a/ 1", "  b", "a", "x", "x"]);
  });

  it("doesn't change the list it is given", () => {
    const list = files("b", "a");
    fileTree(list);
    expect(list).toEqual(files("b", "a"));
  });

  it("leaves out what is inside closed folders, and only that", () => {
    const list = files("a/b/1", "a/2", "c/3");
    expect(drawn(list, new Set(["a/b"]))).toEqual(["a/ 2", "  b/ 1", "  2", "c/ 1", "  3"]);
    expect(drawn(list, new Set(["a"]))).toEqual(["a/ 2", "c/ 1", "  3"]);
  });

  it("is quick with thousands of files", () => {
    const list = Array.from({ length: 20_000 }, (_, i) => ({ path: `src/${i % 50}/${i % 700}/deep/er/file ${i}.ts` }));
    const started = performance.now();
    const rows = treeRows(fileTree(list), none);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(rows.filter(({ node }) => "file" in node)).toHaveLength(20_000);
  });

  it("says what happened to the files of each folder, with those of the folders inside", () => {
    const changed = (path: string, status: string) => ({ path, status });
    const list = [changed("a/new.txt", "untracked"), changed("a/staged.txt", "added"), changed("a/copy.txt", "copied"), changed("a/b/gone.txt", "deleted"), changed("a/b/edited.txt", "modified"), changed("a/b/moved.txt", "renamed"), changed("a/b/fight.txt", "conflicted"), changed("c/kind.txt", "typechange")];
    const kinds = Object.fromEntries(treeRows(fileTree(list), none).flatMap(({ node }) => ("folder" in node ? [[node.folder, node.kinds]] : [])));
    expect(kinds).toEqual({ a: { added: 3, changed: 3, deleted: 1 }, "a/b": { added: 0, changed: 3, deleted: 1 }, c: { added: 0, changed: 1, deleted: 0 } });
    // The three add up to the files of the folder.
    for (const { node } of treeRows(fileTree(list), none)) if ("folder" in node) expect(node.kinds.added + node.kinds.changed + node.kinds.deleted).toBe(node.files.length);
  });

  it("takes a rule instead of the closed folders", () => {
    const list = files("a/b/1", "a/2", "c/3");
    const flipped = new Set(["a"]);
    // Everything closed but what was opened.
    expect(treeRows(fileTree(list), (f) => !flipped.has(f)).map(({ node }) => "folder" in node && node.folder)).toEqual(["a", "a/b", false, "c"]);
  });
});

describe("startsClosed", () => {
  it("does what was chosen, whatever the number of files", () => {
    expect([startsClosed("open", 9999), startsClosed("closed", 1)]).toEqual([false, true]);
  });

  it("closes the folders of a long list, and only opens them again when it is short", () => {
    expect(startsClosed("auto", 3)).toBe(false);
    expect(startsClosed("auto", MANY_FILES)).toBe(false);
    expect(startsClosed("auto", MANY_FILES + 1)).toBe(true);
    // A few files were staged: it stays as it was.
    expect(startsClosed("auto", MANY_FILES - 5, true)).toBe(true);
    expect(startsClosed("auto", MANY_FILES - 5, false)).toBe(false);
    expect(startsClosed("auto", 50, true)).toBe(false);
  });
});

describe("rowsInView", () => {
  it("gives the rows in view and some around them", () => {
    // The list starts 40 px below the top of a view of 300 px, with rows of 30.
    expect(rowsInView(40, 300, 30, 1000, 5)).toEqual([0, 14]);
    // Scrolled 3000 px: rows 100 to 110 are in view.
    expect(rowsInView(-3000, 300, 30, 1000, 5)).toEqual([95, 115]);
  });

  it("stays inside the list, also when it is out of view", () => {
    expect(rowsInView(-3000, 300, 30, 104, 5)).toEqual([95, 104]);
    expect(rowsInView(-90_000, 300, 30, 100, 5)).toEqual([100, 100]);
    expect(rowsInView(5000, 300, 30, 100, 5)).toEqual([0, 0]);
    expect(rowsInView(0, 300, 30, 0, 5)).toEqual([0, 0]);
  });
});
