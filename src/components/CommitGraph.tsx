import { CSSProperties, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CommitRow, GraphRow, PullRequest, RefLabel, fullDate, relativeTime, UNKNOWN } from "../api";
import { isCombo } from "../commands/keys";
import { dragClass, Dragging } from "../drag";
import { commitOf, History } from "../history";
import { Key, t, useLanguage } from "../i18n";
import type { RemotePage } from "../forge";
import { laneColor, laneText } from "../lanes";
import { Icon } from "./icons";
import { pullTitle, PullSign } from "./PullSection";
import { Avatar, isModClick, Pill } from "./ui";

export const ROW_HEIGHT = 34;
const LANE = 22;
const PAD = 12;
const NODE = 6;
const STROKE = 3;
const MIN_LANES = 3;
const MAX_LANES = 10;
const OVERSCAN = 12;
/** Rows left to load below the screen before asking for more. */
const AHEAD = 1500;
/** New rows come in one after another, up to this many. */
const STAGGERED = 8;

/** Selection id for the "uncommitted changes" row. */
export const WIP = "WIP";

const laneX = (col: number) => PAD + col * LANE + LANE / 2;
const anchorY = (y: number) => (y * ROW_HEIGHT) / 2;
const cy = ROW_HEIGHT / 2;

interface CellProps {
  row: GraphRow;
  width: number;
  isHead: boolean;
  isMerge: boolean;
  /** Draw the dashed line that comes from the "uncommitted changes" row. */
  belowWip: boolean;
  pop: boolean;
}

function GraphCell({ row, width, isHead, isMerge, belowWip, pop }: CellProps) {
  const cx = laneX(row.column);
  const color = laneColor(row.color);
  return (
    <svg className="graph-cell" width={width} height={ROW_HEIGHT} aria-hidden="true">
      {belowWip && <path d={`M${cx} 0V${cy}`} stroke="var(--mut)" strokeWidth={1.6} strokeDasharray="3 3" />}
      {row.segments.map(([fromCol, fromY, toCol, toY, lane], i) => {
        const x1 = laneX(fromCol), y1 = anchorY(fromY);
        const x2 = laneX(toCol), y2 = anchorY(toY);
        const d = x1 === x2
          ? `M${x1} ${y1}L${x2} ${y2}`
          : `M${x1} ${y1}C${x1} ${(y1 + y2) / 2},${x2} ${(y1 + y2) / 2},${x2} ${y2}`;
        return <path key={i} d={d} stroke={laneColor(lane)} strokeWidth={STROKE} strokeLinecap="round" fill="none" />;
      })}
      {isHead && <circle cx={cx} cy={cy} r={11.5} fill="none" stroke={color} strokeOpacity={0.35} strokeWidth={STROKE} />}
      {pop && <circle className="halo" cx={cx} cy={cy} r={8} fill="none" stroke={color} strokeWidth={STROKE} />}
      <g className={pop ? "node pop" : "node"}>
        <circle cx={cx} cy={cy} r={NODE} fill="var(--bg)" stroke={color} strokeWidth={STROKE} />
        {isMerge && <circle cx={cx} cy={cy} r={2.2} fill={color} />}
      </g>
    </svg>
  );
}

function WipCell({ width, column, connect, conflicts }: { width: number; column: number; connect: boolean; conflicts: boolean }) {
  const cx = laneX(column);
  return (
    <svg className="graph-cell" width={width} height={ROW_HEIGHT} aria-hidden="true">
      {connect && <path d={`M${cx} ${cy}V${ROW_HEIGHT}`} stroke="var(--mut)" strokeWidth={1.6} strokeDasharray="3 3" />}
      <circle cx={cx} cy={cy} r={NODE} fill="var(--bg)" stroke={conflicts ? "var(--bad)" : "var(--mut)"} strokeWidth={1.8} strokeDasharray="2.5 2" />
    </svg>
  );
}

const REF_TITLE: Record<RefLabel["kind"], Key> = { head: "panels.refHead", local: "panels.refLocal", remote: "panels.refRemote", tag: "panels.refTag" };

/** The open pull requests by branch (see `pullsByBranch`), and where they are. */
export interface PullMarks {
  home: RemotePage;
  byBranch: Map<string, PullRequest>;
}

/** A branch or tag, in the color of its lane. */
/** The full name of a branch's label, to drag it. Not for tags, nor for a detached HEAD. */
const refOf = (r: RefLabel, detached: boolean) =>
  r.kind === "remote" ? `refs/remotes/${r.name}` : r.kind === "local" || (r.kind === "head" && !detached) ? `refs/heads/${r.name}` : undefined;

function RefChip({ r, lane, pop, pulls, drag, detached, onContextMenu, onPull }: { r: RefLabel; lane: number; pop: boolean; pulls: PullMarks | null; drag: Dragging | null; detached: boolean; onContextMenu: (e: React.MouseEvent) => void; onPull: (p: PullRequest) => void }) {
  const pull = r.kind === "tag" ? undefined : pulls?.byBranch.get(`${r.kind === "remote" ? "remote" : "local"}:${r.name}`);
  const ref = refOf(r, detached);
  return (
    <span
      data-ref={ref}
      className={`ref ref-${r.kind}${pop && r.kind === "head" ? " pop" : ""}${ref ? dragClass(drag, { kind: "branch", ref }) : ""}`}
      style={{ "--lane": laneColor(lane), "--lane-tx": laneText(lane) } as CSSProperties}
      title={t(REF_TITLE[r.kind], { name: r.name })}
      onContextMenu={onContextMenu}
    >
      {r.kind === "head" && <Icon name="check" size={11} />}
      {r.kind === "tag" && <Icon name="tag" size={11} />}
      <span>{r.name}</span>
      {pull && (
        <span
          className="pull-mark"
          role="img"
          aria-label={pullTitle(pull, pulls!.home)}
          title={pullTitle(pull, pulls!.home)}
          onClick={(e) => {
            e.stopPropagation();
            onPull(pull);
          }}
        >
          <PullSign pull={pull} size={10} />
        </span>
      )}
    </span>
  );
}

export interface WipSummary {
  files: number;
  conflicts: number;
}

/** Where the graph was, for when it comes back from a diff or the history is read again. */
export interface GraphView {
  /** The first row on screen, and the commit it has; null if it wasn't loaded or it isn't one. */
  row: number;
  id: string | null;
  /** How much of that row is out of sight. */
  shift: number;
  /** The last `reveal` it has gone to. */
  revealed: { id: string } | null;
}

interface Handlers {
  onSelect: (id: string) => void;
  /** ⌘ or Ctrl + click: compare it with the selected one. */
  onCompare: (id: string) => void;
  onCommitMenu: (e: React.MouseEvent, c: CommitRow) => void;
  onRefMenu: (e: React.MouseEvent, r: RefLabel, c: CommitRow) => void;
  onWipMenu: (e: React.MouseEvent) => void;
  /** Double-click on a row: check out its branch, if it has one. */
  onActivate: (c: CommitRow) => void;
  /** A click on the mark of a branch's pull request. */
  onPull: (p: PullRequest) => void;
}

interface Props extends Handlers {
  log: History;
  /** Kept by whoever draws the graph, which comes and goes. */
  view: React.RefObject<GraphView>;
  /** The commits up to this position are about to be needed. */
  onNeed: (index: number) => void;
  headTarget: string | null;
  /** The current branch: switching to another one makes its node bounce. */
  headName: string | null;
  wip: WipSummary | null;
  selected: string | null;
  /** Scroll this row into view whenever the object changes. */
  reveal: { id: string } | null;
  /** Ids of commits that match the search, or null when not searching. */
  matches: Set<string> | null;
  /** Commits that just arrived from a remote, newest first. */
  fresh: string[];
  pulls: PullMarks | null;
  drag: Dragging | null;
}

interface RowProps {
  c: CommitRow;
  top: number;
  /** Of the whole list: only the rows on screen are in the page. */
  total: number;
  graphWidth: number;
  /** How many branches and tags to show before summing up the rest. */
  maxRefs: number;
  selected: boolean;
  match: boolean | null;
  isHead: boolean;
  belowWip: boolean;
  pop: boolean;
  /** Position among the commits that just arrived, or -1. */
  fresh: number;
  pulls: PullMarks | null;
  /** Null while nothing is dragged. */
  drag: Dragging | null;
  detached: boolean;
  handlers: React.RefObject<Handlers>;
}

// Scrolling only mounts the rows that come into view; the rest stay as they are.
const Row = memo(function Row({ c, top, total, graphWidth, maxRefs, selected, match, isHead, belowWip, pop, fresh, pulls, drag, detached, handlers }: RowProps) {
  useLanguage();
  const rest = c.refs.slice(maxRefs);
  return (
    <div
      id={`commit-${c.id}`}
      data-commit={c.id}
      role="option"
      aria-selected={selected}
      aria-posinset={top / ROW_HEIGHT + 1}
      aria-setsize={total}
      className={`commit-row${match === false ? " dim" : ""}${match ? " hit" : ""}${fresh >= 0 ? " fresh" : ""}${dragClass(drag, { kind: "commit", id: c.id }, drag?.what.kind === "commit")}`}
      style={{ top, height: ROW_HEIGHT, animationDelay: fresh > 0 ? `${Math.min(fresh, STAGGERED) * 30}ms` : undefined }}
      onClick={(e) => (isModClick(e) ? handlers.current.onCompare(c.id) : handlers.current.onSelect(c.id))}
      onDoubleClick={() => handlers.current.onActivate(c)}
      onContextMenu={(e) => handlers.current.onCommitMenu(e, c)}
    >
      <GraphCell row={c.graph} width={graphWidth} isHead={isHead} isMerge={c.parents.length > 1} belowWip={belowWip} pop={pop} />
      <div className="commit-main">
        {c.refs.slice(0, maxRefs).map((r) => (
          <RefChip
            key={r.kind + r.name}
            r={r}
            lane={c.graph.color}
            pop={pop}
            pulls={pulls}
            drag={drag}
            detached={detached}
            onPull={(p) => handlers.current.onPull(p)}
            onContextMenu={(e) => {
              e.stopPropagation();
              handlers.current.onRefMenu(e, r, c);
            }}
          />
        ))}
        {rest.length > 0 && <span className="ref ref-more" title={rest.map((r) => r.name).join("\n")}>+{rest.length}</span>}
        <span className="commit-summary">{c.summary}</span>
      </div>
      <span className="commit-author col-author" title={c.email || UNKNOWN}>
        <Avatar name={c.author} email={c.email} size={18} />
        <span>{c.author || UNKNOWN}</span>
      </span>
      <span className="commit-time col-time" title={fullDate(c.time)}>{relativeTime(c.time)}</span>
      <span className="commit-sha col-sha">{c.shortId}</span>
    </div>
  );
});

/** True for a moment after `name` changes, but not the first time it is known. */
function usePop(name: string | null): boolean {
  const last = useRef(name);
  const [pop, setPop] = useState(false);
  useEffect(() => {
    if (last.current === name) return;
    last.current = name;
    setPop(true);
    const timer = setTimeout(() => setPop(false), 700);
    return () => clearTimeout(timer);
  }, [name]);
  return pop;
}

export function CommitGraph(p: Props) {
  const { log, headTarget, wip, selected, view } = p;
  const { commits } = log;
  const scroller = useRef<HTMLDivElement>(null);
  const [firstVisible, setFirstVisible] = useState(0);
  const [viewport, setViewport] = useState({ width: 800, height: 800 });
  const pop = usePop(p.headName);
  const handlers = useRef<Handlers>(p);
  handlers.current = p;

  const offset = wip ? 1 : 0;
  // The ones not loaded yet have their place too, so loading them moves nothing.
  const total = log.total + offset;
  const hasWip = wip !== null;

  const rowOf = (id: string): number | undefined => {
    if (id === WIP) return wip ? 0 : undefined;
    return commitOf(log, id) && log.index.get(id)! + offset;
  };

  const head = commitOf(log, headTarget);
  const headFirst = !!head && head === commits[0];
  const headColumn = head?.graph.column ?? 0;

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewport({ width: el.clientWidth, height: el.clientHeight }));
    ro.observe(el);
    // What was in its place took the focus away with it.
    if (document.activeElement === document.body) el.focus({ preventScroll: true });
    return () => ro.disconnect();
  }, []);

  const remember = (el: HTMLElement) => {
    const row = Math.floor(el.scrollTop / ROW_HEIGHT);
    Object.assign(view.current, { row, id: commits[row - offset]?.id ?? null, shift: el.scrollTop - row * ROW_HEIGHT });
    setFirstVisible(row);
  };

  // Back to where it was: the same commit in the same place, even if others have
  // come in above it. Only at the very top new commits push the rest down.
  const drawn = useRef<{ log: History; offset: number } | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    const before = drawn.current;
    drawn.current = { log, offset };
    if (!el) return;
    if (before && before.log.index === log.index && before.offset === offset) {
      // The rows on screen may have just been loaded.
      if (!view.current.id) remember(el);
      return;
    }
    const { row, id, shift } = view.current;
    el.scrollTop = (row === 0 ? 0 : ((id ? rowOf(id) : undefined) ?? row)) * ROW_HEIGHT + shift;
    remember(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [log, offset]);

  const scrollToIndex = (i: number, center = false) => {
    const el = scroller.current;
    if (!el) return;
    const top = i * ROW_HEIGHT;
    if (top < el.scrollTop || top + ROW_HEIGHT > el.scrollTop + el.clientHeight) {
      el.scrollTop = center ? top - el.clientHeight / 3 : top < el.scrollTop ? top : top + ROW_HEIGHT - el.clientHeight;
      // Without waiting for the browser to say so, which it does late, or never in the background.
      remember(el);
    }
  };

  useEffect(() => {
    if (!p.reveal || p.reveal === view.current.revealed) return;
    view.current.revealed = p.reveal;
    const i = rowOf(p.reveal.id);
    if (i !== undefined) scrollToIndex(i, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.reveal]);

  const idAt = (i: number) => (wip && i === 0 ? WIP : commits[i - offset]?.id);

  const held = useRef(false);
  const onKeyDown = (e: React.KeyboardEvent) => {
    const page = Math.max(1, Math.floor(viewport.height / ROW_HEIGHT) - 1);
    // The end is the last one loaded: going there loads more.
    const last = commits.length + offset - 1;
    const cur = selected ? rowOf(selected) ?? -1 : -1;
    const to = { ArrowDown: cur + 1, ArrowUp: cur - 1, PageDown: cur + page, PageUp: cur - page, Home: 0, End: last }[e.key];
    if (to === undefined || isCombo(e)) return;
    e.preventDefault();
    const next = Math.max(0, Math.min(last, to));
    const id = idAt(next);
    if (!id) return;
    held.current = e.repeat;
    p.onSelect(id);
    scrollToIndex(next);
  };

  const first = Math.max(0, firstVisible - OVERSCAN);
  const last = Math.min(total, firstVisible + Math.ceil(viewport.height / ROW_HEIGHT) + 1 + OVERSCAN);

  const { onNeed } = p;
  const needed = Math.min(last + AHEAD, total) - offset - 1;
  useEffect(() => {
    if (needed >= commits.length) onNeed(needed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needed, log]);

  // Size the graph to the lanes on screen, so one wide stretch of old history
  // doesn't squeeze every message, and never let it take most of the width.
  let maxLane = wip ? headColumn : 0;
  for (let i = Math.max(first, offset); i < last; i++) {
    const g = commits[i - offset]?.graph;
    if (!g) break;
    maxLane = Math.max(maxLane, g.column);
    for (const [fromCol, , toCol] of g.segments) maxLane = Math.max(maxLane, fromCol, toCol);
  }
  const room = Math.max(MIN_LANES, Math.min(MAX_LANES, Math.floor((viewport.width * 0.4) / LANE)));
  const graphWidth = PAD * 2 + Math.min(maxLane + 1, room) * LANE;

  // One highlight that slides to the row just picked. It jumps instead when an
  // arrow key is held down, and when the rows move under the same selection.
  const selIndex = selected ? rowOf(selected) ?? -1 : -1;
  const mark = useRef({ id: selected, index: selIndex, slide: false });
  if (mark.current.id !== selected) mark.current = { id: selected, index: selIndex, slide: mark.current.index >= 0 && !held.current };
  else if (mark.current.index !== selIndex) mark.current = { id: selected, index: selIndex, slide: false };

  const freshAt = useMemo(() => new Map(p.fresh.map((id, i) => [id, i])), [p.fresh]);

  const rows = [];
  for (let i = first; i < last; i++) {
    if (wip && i === 0) {
      rows.push(
        <div
          key={WIP}
          id={`commit-${WIP}`}
          role="option"
          aria-selected={selected === WIP}
          className="commit-row"
          style={{ top: 0, height: ROW_HEIGHT }}
          onClick={() => p.onSelect(WIP)}
          onContextMenu={p.onWipMenu}
        >
          <WipCell width={graphWidth} column={headColumn} connect={headFirst} conflicts={wip.conflicts > 0} />
          <div className="commit-main">
            <span className="wip-label">{t("panels.uncommittedChanges")}</span>
            <Pill>{t("panels.files", { n: wip.files })}</Pill>
            {wip.conflicts > 0 && <Pill tone="bad">{t("panels.inConflict", { n: wip.conflicts })}</Pill>}
          </div>
        </div>,
      );
      continue;
    }
    const c = commits[i - offset];
    if (!c) {
      rows.push(
        <div key={i} className="commit-row loading" style={{ top: i * ROW_HEIGHT, height: ROW_HEIGHT }} aria-hidden="true">
          <i style={{ width: 12 }} />
          <i style={{ width: [240, 300, 200, 340, 260, 220][i % 6] }} />
        </div>,
      );
      continue;
    }
    const isHead = c.id === headTarget;
    rows.push(
      <Row
        key={c.id}
        c={c}
        top={i * ROW_HEIGHT}
        total={total}
        graphWidth={graphWidth}
        maxRefs={viewport.width > 900 ? 4 : 2}
        selected={c.id === selected}
        match={p.matches && p.matches.has(c.id)}
        isHead={isHead}
        belowWip={hasWip && isHead && headFirst}
        pop={pop && isHead}
        fresh={freshAt.get(c.id) ?? -1}
        pulls={p.pulls}
        drag={p.drag}
        detached={!p.headName}
        handlers={handlers}
      />,
    );
  }

  return (
    <div
      className="commit-list"
      ref={scroller}
      role="listbox"
      aria-label={t("panels.history")}
      aria-activedescendant={selIndex >= first && selIndex < last ? `commit-${selected}` : undefined}
      tabIndex={0}
      data-autoscroll=""
      onKeyDown={onKeyDown}
      onKeyUp={() => (held.current = false)}
      onScroll={(e) => remember(e.currentTarget)}
    >
      <div className="commit-rows" style={{ height: total * ROW_HEIGHT }}>
        {selIndex >= 0 && (
          <div className={`selection${mark.current.slide ? " slide" : ""}`} style={{ height: ROW_HEIGHT, transform: `translateY(${selIndex * ROW_HEIGHT}px)` }} />
        )}
        {rows}
      </div>
    </div>
  );
}
