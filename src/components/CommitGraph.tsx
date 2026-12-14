import { useEffect, useMemo, useRef, useState } from "react";
import { CommitRow, GraphRow, RefLabel, relativeTime } from "../api";
import { Avatar } from "./ui";

export const ROW_HEIGHT = 30;
const LANE = 16;
const PAD = 10;
const MAX_LANES = 10;
const OVERSCAN = 12;

/** Selection id for the "uncommitted changes" row. */
export const WIP = "WIP";

export const LANE_COLORS = [
  "#4f9dff", "#f5a524", "#3fcf8e", "#f06595", "#a78bfa",
  "#22c5d6", "#ff7b54", "#c3d33b", "#e879f9", "#94a3b8",
];

export const laneColor = (n: number) => LANE_COLORS[n % LANE_COLORS.length];

const laneX = (col: number) => PAD + col * LANE + LANE / 2;
const anchorY = (y: number) => (y * ROW_HEIGHT) / 2;

function GraphCell({ row, width, isHead, isMerge }: { row: GraphRow; width: number; isHead: boolean; isMerge: boolean }) {
  const cx = laneX(row.column);
  const cy = ROW_HEIGHT / 2;
  return (
    <svg className="graph-cell" width={width} height={ROW_HEIGHT}>
      {row.segments.map((s, i) => {
        const x1 = laneX(s.from_col), y1 = anchorY(s.from_y);
        const x2 = laneX(s.to_col), y2 = anchorY(s.to_y);
        const d = x1 === x2
          ? `M${x1} ${y1}L${x2} ${y2}`
          : `M${x1} ${y1}C${x1} ${(y1 + y2) / 2},${x2} ${(y1 + y2) / 2},${x2} ${y2}`;
        return <path key={i} d={d} stroke={laneColor(s.color)} strokeWidth={2} fill="none" />;
      })}
      {isHead && <circle cx={cx} cy={cy} r={8} fill="none" stroke={laneColor(row.color)} strokeWidth={2} />}
      <circle
        cx={cx}
        cy={cy}
        r={isMerge ? 3.5 : 5}
        fill={isMerge ? "var(--bg)" : laneColor(row.color)}
        stroke={laneColor(row.color)}
        strokeWidth={2}
      />
    </svg>
  );
}

function WipCell({ width, column, connect }: { width: number; column: number; connect: boolean }) {
  const cx = laneX(column);
  const cy = ROW_HEIGHT / 2;
  return (
    <svg className="graph-cell" width={width} height={ROW_HEIGHT}>
      {connect && <path d={`M${cx} ${cy}L${cx} ${ROW_HEIGHT}`} stroke="var(--muted)" strokeWidth={2} strokeDasharray="3 3" />}
      <circle cx={cx} cy={cy} r={5.5} fill="var(--bg)" stroke="var(--muted)" strokeWidth={2} strokeDasharray="2.5 2" />
    </svg>
  );
}

export interface WipSummary {
  files: number;
  conflicts: number;
}

interface Props {
  commits: CommitRow[];
  headTarget: string | null;
  wip: WipSummary | null;
  selected: string | null;
  onSelect: (id: string) => void;
  /** Scroll this row into view whenever the object changes. */
  reveal: { id: string } | null;
  /** Ids of commits that match the search, or null when not searching. */
  matches: Set<string> | null;
  onCommitMenu: (e: React.MouseEvent, c: CommitRow) => void;
  onRefMenu: (e: React.MouseEvent, r: RefLabel, c: CommitRow) => void;
  onWipMenu: (e: React.MouseEvent) => void;
  /** Double-click on a row: check out its branch, if it has one. */
  onActivate: (c: CommitRow) => void;
}

export function CommitGraph(p: Props) {
  const { commits, headTarget, wip, selected } = p;
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(800);

  const offset = wip ? 1 : 0;
  const total = commits.length + offset;

  const indexById = useMemo(() => {
    const m = new Map(commits.map((c, i) => [c.id, i + offset]));
    if (wip) m.set(WIP, 0);
    return m;
  }, [commits, offset, wip]);

  const headIndex = headTarget ? commits.findIndex((c) => c.id === headTarget) : -1;
  const headColumn = headIndex >= 0 ? commits[headIndex].graph.column : 0;

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewport(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const scrollToIndex = (i: number, center = false) => {
    const el = scroller.current;
    if (!el) return;
    const top = i * ROW_HEIGHT;
    if (top < el.scrollTop || top + ROW_HEIGHT > el.scrollTop + el.clientHeight) {
      el.scrollTop = center ? top - el.clientHeight / 3 : top < el.scrollTop ? top : top + ROW_HEIGHT - el.clientHeight;
    }
  };

  useEffect(() => {
    const i = p.reveal ? indexById.get(p.reveal.id) : undefined;
    if (i !== undefined) scrollToIndex(i, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.reveal]);

  const idAt = (i: number) => (wip && i === 0 ? WIP : commits[i - offset]?.id);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const cur = selected ? indexById.get(selected) ?? -1 : -1;
    const next = Math.max(0, Math.min(total - 1, cur + (e.key === "ArrowDown" ? 1 : -1)));
    const id = idAt(next);
    if (!id) return;
    p.onSelect(id);
    scrollToIndex(next);
  };

  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(total, Math.ceil((scrollTop + viewport) / ROW_HEIGHT) + OVERSCAN);

  // Size the graph to the lanes on screen, so one wide stretch of old history
  // doesn't squeeze every message.
  let maxLane = wip ? headColumn : 0;
  for (let i = Math.max(first, offset); i < last; i++) {
    const g = commits[i - offset].graph;
    maxLane = Math.max(maxLane, g.column);
    for (const s of g.segments) maxLane = Math.max(maxLane, s.from_col, s.to_col);
  }
  const graphWidth = PAD * 2 + Math.min(maxLane + 1, MAX_LANES) * LANE;

  const rows = [];
  for (let i = first; i < last; i++) {
    if (wip && i === 0) {
      rows.push(
        <div
          key={WIP}
          className={`commit-row wip-row${selected === WIP ? " selected" : ""}`}
          style={{ top: 0, height: ROW_HEIGHT }}
          onClick={() => p.onSelect(WIP)}
          onContextMenu={p.onWipMenu}
        >
          <WipCell width={graphWidth} column={headColumn} connect={headIndex === 0} />
          <div className="commit-main">
            <span className="wip-label">// Cambios sin confirmar</span>
            <span className="pill">{wip.files} {wip.files === 1 ? "archivo" : "archivos"}</span>
            {wip.conflicts > 0 && <span className="pill danger">{wip.conflicts} en conflicto</span>}
          </div>
        </div>,
      );
      continue;
    }
    const c = commits[i - offset];
    const dim = p.matches !== null && !p.matches.has(c.id);
    const hit = p.matches !== null && p.matches.has(c.id);
    rows.push(
      <div
        key={c.id}
        className={`commit-row${c.id === selected ? " selected" : ""}${dim ? " dim" : ""}${hit ? " hit" : ""}`}
        style={{ top: i * ROW_HEIGHT, height: ROW_HEIGHT }}
        onClick={() => p.onSelect(c.id)}
        onDoubleClick={() => p.onActivate(c)}
        onContextMenu={(e) => p.onCommitMenu(e, c)}
      >
        <GraphCell row={c.graph} width={graphWidth} isHead={c.id === headTarget} isMerge={c.parents.length > 1} />
        <div className="commit-main">
          {c.refs.map((r) => (
            <span
              key={r.kind + r.name}
              className={`ref ref-${r.kind}`}
              style={{ borderColor: laneColor(c.graph.color) }}
              title={r.kind === "remote" ? `Rama remota ${r.name}` : r.kind === "tag" ? `Etiqueta ${r.name}` : `Rama ${r.name}`}
              onContextMenu={(e) => {
                e.stopPropagation();
                p.onRefMenu(e, r, c);
              }}
            >
              {r.kind === "tag" ? "◆ " : r.kind === "head" ? "✓ " : ""}
              {r.name}
            </span>
          ))}
          <span className="commit-summary">{c.summary}</span>
        </div>
        <span className="commit-author" title={c.email}>
          <Avatar name={c.author} email={c.email} size={18} />
          <span className="commit-author-name">{c.author}</span>
        </span>
        <span className="commit-time" title={new Date(c.time * 1000).toLocaleString("es")}>{relativeTime(c.time)}</span>
        <span className="commit-sha">{c.shortId}</span>
      </div>,
    );
  }

  return (
    <div className="commit-list" ref={scroller} tabIndex={0} onKeyDown={onKeyDown} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
      <div style={{ height: total * ROW_HEIGHT, position: "relative" }}>{rows}</div>
    </div>
  );
}
