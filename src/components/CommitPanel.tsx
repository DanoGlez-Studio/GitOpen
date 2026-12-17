import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, CommitDetail, FileChange, fullDate } from "../api";
import { number, t } from "../i18n";
import { Avatar, CopyButton, ErrorState, FilePath, IconButton, Pill, SkeletonLines, StatusDot } from "./ui";

interface Props {
  repo: string;
  id: string;
  onPick: (id: string) => void;
  activeFile: string | null;
  onOpenFile: (file: string) => void;
  onMenu: (e: React.MouseEvent) => void;
  onFileMenu: (e: React.MouseEvent, file: FileChange) => void;
}

/** Five blocks that show how much of a change adds and how much removes. */
function ChangeBar({ additions, deletions }: { additions: number; deletions: number }) {
  const total = additions + deletions;
  // A side with any change gets at least one block.
  const plus = total === 0 ? 0 : Math.max(additions > 0 ? 1 : 0, Math.min(deletions > 0 ? 4 : 5, Math.round((additions / total) * 5)));
  return (
    <span className="change-bar" aria-hidden="true">
      {[0, 1, 2, 3, 4].map((i) => <i key={i} className={total === 0 ? undefined : i < plus ? "plus" : "minus"} />)}
    </span>
  );
}

export function PanelSkeleton() {
  return <SkeletonLines widths={["85%", "60%", "100%", "92%", "70%", "80%", "60%", "85%", "50%"]} />;
}

export function CommitPanel({ repo, id, onPick, activeFile, onOpenFile, onMenu, onFileMenu }: Props) {
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    let live = true;
    setError(null);
    setSlow(false);
    const timer = setTimeout(() => live && setSlow(true), 150);
    api
      .commitDetail(repo, id)
      .then(
        (d) => live && setDetail(d),
        (e) => live && setError(String(e)),
      )
      .finally(() => {
        clearTimeout(timer);
        if (live) setSlow(false);
      });
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [repo, id]);

  // Each commit starts at its title.
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [detail?.id]);

  if (error) return <aside className="panel"><ErrorState title={t("panels.commitError")} message={error} /></aside>;
  // Going through commits quickly, the last one stays (out of reach) until the
  // next is read, so the panel doesn't flicker.
  const stale = detail?.id !== id;
  if (!detail || (stale && slow)) return <aside className="panel"><PanelSkeleton /></aside>;

  const [title, ...rest] = detail.message.split("\n");
  const body = rest.join("\n").trim();
  const adds = detail.files.reduce((n, f) => n + f.additions, 0);
  const dels = detail.files.reduce((n, f) => n + f.deletions, 0);

  return (
    <aside className="panel">
      <div ref={scroller} className={stale ? "panel-in stale" : "panel-in"} aria-busy={stale}>
        <div className="panel-head">
          <div className="panel-titles">
            <div className="panel-title selectable">{title}</div>
            {body && <pre className="panel-body selectable">{body}</pre>}
          </div>
          <IconButton icon="more-horizontal" label={t("panels.commitActions")} onClick={onMenu} />
        </div>

        <dl className="meta">
          <dt>{t("panels.author")}</dt>
          <dd className="meta-person" title={`${detail.author} <${detail.email}>`}>
            <Avatar name={detail.author} email={detail.email} size={22} />
            <span>
              <span className="selectable">{detail.author}</span>
              <span className="muted small selectable">{detail.email}</span>
              <span className="muted small">{fullDate(detail.authorTime)}</span>
            </span>
          </dd>
          {detail.committer !== detail.author && (
            <>
              <dt>{t("panels.committer")}</dt>
              <dd>
                {detail.committer}
                <div className="muted small">{fullDate(detail.commitTime)}</div>
              </dd>
            </>
          )}
          <dt>SHA</dt>
          <dd className="meta-sha">
            <span className="mono selectable" title={detail.id}>{detail.id}</span>
            <CopyButton text={detail.id} label={t("panels.copySha")} />
          </dd>
          {detail.parents.length > 0 && (
            <>
              <dt>{t("panels.parents", { n: detail.parents.length })}</dt>
              <dd>
                {detail.parents.map((p) => (
                  <button key={p} className="link" onClick={() => onPick(p)} title={t("panels.goToCommit")}>
                    {p.slice(0, 7)}
                  </button>
                ))}
              </dd>
            </>
          )}
        </dl>

        <div className="files-head">
          {t("panels.files", { n: detail.files.length })}
          <span className="add">+{number(adds)}</span>
          <span className="del">−{number(dels)}</span>
          {detail.parents.length > 1 && <span className="muted small">{t("panels.firstParent")}</span>}
        </div>
        <ul className="files">
          {detail.files.map((f) => (
            <li
              key={f.path}
              className={`file-row${activeFile === f.path ? " active" : ""}`}
              tabIndex={0}
              onClick={() => onOpenFile(f.path)}
              onKeyDown={(e) => e.key === "Enter" && onOpenFile(f.path)}
              onContextMenu={(e) => onFileMenu(e, f)}
              title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
            >
              <StatusDot status={f.status} />
              <FilePath path={f.path} />
              {f.submodule && <Pill tone="accent">{t("panels.submodule")}</Pill>}
              {f.additions > 0 && <span className="add">+{number(f.additions)}</span>}
              {f.deletions > 0 && <span className="del">−{number(f.deletions)}</span>}
              <ChangeBar additions={f.additions} deletions={f.deletions} />
            </li>
          ))}
        </ul>
      </div>
    </aside>
  );
}
