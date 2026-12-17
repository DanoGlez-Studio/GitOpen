import { useEffect, useState } from "react";
import { api, CommitDetail, FileChange, fullDate } from "../api";
import { Avatar, Spinner } from "./ui";

const STATUS_LETTER: Record<string, string> = {
  added: "A",
  deleted: "D",
  modified: "M",
  renamed: "R",
  copied: "C",
  typechange: "T",
};

interface Props {
  repo: string;
  id: string;
  onPick: (id: string) => void;
  activeFile: string | null;
  onOpenFile: (file: string) => void;
  onMenu: (e: React.MouseEvent) => void;
  onFileMenu: (e: React.MouseEvent, file: FileChange) => void;
}

export function CommitPanel({ repo, id, onPick, activeFile, onOpenFile, onMenu, onFileMenu }: Props) {
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setError(null);
    api.commitDetail(repo, id).then(
      (d) => live && setDetail(d),
      (e) => live && setError(String(e)),
    );
    return () => {
      live = false;
    };
  }, [repo, id]);

  if (error) return <aside className="panel"><div className="error">{error}</div></aside>;
  if (!detail || detail.id !== id) return <aside className="panel"><div className="muted pad"><Spinner /></div></aside>;

  const [title, ...rest] = detail.message.split("\n");
  const body = rest.join("\n").trim();
  const adds = detail.files.reduce((n, f) => n + f.additions, 0);
  const dels = detail.files.reduce((n, f) => n + f.deletions, 0);

  return (
    <aside className="panel">
      <div className="panel-head">
        <div className="panel-head-top">
          <div className="panel-title">{title}</div>
          <button className="icon-btn" onClick={onMenu} title="Acciones del commit" aria-label="Acciones del commit">⋯</button>
        </div>
        {body && <pre className="panel-body">{body}</pre>}
      </div>

      <dl className="meta">
        <dt>Autor</dt>
        <dd className="author-dd">
          <Avatar name={detail.author} email={detail.email} size={28} />
          <div>
          {detail.author} <span className="muted">&lt;{detail.email}&gt;</span>
          <div className="muted small">{fullDate(detail.authorTime)}</div>
          </div>
        </dd>
        {detail.committer !== detail.author && (
          <>
            <dt>Commit de</dt>
            <dd>
              {detail.committer}
              <div className="muted small">{fullDate(detail.commitTime)}</div>
            </dd>
          </>
        )}
        <dt>SHA</dt>
        <dd>
          <code className="selectable sha-full">{detail.id}</code>
          <button className="link-btn" onClick={() => navigator.clipboard.writeText(detail.id)}>Copiar</button>
        </dd>
        {detail.parents.length > 0 && (
          <>
            <dt>{detail.parents.length > 1 ? "Padres" : "Padre"}</dt>
            <dd>
              {detail.parents.map((p) => (
                <button key={p} className="link mono" onClick={() => onPick(p)}>
                  {p.slice(0, 7)}
                </button>
              ))}
            </dd>
          </>
        )}
      </dl>

      <div className="files-head">
        {detail.files.length} {detail.files.length === 1 ? "archivo" : "archivos"}
        <span className="add">+{adds}</span>
        <span className="del">−{dels}</span>
        {detail.parents.length > 1 && <span className="muted small">(respecto al primer padre)</span>}
      </div>
      <ul className="files">
        {detail.files.map((f) => {
          const slash = f.path.lastIndexOf("/");
          return (
            <li
              key={f.path}
              className={`clickable${activeFile === f.path ? " active" : ""}`}
              onClick={() => onOpenFile(f.path)}
              onContextMenu={(e) => onFileMenu(e, f)}
              title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
            >
              <span className={`status st-${f.status}`}>{STATUS_LETTER[f.status]}</span>
              <span className="file-name">{f.path.slice(slash + 1)}</span>
              <span className="file-dir">{slash > 0 ? f.path.slice(0, slash) : ""}</span>
              {f.submodule && <span className="sub-tag">submódulo</span>}
              <span className="add">{f.additions > 0 && `+${f.additions}`}</span>
              <span className="del">{f.deletions > 0 && `−${f.deletions}`}</span>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
