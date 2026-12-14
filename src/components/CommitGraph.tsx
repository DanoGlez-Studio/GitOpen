import { useEffect, useMemo, useRef, useState } from "react";
import { CommitRow, GraphRow, relativeTime } from "../api";

export const ROW_HEIGHT = 30;
const LANE = 16;
const PAD = 10;
const MAX_LANES = 10;
const OVERSCAN = 12;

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

interface Props {
  commits: CommitRow[];
  headTarget: string | null;
  selected: string | null;
  onSelect: (id: string) => void;
  /** Scroll this commit into view whenever the value changes. */
  revealId: string | null;
}

export function CommitGraph({ commits, headTarget, selected, onSelect, revealId }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(800);

  const indexById = useMemo(() => new Map(commits.map((c, i) => [c.id, i])), [commits]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewport(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = scroller.current;
    const i = revealId ? indexById.get(revealId) : undefined;
    if (!el || i === undefined) return;
    const top = i * ROW_HEIGHT;
    if (top < el.scrollTop || top + ROW_HEIGHT > el.scrollTop + el.clientHeight) {
      el.scrollTop = top - el.clientHeight / 3;
    }
  }, [revealId, indexById]);

  // Arrow keys move the selection.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const cur = selected ? indexById.get(selected) ?? -1 : -1;
    const next = Math.max(0, Math.min(commits.length - 1, cur + (e.key === "ArrowDown" ? 1 : -1)));
    const id = commits[next]?.id;
    if (!id) return;
    onSelect(id);
    const el = scroller.current;
    if (el) {
      const top = next * ROW_HEIGHT;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (top + ROW_HEIGHT > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_HEIGHT - el.clientHeight;
    }
  };

  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(commits.length, Math.ceil((scrollTop + viewport) / ROW_HEIGHT) + OVERSCAN);

  // Size the graph to the lanes on screen, so one wide stretch of old history
  // doesn't squeeze every message.
  let maxLane = 0;
  for (let i = first; i < last; i++) {
    const g = commits[i].graph;
    maxLane = Math.max(maxLane, g.column);
    for (const s of g.segments) maxLane = Math.max(maxLane, s.from_col, s.to_col);
  }
  const graphWidth = PAD * 2 + Math.min(maxLane + 1, MAX_LANES) * LANE;

  return (
    <div className="commit-list" ref={scroller} tabIndex={0} onKeyDown={onKeyDown} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
      <div style={{ height: commits.length * ROW_HEIGHT, position: "relative" }}>
        {commits.slice(first, last).map((c, k) => {
          const i = first + k;
          return (
            <div
              key={c.id}
              className={`commit-row${c.id === selected ? " selected" : ""}`}
              style={{ top: i * ROW_HEIGHT, height: ROW_HEIGHT }}
              onClick={() => onSelect(c.id)}
            >
              <GraphCell row={c.graph} width={graphWidth} isHead={c.id === headTarget} isMerge={c.parents.length > 1} />
              <div className="commit-main">
                {c.refs.map((r) => (
                  <span key={r.kind + r.name} className={`ref ref-${r.kind}`} style={{ borderColor: laneColor(c.graph.color) }}>
                    {r.kind === "tag" ? "◆ " : ""}
                    {r.name}
                  </span>
                ))}
                <span className="commit-summary">{c.summary}</span>
              </div>
              <span className="commit-author" title={c.email}>{c.author}</span>
              <span className="commit-time">{relativeTime(c.time)}</span>
              <span className="commit-sha">{c.shortId}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
