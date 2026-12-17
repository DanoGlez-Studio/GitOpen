import { CSSProperties, memo, ReactNode, RefObject, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { DiffLine, FileDiff, FileSides } from "../api";
import { highlight, languageOf, Token } from "../diff/highlight";
import { Cell, changeStarts, layout, pieces, Shown, ViewRow } from "../diff/layout";
import { wordRanges } from "../diff/pairs";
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

export function DiffBody({ diff, sides, split: wantSplit, wrap: wantWrap, actions, nav }: Props) {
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
      const el = scroller.current!;
      const find = () => el.querySelector(`[data-row="${target}"]`);
      if (!find()) {
        let y = 0;
        for (let b = 0; b < Math.floor(target / BLOCK); b++) y += heights.current.get(b) ?? estimate(rows, b);
        el.scrollTop = y;
        flushSync(look);
      }
      find()?.scrollIntoView({ block: "center" });
    },
  }));

  // Selecting text in one column must not pick up the other.
  const [side, setSide] = useState<"left" | "right" | null>(null);

  const renderRow = (row: ViewRow, i: number) => {
    if (row.type === "head") {
      const { header } = diff.hunks[row.hunk];
      return (
        <div key={i} data-row={i} className="d-head">
          {row.hidden > 0 && (
            <span className="d-more">
              {row.hunk > 0 && <IconButton icon="arrow-down" size={24} iconSize={13} label="Mostrar más líneas debajo del bloque anterior" onClick={() => more(row.hunk, "top")} />}
              <IconButton icon="arrow-up" size={24} iconSize={13} label="Mostrar más líneas encima de este bloque" onClick={() => more(row.hunk, "bottom")} />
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
          <span className="d-more"><IconButton icon="arrow-down" size={24} iconSize={13} label="Mostrar más líneas debajo de este bloque" onClick={() => more(diff.hunks.length, "top")} /></span>
          <span className="mono">{row.hidden === 1 ? "1 línea más" : `${row.hidden.toLocaleString("es")} líneas más`}</span>
        </div>
      );

    const words = (c: Cell) => (row.hunk !== null && c.index !== null ? wordsOf(row.hunk).get(c.index) : undefined);
    if (row.type === "line") {
      const { line } = row.cell;
      return (
        <div key={i} data-row={i} className={`d-row ${diff.conflict ? "one " : ""}${LINE_CLASS[line.kind] ?? ""}`}>
          {!diff.conflict && <span className="ln-no">{line.oldNo ?? ""}</span>}
          <span className="ln-no">{line.newNo ?? ""}</span>
          <LineText line={line} tokens={coloursOf(line)} words={words(row.cell)} />
        </div>
      );
    }
    return (
      <div key={i} data-row={i} className="d-row two">
        {(["left", "right"] as const).map((s) => {
          const c = row[s];
          if (!c) return <div key={s} className="d-half none" />;
          return (
            <div key={s} className={`d-half ${s} ${LINE_CLASS[c.line.kind] ?? ""}`} onMouseDown={() => setSide(s)}>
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
  return (
    <>
      <span className="ln-sign">{SIGN[line.kind] ?? line.kind}</span>
      <span className="ln-text selectable">
        {line.kind === "\\"
          ? "Sin salto de línea al final del archivo"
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
