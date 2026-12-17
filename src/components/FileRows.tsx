import { KeyboardEvent, MouseEvent, ReactNode, RefObject, useEffect, useMemo, useRef, useState } from "react";
import { fileTree, TreeRow, treeRows } from "../fileTree";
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
}

export function FileRow({ e, note, active, arriving, folding, onOpen, onMenu, detail, actions, place, stop }: FileRowProps) {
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
  folderMenu?: (files: F[]) => MenuEntry[];
  arriving?: RefObject<boolean>;
}

/** Changed files, as a list or as a tree of folders. */
export function FileRows<F extends Changed>({ files, label, isActive, onOpen, onMenu, note, detail, actions, folderActions, folderMenu, arriving }: Props<F>) {
  const ui = useUI();
  const [view] = useFileView();
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const list = useRef<HTMLUListElement>(null);
  const tree = useMemo(() => (view === "tree" ? fileTree(files) : null), [files, view]);
  const rows: TreeRow<F>[] = useMemo(() => (tree ? treeRows(tree, closed) : files.map((file) => ({ node: { file }, depth: 0 }))), [tree, closed, files]);

  const folding = useRef(false);
  const lastView = useRef(view);
  if (lastView.current !== view) {
    lastView.current = view;
    folding.current = true;
  }
  useEffect(() => {
    folding.current = false;
  });

  const toggle = (folder: string) => {
    folding.current = true;
    const next = new Set(closed);
    if (!next.delete(folder)) next.add(folder);
    setClosed(next);
  };

  const focus = (i: number) => (list.current?.children[i] as HTMLElement | undefined)?.focus();
  const onArrow = (i: number) => (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const { node, depth } = rows[i];
    const open = "folder" in node && !closed.has(node.folder);
    if ("folder" in node && open === (e.key === "ArrowLeft")) toggle(node.folder);
    else if (open) focus(i + 1);
    // To the folder it is in.
    else if (e.key === "ArrowLeft" && depth > 0) focus(rows.slice(0, i).map((r) => r.depth).lastIndexOf(depth - 1));
  };

  const keyOf = ({ node }: TreeRow<F>) => ("file" in node ? `${node.file.status} ${node.file.path}` : `/${node.folder}`);
  const [focused, setFocused] = useState<string | null>(null);
  const placeOf = (key: (row: TreeRow<F>) => boolean) => rows.findIndex(key);
  const stopAt = Math.max(0, focused !== null && placeOf((r) => keyOf(r) === focused) >= 0 ? placeOf((r) => keyOf(r) === focused) : placeOf(({ node }) => "file" in node && isActive(node.file)));

  return (
    <ul ref={list} className="files" role={tree ? "tree" : "listbox"} aria-label={label ?? t("inspect.files")} onKeyDown={(e) => moveFocus(e, ":scope > .file-row")}>
      {rows.map((row, i) => {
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
            />
          );
        }
        const open = !closed.has(node.folder);
        const buttons = folderActions?.(node.files);
        return (
          <li
            key={`/${node.folder}`}
            className="file-row folder-row"
            style={indent(place)}
            tabIndex={stop.on ? 0 : -1}
            onFocus={stop.onFocus}
            data-path={`${node.folder}/`}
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
            onContextMenu={(e) => ui.menu(e, [...(folderMenu?.(node.files) ?? []), { label: t("panels.copyPath"), icon: "copy", onClick: () => navigator.clipboard.writeText(node.folder) }])}
          >
            <span className="folder-sign"><Icon name="chevron-down" size={12} className={open ? "chevron" : "chevron closed"} /></span>
            <span className="file-name">{node.name}</span>
            <span className="folder-count" title={t("panels.files", { n: node.files.length })}>{number(node.files.length)}</span>
            <span className="spacer" />
            {buttons && <span className="file-actions" onClick={(e) => e.stopPropagation()}>{buttons}</span>}
          </li>
        );
      })}
    </ul>
  );
}
