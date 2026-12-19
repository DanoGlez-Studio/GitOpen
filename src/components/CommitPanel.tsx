import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, CommitDetail, FileChange, fullDate, UNKNOWN } from "../api";
import { t } from "../i18n";
import { FileList } from "./FileList";
import { Avatar, CopyButton, ErrorState, IconButton, SkeletonLines } from "./ui";

interface Props {
  repo: string;
  id: string;
  onPick: (id: string) => void;
  activeFile: string | null;
  onOpenFile: (file: string) => void;
  onMenu: (e: React.MouseEvent) => void;
  onFileMenu: (e: React.MouseEvent, file: FileChange) => void;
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
          <dd className="meta-person" title={`${detail.author || UNKNOWN} <${detail.email || UNKNOWN}>`}>
            <Avatar name={detail.author} email={detail.email} size={22} />
            <span>
              <span className="selectable">{detail.author || UNKNOWN}</span>
              <span className="muted small selectable">{detail.email || UNKNOWN}</span>
              <span className="muted small">{fullDate(detail.authorTime)}</span>
            </span>
          </dd>
          {detail.committer !== detail.author && (
            <>
              <dt>{t("panels.committer")}</dt>
              <dd>
                {detail.committer || UNKNOWN}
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

        <FileList
          files={detail.files}
          note={detail.parents.length > 1 && <span className="muted small">{t("panels.firstParent")}</span>}
          isActive={(f) => f.path === activeFile}
          onOpen={(f) => onOpenFile(f.path)}
          onMenu={onFileMenu}
        />
      </div>
    </aside>
  );
}
