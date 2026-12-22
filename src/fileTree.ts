/** How many files are new, how many are gone, and how many changed in any other way. */
export interface Kinds {
  added: number;
  changed: number;
  deleted: number;
}

/** Which of the three a file's status is. A renamed or conflicted file is a changed one. */
export function kindOf(status: string | undefined): keyof Kinds {
  if (status === "added" || status === "untracked" || status === "copied") return "added";
  return status === "deleted" ? "deleted" : "changed";
}

export interface FolderNode<F> {
  /** From the root, without a slash at the end. */
  folder: string;
  /** What to show: several names if each folder only has the next one in it. */
  name: string;
  /** Every file inside, at any depth. */
  files: F[];
  /** What happened to those files, to say it while the folder is closed. */
  kinds: Kinds;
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
export function fileTree<F extends { path: string; status?: string }>(files: F[]): TreeNode<F>[] {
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
        const kinds: Kinds = { added: 0, changed: 0, deleted: 0 };
        for (const c of children) {
          if ("file" in c) kinds[kindOf(c.file.status)]++;
          else (Object.keys(kinds) as (keyof Kinds)[]).forEach((k) => (kinds[k] += c.kinds[k]));
        }
        return { folder: prefix + name, name, files: children.flatMap((c) => ("file" in c ? [c.file] : c.files)), kinds, children };
      }),
    ...folder.files.sort((a, b) => compare(baseName(a.path), baseName(b.path))).map((file) => ({ file })),
  ];
  return build(root, "");
}

/** The lines on show, leaving out what is inside a closed folder. */
export function treeRows<F>(nodes: TreeNode<F>[], closed: ReadonlySet<string> | ((folder: string) => boolean), depth = 0): TreeRow<F>[] {
  const isClosed = typeof closed === "function" ? closed : (folder: string) => closed.has(folder);
  const rows: TreeRow<F>[] = [];
  const add = (list: TreeNode<F>[], at: number) => {
    for (const node of list) {
      rows.push({ node, depth: at });
      if ("folder" in node && !isClosed(node.folder)) add(node.children, at + 1);
    }
  };
  add(nodes, depth);
  return rows;
}

/** How the folders of a list are when it is first shown. */
export type FolderStart = "auto" | "open" | "closed";
/** With more files than this, "auto" starts with the folders closed. */
export const MANY_FILES = 200;
/** And with this few again, it opens them. */
const FEW_FILES = 50;

/**
 * Whether folders start closed. Between few and many it stays as it `was`, so that
 * staging a couple of files doesn't open thousands at once.
 */
export function startsClosed(start: FolderStart, files: number, was?: boolean): boolean {
  if (start !== "auto") return start === "closed";
  if (files > MANY_FILES) return true;
  if (files <= FEW_FILES) return false;
  return was ?? false;
}

/**
 * The rows to draw of a list too long to draw whole: those in view and some around
 * them, as `[first, end)`. `top` is where the list starts, from the top of what scrolls it.
 */
export function rowsInView(top: number, viewHeight: number, rowHeight: number, count: number, around: number): [number, number] {
  const first = Math.max(0, Math.min(count, Math.floor(-top / rowHeight) - around));
  const end = Math.max(first, Math.min(count, Math.ceil((viewHeight - top) / rowHeight) + around));
  return [first, end];
}
