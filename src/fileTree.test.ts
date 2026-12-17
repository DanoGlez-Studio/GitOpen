import { describe, expect, it } from "vitest";
import { fileTree, treeRows } from "./fileTree";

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
});
