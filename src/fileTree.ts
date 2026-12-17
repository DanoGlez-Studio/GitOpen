export interface FolderNode<F> {
  /** From the root, without a slash at the end. */
  folder: string;
  /** What to show: several names if each folder only has the next one in it. */
  name: string;
  /** Every file inside, at any depth. */
  files: F[];
  children: TreeNode<F>[];
}
export type TreeNode<F> = FolderNode<F> | { file: F };

/** One line of the tree as it is shown. */
export interface TreeRow<F> {
  node: TreeNode<F>;
  depth: number;
}

const { compare } = new Intl.Collator(undefined, { numeric: true });
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

interface Folder<F> {
  folders: Map<string, Folder<F>>;
  files: F[];
}

/** The folders of some changed files. A renamed file goes where it is now. */
export function fileTree<F extends { path: string }>(files: F[]): TreeNode<F>[] {
  const empty = (): Folder<F> => ({ folders: new Map(), files: [] });
  const root = empty();
  for (const file of files) {
    let at = root;
    for (const name of file.path.split("/").slice(0, -1)) {
      let next = at.folders.get(name);
      if (!next) at.folders.set(name, (next = empty()));
      at = next;
    }
    at.files.push(file);
  }

  const build = (folder: Folder<F>, prefix: string): TreeNode<F>[] => [
    ...[...folder.folders]
      .sort(([a], [b]) => compare(a, b))
      .map(([first, inside]): FolderNode<F> => {
        let [name, found] = [first, inside];
        while (found.files.length === 0 && found.folders.size === 1) {
          const [[next, only]] = found.folders;
          [name, found] = [`${name}/${next}`, only];
        }
        const children = build(found, `${prefix}${name}/`);
        return { folder: prefix + name, name, files: children.flatMap((c) => ("file" in c ? [c.file] : c.files)), children };
      }),
    ...folder.files.sort((a, b) => compare(baseName(a.path), baseName(b.path))).map((file) => ({ file })),
  ];
  return build(root, "");
}

/** The lines on show, leaving out what is inside a closed folder. */
export function treeRows<F>(nodes: TreeNode<F>[], closed: ReadonlySet<string>, depth = 0): TreeRow<F>[] {
  return nodes.flatMap((node) => [
    { node, depth },
    ...("file" in node || closed.has(node.folder) ? [] : treeRows(node.children, closed, depth + 1)),
  ]);
}
