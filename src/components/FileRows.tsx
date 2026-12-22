import { KeyboardEvent, MouseEvent, ReactNode, RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { fileTree, FolderStart, Kinds, rowsInView, startsClosed, TreeRow, treeRows } from "../fileTree";
import { number, t } from "../i18n";
import { isCombo } from "../commands/keys";
import { Icon } from "./icons";
import { FilePath, IconButton, MenuEntry, moveFocus, Pill, StatusDot, useExit, useStored, useUI } from "./ui";

interface Changed {
  path: string;
  oldPath: string | null;
  status: string;
}

const useFileView = () => useStored<"list" | "tree">("gitopen.fileView", "list");

/** How folders are when a list is first shown (Settings). */
export const FOLDER_START: [string, FolderStart] = ["gitopen.folders", "auto"];

/** The height of `.file-row`. */
const ROW = 30;
/** A list with more rows than this only draws the ones in view, and this many around them. */
const DRAW_ALL = 200;
const AROUND = 15;

/** Changes how every list of files is seen. Only one of these on screen at a time: they all do the same. */
export function FileViewSwitch() {
  const [view, setView] = useFileView();
  return <IconButton icon="folder-tree" label={t("inspect.asTree")} size={24} iconSize={14} aria-pressed={view === "tree"} onClick={() => setView(view === "tree" ? "list" : "tree")} />;
}

interface Place {
  depth: number;
  /** Arrow keys, to open and close folders. */
  onArrow: (e: KeyboardEvent) => void;
}

/** Only one row of each list is reached with Tab; the arrows go to the rest. */
interface Stop {
  on: boolean;
  onFocus: () => void;
}

/** What a folder holds: new files, changed ones and deleted ones, each only if there are any. */
function FolderCounts({ kinds }: { kinds: Kinds }) {
  const [added, changed, deleted] = [number(kinds.added), number(kinds.changed), number(kinds.deleted)];
  return (
    <span className="folder-count" title={t("inspect.folderHolds", { added, changed, deleted })}>
      {kinds.added > 0 && <span className="add">+{added}</span>}
      {kinds.changed > 0 && <span className="chg">~{changed}</span>}
      {kinds.deleted > 0 && <span className="del">−{deleted}</span>}
    </span>
  );
}

const indent = (place?: Place) => (place ? { paddingLeft: 14 + place.depth * 14 } : undefined);

interface FileRowProps {
  e: Changed;
  note?: string | null;
  active: boolean;
  /** The list was already there: the row slides in, as if it came from another one. */
  arriving?: RefObject<boolean>;
  /** Rows come and go because a folder was opened or closed: nothing slides. */
  folding?: RefObject<boolean>;
  onOpen: () => void;
  onMenu: (ev: MouseEvent) => void;
  /** Between the name and the buttons. */
  detail?: ReactNode;
  actions?: ReactNode;
  /** Where it is in the tree; left out in a list. */
  place?: Place;
  stop?: Stop;
  /** Its place among the rows of the list. */
  row?: number;
}

export function FileRow({ e, note, active, arriving, folding, onOpen, onMenu, detail, actions, place, stop, row }: FileRowProps) {
  const ref = useRef<HTMLLIElement>(null);
  const [enter] = useState(() => !!arriving?.current && !folding?.current);
  useExit(ref, ".wlists", folding);
  return (
    <li
      ref={ref}
      className={`file-row${active ? " active" : ""}${enter ? " enter" : ""}`}
      style={indent(place)}
      tabIndex={stop && !stop.on ? -1 : 0}
      role={place ? "treeitem" : "option"}
      aria-level={place && place.depth + 1}
      aria-selected={active}
      data-path={e.path}
      data-row={row}
      onFocus={stop?.onFocus}
      onClick={onOpen}
      onKeyDown={(ev) => {
        if (ev.target !== ev.currentTarget || isCombo(ev)) return;
        if (ev.key === "Enter") onOpen();
        else place?.onArrow(ev);
      }}
      onContextMenu={onMenu}
      title={e.oldPath ? `${e.oldPath} → ${e.path}` : e.path}
    >
      <StatusDot status={e.status} />
      <FilePath path={place ? e.path.slice(e.path.lastIndexOf("/") + 1) : e.path} />
      {note && <Pill tone="accent">{note}</Pill>}
      {detail}
      {actions && <span className="file-actions" onClick={(ev) => ev.stopPropagation()}>{actions}</span>}
    </li>
  );
}

interface Props<F extends Changed> {
  files: F[];
  /** What the list is called. */
  label?: string;
  isActive: (file: F) => boolean;
  onOpen: (file: F) => void;
  onMenu: (e: MouseEvent, file: F) => void;
  note?: (file: F) => string | null;
  detail?: (file: F) => ReactNode;
  actions?: (file: F) => ReactNode;
  /** The same for everything inside a folder. */
  folderActions?: (files: F[]) => ReactNode;
  /** With the folder itself, from the top and without a slash at the end. */
  folderMenu?: (files: F[], folder: string) => MenuEntry[];
  arriving?: RefObject<boolean>;
}

/** Changed files, as a list or as a tree of folders. */
export function FileRows<F extends Changed>({ files, label, isActive, onOpen, onMenu, note, detail, actions, folderActions, folderMenu, arriving }: Props<F>) {
  const ui = useUI();
  const [view] = useFileView();
  const [start] = useStored(...FOLDER_START);
  const list = useRef<HTMLUListElement>(null);
  // Rows that come and go without anything sliding: a folder opened or closed, or a list too long to draw whole.
  const folding = useRef(false);

  // Folders are all as `closed` says, but the ones in `flipped`. `rule` is what the setting asks for.
  const [fold, setFold] = useState(() => {
    const rule = startsClosed(start, files.length);
    return { start, rule, closed: rule, flipped: new Set<string>() as ReadonlySet<string> };
  });
  let folds = fold;
  const rule = startsClosed(start, files.length, fold.start === start ? fold.rule : undefined);
  if (fold.start !== start || fold.rule !== rule) {
    folds = { start, rule, closed: rule, flipped: new Set() };
    setFold(folds);
    folding.current = true;
  }

  const tree = useMemo(() => (view === "tree" ? fileTree(files) : null), [files, view]);
  const rows: TreeRow<F>[] = useMemo(
    () => (tree ? treeRows(tree, (folder) => folds.closed !== folds.flipped.has(folder)) : files.map((file) => ({ node: { file }, depth: 0 }))),
    [tree, folds, files],
  );
  const isOpen = (folder: string) => folds.closed === folds.flipped.has(folder);

  const lastView = useRef(view);
  if (lastView.current !== view) {
    lastView.current = view;
    folding.current = true;
  }
  const drawAll = rows.length <= DRAW_ALL;
  if (!drawAll) folding.current = true;
  useEffect(() => {
    folding.current = !drawAll;
  });

  // --- A long list: only the rows in view
  const [inView, setInView] = useState<[number, number]>([0, 2 * AROUND]);
  const look = useRef(() => {});
  useLayoutEffect(() => {
    const el = list.current;
    if (drawAll || !el) return;
    let scroller = el.parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    const box = scroller ?? document.documentElement;
    look.current = () => {
      const top = el.getBoundingClientRect().top - (scroller ? scroller.getBoundingClientRect().top : 0);
      const next = rowsInView(top, box.clientHeight, ROW, rows.length, AROUND);
      setInView((was) => (was[0] === next[0] && was[1] === next[1] ? was : next));
    };
    const onScroll = () => look.current();
    const target = scroller ?? window;
    target.addEventListener("scroll", onScroll, { passive: true });
    // What is above the list in the same scroll can grow or shrink.
    const watch = new ResizeObserver(onScroll);
    [box, ...(scroller?.children ?? [])].forEach((c) => watch.observe(c));
    return () => {
      target.removeEventListener("scroll", onScroll);
      watch.disconnect();
      look.current = () => {};
    };
  }, [drawAll, rows.length]);
  useLayoutEffect(() => look.current());

  const setFolds = (closed: boolean, flipped: ReadonlySet<string> = new Set()) => {
    folding.current = true;
    setFold({ ...folds, closed, flipped });
  };
  const toggle = (folder: string) => {
    const next = new Set(folds.flipped);
    if (!next.delete(folder)) next.add(folder);
    setFolds(folds.closed, next);
  };

  // A row that isn't drawn is drawn first: `jump` asks for it.
  const [jump, setJump] = useState<number | null>(null);
  const rowAt = (i: number) => list.current?.querySelector<HTMLElement>(`:scope > [data-row="${i}"]`);
  const focus = (i: number) => {
    if (i < 0 || i >= rows.length) return;
    const row = rowAt(i);
    if (row) row.focus();
    else setJump(i);
  };
  useLayoutEffect(() => {
    if (jump === null) return;
    rowAt(jump)?.focus();
    setJump(null);
  }, [jump]);

  const onArrow = (i: number) => (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const { node, depth } = rows[i];
    const open = "folder" in node && isOpen(node.folder);
    if ("folder" in node && open === (e.key === "ArrowLeft")) toggle(node.folder);
    else if (open) focus(i + 1);
    // To the folder it is in.
    else if (e.key === "ArrowLeft" && depth > 0) focus(rows.slice(0, i).map((r) => r.depth).lastIndexOf(depth - 1));
  };

  /** In a long list the next row may not be drawn yet, so the keys go by its number. */
  const onKeys = (e: KeyboardEvent<HTMLElement>) => {
    const at = drawAll || e.defaultPrevented || isCombo(e) ? undefined : (e.target as HTMLElement).closest<HTMLElement>(".file-row")?.dataset.row;
    const to = at === undefined ? undefined : { ArrowDown: +at + 1, ArrowUp: +at - 1, Home: 0, End: rows.length - 1 }[e.key];
    // Past the end, the list that this one is in goes on.
    if (to !== undefined && to >= 0 && to < rows.length) {
      e.preventDefault();
      focus(to);
    } else moveFocus(e, ":scope > .file-row");
  };

  const keyOf = ({ node }: TreeRow<F>) => ("file" in node ? `${node.file.status} ${node.file.path}` : `/${node.folder}`);
  const [focused, setFocused] = useState<string | null>(null);
  const placeOf = (key: (row: TreeRow<F>) => boolean) => rows.findIndex(key);
  const stopAt = Math.max(0, focused !== null && placeOf((r) => keyOf(r) === focused) >= 0 ? placeOf((r) => keyOf(r) === focused) : placeOf(({ node }) => "file" in node && isActive(node.file)));

  // The rows to draw: all, or the ones in view with the one Tab stops at and the one asked for.
  const [from, to] = [Math.min(inView[0], rows.length), Math.min(inView[1], rows.length)];
  const drawn = drawAll
    ? rows.map((_, i) => i)
    : [...new Set([stopAt, ...(jump !== null && jump < rows.length ? [jump] : []), ...Array.from({ length: to - from }, (_, k) => from + k)])].filter((i) => i < rows.length).sort((a, b) => a - b);
  /** What stands for the rows that are not drawn, from `first` to before `end`. */
  const gap = (first: number, end: number) => end > first && <li key={`gap ${first}`} role="presentation" aria-hidden="true" style={{ height: (end - first) * ROW }} />;
  const allFolders: MenuEntry[] = [
    "-",
    { label: t("inspect.closeFolders"), onClick: () => setFolds(true) },
    { label: t("inspect.openFolders"), onClick: () => setFolds(false) },
  ];

  return (
    <ul ref={list} className="files" role={tree ? "tree" : "listbox"} aria-label={label ?? t("inspect.files")} onKeyDown={onKeys}>
      {drawn.flatMap((i, n) => [gap(n === 0 ? 0 : drawn[n - 1] + 1, i), drawRow(i), n === drawn.length - 1 && gap(i + 1, rows.length)])}
    </ul>
  );

  function drawRow(i: number) {
        const row = rows[i];
        const { node, depth } = row;
        const stop = { on: i === stopAt, onFocus: () => setFocused(keyOf(row)) };
        const place = tree ? { depth, onArrow: onArrow(i) } : undefined;
        if ("file" in node) {
          const f = node.file;
          return (
            <FileRow
              // A stash can have the same path twice: deleted, and new but untracked.
              key={`${f.status} ${f.path}`}
              e={f}
              note={note?.(f)}
              active={isActive(f)}
              arriving={arriving}
              folding={folding}
              onOpen={() => onOpen(f)}
              onMenu={(e) => onMenu(e, f)}
              detail={detail?.(f)}
              actions={actions?.(f)}
              place={place}
              stop={stop}
              row={i}
            />
          );
        }
        const open = isOpen(node.folder);
        const buttons = folderActions?.(node.files);
        return (
          <li
            key={`/${node.folder}`}
            className="file-row folder-row"
            style={indent(place)}
            tabIndex={stop.on ? 0 : -1}
            onFocus={stop.onFocus}
            data-path={`${node.folder}/`}
            data-row={i}
            role="treeitem"
            aria-level={depth + 1}
            aria-expanded={open}
            title={node.folder}
            onClick={() => toggle(node.folder)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget || isCombo(e)) return;
              if (e.key === "Enter") toggle(node.folder);
              else place?.onArrow(e);
            }}
            onContextMenu={(e) => ui.menu(e, [...(folderMenu?.(node.files, node.folder) ?? []), { label: t("panels.copyPath"), icon: "copy", onClick: () => navigator.clipboard.writeText(node.folder) }, ...allFolders])}
          >
            <span className="folder-sign"><Icon name="chevron-down" size={12} className={open ? "chevron" : "chevron closed"} /></span>
            <span className="file-name">{node.name}</span>
            <FolderCounts kinds={node.kinds} />
            <span className="spacer" />
            {buttons && <span className="file-actions" onClick={(e) => e.stopPropagation()}>{buttons}</span>}
          </li>
        );
  }
}
