import { CSSProperties, memo, ReactNode, RefObject, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { DiffLine, FileDiff, FileSides } from "../api";
import { highlight, languageOf, Token } from "../diff/highlight";
import { Cell, changeStarts, layout, pieces, Shown, ViewRow } from "../diff/layout";
import { wordRanges } from "../diff/pairs";
import { between, change, pickable, Picked, Side } from "../diff/picks";
import { t, useLanguage } from "../i18n";
import { IconButton } from "./ui";

/** Rows are drawn in blocks, and only the blocks near the screen: a diff can have 20,000. */
const BLOCK = 60;
const ROW = 21;
const HEAD = 34;
/** How far beyond the screen rows are drawn, and how often that is worked out again. */
const MARGIN = 1200;
const STEP = 300;
/** Lines each press of "show more" adds. */
const MORE = 20;
/** Below this width two columns are too narrow to read. */
const SPLIT_WIDTH = 600;
/** Comparing words is for reading; nobody reads a hunk this long word by word. */
const MAX_WORD_LINES = 4000;

const LINE_CLASS: Record<string, string> = {
  "+": "ln-add",
  "-": "ln-del",
  "\\": "ln-meta",
  "<": "ln-ours",
  ">": "ln-theirs",
  "|": "ln-base",
  "=": "ln-marker",
};

const SIGN: Record<string, string> = { "\\": "", "<": "‹", ">": "›", "|": "", "=": "" };

export interface DiffNav {
  /** Scroll to the next (1) or previous (-1) run of changes. */
  go: (step: 1 | -1) => void;
}

interface Props {
  diff: FileDiff;
  /** Both whole versions of the file, once they are read. */
  sides: FileSides | null;
  split: boolean;
  wrap: boolean;
  /** The buttons of a hunk. */
  actions: (hunk: number) => ReactNode;
  nav: RefObject<DiffNav | null>;
  picked: Picked;
  /** Left out where lines can't be staged one by one. */
  onPick?: (picked: Picked) => void;
}

const linesOf = (text: string | null) => {
  if (text === null) return null;
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
};

/** The colours of one version of the file. They arrive later, and only for the text they were made from. */
function useColours(text: string | null, path: string): Token[][] | null {
  const [done, setDone] = useState<{ text: string; tokens: Token[][] | null } | null>(null);
  useEffect(() => {
    const lang = languageOf(path);
    if (text === null || !lang) return;
    let live = true;
    highlight(text, lang).then((tokens) => live && setDone({ text, tokens }));
    return () => {
      live = false;
    };
  }, [text, path]);
  return done && done.text === text ? done.tokens : null;
}

export function DiffBody({ diff, sides, split: wantSplit, wrap: wantWrap, actions, nav, picked, onPick }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [view, setView] = useState({ top: 0, height: 800 });
  // In steps, so that scrolling a few lines draws nothing new.
  const look = useCallback(() => {
    const { scrollTop, clientHeight } = scroller.current!;
    const top = Math.floor(scrollTop / STEP) * STEP;
    setView((v) => (v.top === top && v.height === clientHeight ? v : { top, height: clientHeight }));
  }, []);
  useLayoutEffect(() => {
    const el = scroller.current!;
    const measure = () => {
      setWidth(el.clientWidth);
      look();
    };
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    measure();
    return () => watch.disconnect();
  }, [look]);

  const split = wantSplit && !diff.conflict && width >= SPLIT_WIDTH;
  // Two columns can't scroll sideways on their own, so their lines always wrap.
  const wrap = wantWrap || split;

  const oldText = sides?.old ?? null;
  const newText = sides?.new ?? null;
  const oldFile = useMemo(() => linesOf(oldText), [oldText]);
  const newFile = useMemo(() => linesOf(newText), [newText]);
  const oldColours = useColours(oldText, diff.oldPath ?? diff.path);
  const newColours = useColours(newText, diff.path);

  const [shown, setShown] = useState<Record<number, Shown>>({});
  // The hunks moved: what was shown around them is somewhere else.
  const outline = diff.hunks.map((h) => h.header).join("\n");
  const [shownFor, setShownFor] = useState(outline);
  if (shownFor !== outline) {
    setShownFor(outline);
    setShown({});
  }

  const rows = useMemo(() => layout(diff.hunks, { split, file: newFile, shown }), [diff, split, newFile, shown]);
  const starts = useMemo(() => changeStarts(rows), [rows]);
  // Measured heights are only good for the same rows, at the same width.
  const heights = useRef(new Map<number, number>());
  const measuredFor = useRef<unknown[]>([]);
  if (measuredFor.current[0] !== rows || measuredFor.current[1] !== wrap || (wrap && measuredFor.current[2] !== width)) {
    measuredFor.current = [rows, wrap, width];
    heights.current = new Map();
  }

  // The words of a hunk are compared the first time it is on screen.
  const wordsOf = useMemo(() => {
    const cache = new Map<number, ReturnType<typeof wordRanges>>();
    return (hunk: number) => {
      let words = cache.get(hunk);
      if (!words) {
        const { lines } = diff.hunks[hunk];
        words = diff.conflict || lines.length > MAX_WORD_LINES ? new Map() : wordRanges(lines);
        cache.set(hunk, words);
      }
      return words;
    };
  }, [diff]);

  const coloursOf = useCallback(
    (line: DiffLine) => {
      const [n, file, colours] = line.newNo !== null ? [line.newNo, newFile, newColours] : [line.oldNo, oldFile, oldColours];
      // The file may have changed after the diff was made: colours only for the same text.
      return n !== null && file?.[n - 1] === line.text ? colours?.[n - 1] : undefined;
    },
    [newFile, oldFile, newColours, oldColours],
  );

  const more = useCallback((gap: number, side: keyof Shown) => {
    setShown((s) => {
      const now = s[gap] ?? { top: 0, bottom: 0 };
      return { ...s, [gap]: { ...now, [side]: now[side] + MORE } };
    });
  }, []);

  const columns = useMemo(() => {
    if (wrap) return 0;
    let longest = 0;
    for (const r of rows) if (r.type === "line") longest = Math.max(longest, r.cell.line.text.length + 3 * (r.cell.line.text.split("\t").length - 1));
    return longest;
  }, [rows, wrap]);

  /** Bring a row to the middle of the screen, drawing it first if it isn't. */
  const show = (target: number) => {
    const el = scroller.current!;
    const find = () => el.querySelector(`[data-row="${target}"]`);
    if (!find()) {
      let y = 0;
      for (let b = 0; b < Math.floor(target / BLOCK); b++) y += heights.current.get(b) ?? estimate(rows, b);
      el.scrollTop = y;
      flushSync(look);
    }
    find()?.scrollIntoView({ block: "center" });
  };

  const current = useRef(-1);
  useImperativeHandle(nav, () => ({
    go: (step) => {
      const box = scroller.current!.getBoundingClientRect();
      const visible = [...scroller.current!.querySelectorAll<HTMLElement>("[data-row]")].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.bottom > box.top && r.top < box.bottom;
      });
      const on = visible.map((el) => Number(el.dataset.row));
      // From the change last jumped to while it is in view; otherwise from what is on screen.
      const from = on.includes(current.current) ? current.current : step > 0 ? (on[0] ?? 0) - 1 : (on[on.length - 1] ?? 0) + 1;
      const target = step > 0 ? starts.find((i) => i > from) : starts.filter((i) => i < from).pop();
      if (target === undefined) return;
      current.current = target;
      show(target);
    },
  }));

  // Choosing lines: click or drag over the line numbers, Shift to reach from the last one,
  // or the arrows and the space bar.
  const anchor = useRef<{ row: number; side: Side | null } | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  useEffect(() => {
    anchor.current = null;
    setCursor(null);
    // Rows are counted from the top: showing more lines moves them.
  }, [diff, split, shown]);

  const spot = (el: Element | null | undefined) => {
    const row = el?.closest<HTMLElement>("[data-row]");
    if (!row || !scroller.current?.contains(row)) return null;
    const side: Side | null = !split ? null : el!.closest(".d-half.left") ? "left" : "right";
    return { row: Number(row.dataset.row), side };
  };

  const startPicking = (e: React.PointerEvent) => {
    const el = e.target as Element;
    if (!onPick || e.button !== 0 || !el.closest(".ln-no, .ln-sign")) return;
    const at = spot(el);
    if (!at) return;
    const own = pickable(rows[at.row], at.side);
    if (e.shiftKey && anchor.current) {
      onPick(change(picked, between(rows, anchor.current.row, at.row, anchor.current.side), true));
      return;
    }
    if (!own.length) return;
    e.preventDefault();
    scroller.current!.focus({ preventScroll: true });
    anchor.current = at;
    setCursor(at.row);
    // Dragging gives every line the state that the first one takes.
    const on = !own.every((k) => picked.has(k));
    const base = picked;
    onPick(change(base, own, on));
    const move = (m: PointerEvent) => {
      const box = scroller.current!.getBoundingClientRect();
      if (m.clientY > box.bottom - 24) scroller.current!.scrollTop += ROW;
      if (m.clientY < box.top + 24) scroller.current!.scrollTop -= ROW;
      const to = spot(document.elementFromPoint(box.left + 20, Math.max(box.top + 2, Math.min(box.bottom - 2, m.clientY))));
      if (to) onPick(change(base, between(rows, at.row, to.row, at.side), on));
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  };

  const pickWithKeys = (e: React.KeyboardEvent) => {
    if (!onPick || e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (step) {
      const from = cursor ?? (step > 0 ? -1 : rows.length);
      let next = from + step;
      while (next >= 0 && next < rows.length && !pickable(rows[next]).length) next += step;
      if (!rows[next]) return;
      e.preventDefault();
      if (e.shiftKey && cursor !== null) onPick(change(picked, between(rows, cursor, next, null), true));
      anchor.current = { row: next, side: null };
      setCursor(next);
      show(next);
    } else if (e.key === " " && cursor !== null) {
      e.preventDefault();
      const own = pickable(rows[cursor]);
      onPick(change(picked, own, !own.every((k) => picked.has(k))));
    }
  };

  // Selecting text in one column must not pick up the other.
  const [side, setSide] = useState<"left" | "right" | null>(null);

  const renderRow = (row: ViewRow, i: number) => {
    if (row.type === "head") {
      const { header: numbers, lines } = diff.hunks[row.hunk];
      const conflicts = diff.conflict ? lines.filter((l) => l.kind === "=" && l.text.startsWith("<<<<<<<")).length : 0;
      const header = !diff.conflict ? numbers : conflicts ? t("diff.conflictCount", { n: conflicts }) : t("diff.currentContent");
      return (
        <div key={i} data-row={i} className="d-head">
          {row.hidden > 0 && (
            <span className="d-more">
              {row.hunk > 0 && <IconButton icon="arrow-down" size={24} iconSize={13} label={t("diff.moreBelowPrevious")} onClick={() => more(row.hunk, "top")} />}
              <IconButton icon="arrow-up" size={24} iconSize={13} label={t("diff.moreAbove")} onClick={() => more(row.hunk, "bottom")} />
            </span>
          )}
          <span className="mono" title={header}>{header}</span>
          {actions(row.hunk)}
        </div>
      );
    }
    if (row.type === "tail")
      return (
        <div key={i} data-row={i} className="d-head">
          <span className="d-more"><IconButton icon="arrow-down" size={24} iconSize={13} label={t("diff.moreBelow")} onClick={() => more(diff.hunks.length, "top")} /></span>
          <span className="mono">{t("diff.hiddenLines", { n: row.hidden })}</span>
        </div>
      );

    const pick = (side: Side | null) => {
      const keys = onPick ? pickable(row, side) : [];
      return `${keys.length ? " can-pick" : ""}${keys.length && keys.every((k) => picked.has(k)) ? " picked" : ""}${keys.length && cursor === i ? " at" : ""}`;
    };
    const option = onPick && pickable(row).length ? { role: "option", id: `row-${i}`, "aria-selected": pickable(row).every((k) => picked.has(k)) } : {};
    const words = (c: Cell) => (row.hunk !== null && c.index !== null ? wordsOf(row.hunk).get(c.index) : undefined);
    if (row.type === "line") {
      const { line } = row.cell;
      return (
        <div key={i} data-row={i} {...option} className={`d-row ${diff.conflict ? "one " : ""}${LINE_CLASS[line.kind] ?? ""}${pick(null)}`}>
          {!diff.conflict && <span className="ln-no">{line.oldNo ?? ""}</span>}
          <span className="ln-no">{line.newNo ?? ""}</span>
          <LineText line={line} tokens={coloursOf(line)} words={words(row.cell)} />
        </div>
      );
    }
    return (
      <div key={i} data-row={i} {...option} className="d-row two">
        {(["left", "right"] as const).map((s) => {
          const c = row[s];
          if (!c) return <div key={s} className="d-half none" />;
          return (
            <div key={s} className={`d-half ${s} ${LINE_CLASS[c.line.kind] ?? ""}${pick(s)}`} onMouseDown={() => setSide(s)}>
              <span className="ln-no">{(s === "left" ? c.line.oldNo : c.line.newNo) ?? ""}</span>
              <LineText line={c.line} tokens={coloursOf(c.line)} words={words(c)} />
            </div>
          );
        })}
      </div>
    );
  };

  // Blocks near the screen are drawn; the others are only the space they take.
  const draw = [];
  const total = Math.ceil(rows.length / BLOCK);
  let y = 0;
  let before = 0;
  let after = 0;
  for (let block = 0; block < total; block++) {
    const height = heights.current.get(block) ?? estimate(rows, block);
    const near = y + height >= view.top - MARGIN && y <= view.top + view.height + MARGIN;
    if (near) {
      const start = block * BLOCK;
      draw.push(
        <div key={block} data-block={block}>
          {rows.slice(start, start + BLOCK).map((row, i) => renderRow(row, start + i))}
        </div>,
      );
    } else if (draw.length) after += height;
    else before += height;
    y += height;
  }

  // Lines that wrap are taller than estimated: remember what each block really took.
  useLayoutEffect(() => {
    scroller.current!.querySelectorAll<HTMLElement>("[data-block]").forEach((el) => heights.current.set(Number(el.dataset.block), el.offsetHeight));
  });

  return (
    <div
      ref={scroller}
      className={`diff-body flush d-body${wrap ? " wrap" : ""}`}
      data-side={split ? side : undefined}
      style={{ "--columns": columns, "--view": `${width}px` } as CSSProperties}
      onScroll={look}
      onPointerDown={startPicking}
      onKeyDown={pickWithKeys}
      {...(onPick && { tabIndex: 0, role: "listbox", "aria-multiselectable": true, "aria-label": t("diff.lines"), "aria-activedescendant": cursor !== null ? `row-${cursor}` : undefined })}
    >
      <div className="d-lines">
        <div style={{ height: before }} />
        {draw}
        <div style={{ height: after }} />
      </div>
    </div>
  );
}

const estimate = (rows: ViewRow[], block: number) =>
  rows.slice(block * BLOCK, (block + 1) * BLOCK).reduce((h, r) => h + (r.type === "head" || r.type === "tail" ? HEAD : ROW), 0);

const LineText = memo(function LineText({ line, tokens, words }: { line: DiffLine; tokens?: Token[]; words?: [number, number][] }) {
  useLanguage();
  return (
    <>
      <span className="ln-sign">{SIGN[line.kind] ?? line.kind}</span>
      <span className="ln-text selectable">
        {line.kind === "\\"
          ? t("diff.noNewline")
          : !line.text
            ? " "
            : pieces(line.text, tokens, words).map((p, i) =>
                p.light || p.strong ? (
                  <span key={i} className={p.strong ? "tok strong" : "tok"} style={p.light ? ({ "--light": p.light, "--dark": p.dark } as CSSProperties) : undefined}>{p.text}</span>
                ) : (
                  p.text
                ),
              )}
      </span>
    </>
  );
});
