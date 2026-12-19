import { useEffect, useState } from "react";
import { api, CommitBrief, CommitList, Comparison, FileChange, RepoInfo, relativeTime, UNKNOWN } from "../api";
import { branchRef, CompareTarget, refName, tagRef, tip } from "../compare";
import { isComposing } from "../commands/keys";
import { t, tx } from "../i18n";
import { PanelSkeleton } from "./CommitPanel";
import { FileList } from "./FileList";
import { Icon } from "./icons";
import { Avatar, EmptyState, ErrorState, IconButton, Segmented, SkeletonLines } from "./ui";

export interface CompareState {
  data: Comparison | null;
  error: string | null;
}

/** Compare again when what is compared changes, or when its branches move. */
export function useComparison(repo: string, target: CompareTarget | null, info: RepoInfo | null): CompareState {
  const [found, setFound] = useState<(CompareState & { of: string }) | null>(null);
  const { from, to, mode } = target ?? {};
  const of = [from, to, mode].join("\n");
  const tips = info && from && to ? `${tip(info, from)} ${tip(info, to)}` : "";
  useEffect(() => {
    if (!from || !to || !mode) return setFound(null);
    let live = true;
    api.compare(repo, from, to, mode).then(
      (data) => live && setFound({ of, data, error: null }),
      (e) => live && setFound({ of, data: null, error: String(e) }),
    );
    return () => {
      live = false;
    };
  }, [repo, from, to, mode, of, tips]);
  // While branches move, the last one stays; never the one of something else.
  return found?.of === of ? found : { data: null, error: null };
}

interface SideProps {
  label: string;
  value: string;
  info: RepoInfo;
  onChange: (ref: string) => void;
}

/** A branch, a tag, or the commit that was chosen in the graph. */
function SidePicker({ label, value, info, onChange }: SideProps) {
  const groups: [string, string[]][] = [
    [t("panels.localBranches"), info.localBranches.map((b) => branchRef(b.name, false))],
    [t("panels.remotes"), info.remoteBranches.map((b) => branchRef(b.name, true))],
    [t("panels.tags"), info.tags.map(tagRef)],
  ];
  const listed = groups.some(([, refs]) => refs.includes(value));
  return (
    <label className="compare-side">
      <span className="muted">{label}</span>
      <span className="select">
        <select value={value} onChange={(e) => onChange(e.target.value)}>
          {!listed && <option value={value}>{refName(value)}</option>}
          {groups.map(([name, refs]) => refs.length > 0 && (
            <optgroup key={name} label={name}>
              {refs.map((ref) => <option key={ref} value={ref}>{refName(ref)}</option>)}
            </optgroup>
          ))}
        </select>
        <Icon name="chevron-down" size={12} />
      </span>
    </label>
  );
}

function Commits({ commits: { list, truncated }, name, other, onPick }: { commits: CommitList; name: string; other: string; onPick: (id: string) => void }) {
  if (list.length === 0) return <div className="fh-count">{t("inspect.noCommitsOnlyIn", { name, other })}</div>;
  return (
    <section>
      <h4 className="fh-count">{truncated ? t("inspect.firstCommitsOnlyIn", { n: list.length, name }) : t("inspect.commitsOnlyIn", { n: list.length, name })}</h4>
      {list.map((c: CommitBrief) => (
        <button key={c.id} className="fh-row" onClick={() => onPick(c.id)} title={t("diff.showInHistory")}>
          <Avatar name={c.author} email={c.email} size={26} />
          <span className="fh-main">
            <span className="fh-summary">{c.summary}</span>
            <span className="fh-meta">{c.author || UNKNOWN} · {relativeTime(c.time)}</span>
          </span>
          <span className="mono muted">{c.shortId}</span>
        </button>
      ))}
    </section>
  );
}

interface Props {
  target: CompareTarget;
  info: RepoInfo;
  state: CompareState;
  onChange: (target: CompareTarget) => void;
  onClose: () => void;
  /** Show a commit in the graph. */
  onPick: (id: string) => void;
}

/** What is compared, and the commits that differ. The files are in `ComparePanel`. */
export function CompareView({ target, info, state: { data, error }, onChange, onClose, onPick }: Props) {
  const [from, to] = [refName(target.from), refName(target.to)];
  const unrelated = !!data && !data.ancestor;
  const mode = unrelated ? "direct" : target.mode;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isComposing(e)) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const names = { from: <strong>{from}</strong>, to: <strong>{to}</strong> };
  return (
    <div className="diff-view">
      <div className="diff-head compare-head">
        <IconButton icon="arrow-left" label={t("diff.backToHistory")} onClick={onClose} />
        <SidePicker label={t("inspect.from")} value={target.from} info={info} onChange={(ref) => onChange({ ...target, from: ref })} />
        <IconButton icon="arrow-left-right" label={t("inspect.swap")} onClick={() => onChange({ ...target, from: target.to, to: target.from })} />
        <SidePicker label={t("inspect.to")} value={target.to} info={info} onChange={(ref) => onChange({ ...target, to: ref })} />
        <span className="spacer" />
        {!unrelated && (
          <Segmented
            label={t("inspect.compareMode")}
            value={mode}
            options={[["contribution", t("inspect.contribution")], ["direct", t("inspect.direct")]]}
            onChange={(mode) => onChange({ ...target, mode })}
          />
        )}
      </div>
      {unrelated ? (
        <div className="diff-note"><Icon name="info" size={14} /><span>{tx("inspect.noAncestor", names)}</span></div>
      ) : data && (
        <div className="diff-note info">
          <Icon name="info" size={14} />
          <span>{mode === "direct" ? tx("inspect.directHint", names) : tx("inspect.contributionHint", { ...names, base: <code>{data.base.slice(0, 7)}</code> })}</span>
        </div>
      )}
      <div className="diff-body flush">
        {error ? (
          <ErrorState title={t("inspect.compareError")} message={error} />
        ) : !data ? (
          <SkeletonLines widths={["70%", "90%", "55%", "80%", "65%"]} />
        ) : data.from.id === data.to.id ? (
          <EmptyState title={t("inspect.sameTitle")}>{t("inspect.sameText", { from, to })}</EmptyState>
        ) : mode === "contribution" && data.added.list.length === 0 ? (
          <EmptyState title={t("inspect.sameTitle")}>{t("inspect.nothingNew", { from, to })}</EmptyState>
        ) : (
          <div className="fh-list">
            <Commits commits={data.added} name={to} other={from} onPick={onPick} />
            {mode === "direct" && <Commits commits={data.removed} name={from} other={to} onPick={onPick} />}
          </div>
        )}
      </div>
    </div>
  );
}

interface PanelProps {
  target: CompareTarget;
  state: CompareState;
  activeFile: string | null;
  onOpenFile: (file: FileChange, data: Comparison) => void;
  onFileMenu: (e: React.MouseEvent, file: FileChange, data: Comparison) => void;
}

/** The files that differ. */
export function ComparePanel({ target, state: { data, error }, activeFile, onOpenFile, onFileMenu }: PanelProps) {
  // The view next to it says what went wrong.
  if (!data) return <aside className="panel">{!error && <PanelSkeleton />}</aside>;
  return (
    <aside className="panel">
      <div className="panel-in">
        <div className="panel-head">
          <div className="panel-title selectable">{refName(target.from)} → {refName(target.to)}</div>
        </div>
        {data.files.length === 0 ? (
          <p className="wempty compare-same">{t("inspect.sameFiles")}</p>
        ) : (
          <FileList files={data.files} isActive={(f) => f.path === activeFile} onOpen={(f) => onOpenFile(f, data)} onMenu={(e, f) => onFileMenu(e, f, data)} />
        )}
      </div>
    </aside>
  );
}
