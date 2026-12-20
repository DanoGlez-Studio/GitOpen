import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CommitBrief, fullDate, relativeTime, SearchQuery, UNKNOWN } from "../api";
import { t } from "../i18n";
import { canSearch, Search } from "../search";
import { isCombo, isComposing } from "../commands/keys";
import { Avatar, Button, Checkbox, EmptyState, ErrorState, FieldRow, IconButton, SkeletonLines, Spinner } from "./ui";
import "./SearchView.css";

const ROW_HEIGHT = 52;
const OVERSCAN = 8;

interface Props {
  search: Search;
  selected: string | null;
  onClose: () => void;
  /** Show a commit in the panel. */
  onOpen: (id: string) => void;
  /** Go to a commit in the graph. */
  onPick: (id: string) => void;
}

function Results({ search, selected, onOpen, onPick }: Omit<Props, "onClose">) {
  const { results } = search;
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: search.scroll.current, height: 800 });

  useLayoutEffect(() => {
    const el = scroller.current!;
    el.scrollTop = search.scroll.current;
    const ro = new ResizeObserver(() => setView({ top: el.scrollTop, height: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [search.scroll]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget || isCombo(e)) return;
    if (e.key === "Enter" && selected) onPick(selected);
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const at = results.findIndex((c) => c.id === selected);
    const next = Math.max(0, Math.min(results.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)));
    onOpen(results[next].id);
    const el = scroller.current!;
    el.scrollTop = Math.max(Math.min(el.scrollTop, next * ROW_HEIGHT), (next + 1) * ROW_HEIGHT - el.clientHeight);
  };

  // There can be tens of thousands: only the ones on screen are drawn.
  const first = Math.max(0, Math.floor(view.top / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(results.length, Math.ceil((view.top + view.height) / ROW_HEIGHT) + OVERSCAN);
  const row = (c: CommitBrief, i: number) => (
    <div
      key={c.id}
      id={`found-${c.id}`}
      className="fh-row"
      role="option"
      aria-selected={c.id === selected}
      style={{ top: i * ROW_HEIGHT }}
      title={t("history.openHint")}
      onClick={() => onOpen(c.id)}
      onDoubleClick={() => onPick(c.id)}
    >
      <Avatar name={c.author} email={c.email} size={26} />
      <span className="fh-main">
        <span className="fh-summary">{c.summary}</span>
        <span className="fh-meta" title={fullDate(c.time)}>{c.author || UNKNOWN} · {relativeTime(c.time)}</span>
      </span>
      <button
        className="link mono"
        tabIndex={-1}
        title={t("diff.showInHistory")}
        onClick={(e) => {
          e.stopPropagation();
          onPick(c.id);
        }}
      >
        {c.shortId}
      </button>
    </div>
  );

  return (
    <div
      className="search-results"
      ref={scroller}
      role="listbox"
      aria-label={t("history.results")}
      aria-activedescendant={selected ? `found-${selected}` : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onScroll={(e) => {
        const { scrollTop, clientHeight } = e.currentTarget;
        search.scroll.current = scrollTop;
        setView({ top: scrollTop, height: clientHeight });
      }}
    >
      <div style={{ height: results.length * ROW_HEIGHT }}>{results.slice(first, last).map((c, i) => row(c, first + i))}</div>
    </div>
  );
}

/** Search in every commit, loaded or not, and the list of the ones found. */
export function SearchView({ search, selected, onClose, onOpen, onPick }: Props) {
  const { query, phase, results } = search;
  const n = results.length;
  const running = phase === "running";

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isComposing(e)) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const input = (name: Exclude<keyof SearchQuery, "regex">, label: string, rest: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <FieldRow label={label}>
      <input value={query[name]} spellCheck={false} onChange={(e) => search.setQuery({ ...query, [name]: e.target.value })} {...rest} />
    </FieldRow>
  );

  return (
    <div className="diff-view">
      <div className="diff-head">
        <IconButton icon="arrow-left" label={t("diff.back")} onClick={onClose} />
        <strong>{t("history.searchAll")}</strong>
      </div>
      <form
        className="search-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSearch(query)) search.run();
        }}
      >
        {input("message", t("history.message"), { autoFocus: true })}
        {input("author", t("history.author"), { placeholder: t("history.authorHint") })}
        {input("since", t("history.since"), { type: "date", max: query.until || undefined })}
        {input("until", t("history.until"), { type: "date", min: query.since || undefined })}
        {input("file", t("history.file"), { placeholder: t("history.fileHint"), className: "mono" })}
        {input("text", t("history.text"), { className: "mono" })}
        <div className="search-form-end">
          <Checkbox checked={query.regex} onChange={(regex) => search.setQuery({ ...query, regex })}>{t("history.regex")}</Checkbox>
          <span className="spacer" />
          <Button variant="quiet" disabled={!canSearch(query) && phase === "idle"} onClick={search.clear}>{t("history.clear")}</Button>
          {running && <Button onClick={search.cancel}>{t("history.cancel")}</Button>}
          <Button type="submit" variant="primary" icon="search" disabled={!canSearch(query)}>{t("history.search")}</Button>
        </div>
      </form>
      {phase !== "idle" && (phase !== "failed" || n > 0) && (
        <div className="search-count" role="status">
          {running && <Spinner />}
          {running ? (n > 0 ? t("history.foundSoFar", { n }) : t("history.searching")) : phase === "cancelled" ? t("history.stopped", { n }) : t("history.found", { n })}
        </div>
      )}
      {phase === "failed" ? (
        <ErrorState title={t("history.failed")} message={search.error ?? ""} />
      ) : n > 0 ? (
        <Results search={search} selected={selected} onOpen={onOpen} onPick={onPick} />
      ) : phase === "idle" ? (
        <EmptyState title={t("history.start")}>{t("history.startHint")}</EmptyState>
      ) : running ? (
        <SkeletonLines widths={["70%", "90%", "55%", "80%", "65%"]} />
      ) : (
        phase === "done" && <EmptyState title={t("history.nothing")}>{t("history.nothingHint")}</EmptyState>
      )}
    </div>
  );
}
