import { useEffect, useState } from "react";
import { api, BlameHunk, CommitBrief, relativeTime } from "../api";
import { Avatar, Spinner } from "./ui";

export type FileTab = "history" | "blame";

interface Props {
  repo: string;
  file: string;
  tab: FileTab;
  version: number;
  onTab: (tab: FileTab) => void;
  onClose: () => void;
  /** Show this commit's change to the file. */
  onOpenCommit: (c: CommitBrief) => void;
  /** Select a commit in the graph. */
  onPickCommit: (id: string) => void;
}

export function FileView({ repo, file, tab, version, onTab, onClose, onOpenCommit, onPickCommit }: Props) {
  const [history, setHistory] = useState<CommitBrief[] | null>(null);
  const [blame, setBlame] = useState<BlameHunk[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setError(null);
    const load = tab === "history" ? api.fileHistory(repo, file).then((h) => live && setHistory(h)) : api.blame(repo, file).then((b) => live && setBlame(b));
    load.catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [repo, file, tab, version]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector(".overlay, .menu")) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const slash = file.lastIndexOf("/");

  return (
    <div className="diff-view">
      <div className="diff-head">
        <button className="icon-btn" onClick={onClose} title="Volver (Esc)" aria-label="Volver">←</button>
        <span className="diff-path selectable">
          <span className="muted">{slash > 0 ? file.slice(0, slash + 1) : ""}</span>
          <strong>{file.slice(slash + 1)}</strong>
        </span>
        <span className="spacer" />
        <div className="seg-group">
          <button className={`seg${tab === "history" ? " active" : ""}`} onClick={() => onTab("history")}>Historial</button>
          <button className={`seg${tab === "blame" ? " active" : ""}`} onClick={() => onTab("blame")}>Blame</button>
        </div>
      </div>

      <div className="diff-body">
        {error && <div className="error">{error}</div>}

        {tab === "history" && !error && (
          !history ? (
            <div className="center muted"><Spinner /></div>
          ) : history.length === 0 ? (
            <div className="center muted">Ningún commit de la rama actual cambia este archivo.</div>
          ) : (
            <div className="file-history">
              <div className="muted small fh-count">
                {history.length} {history.length === 1 ? "commit" : "commits"} en la rama actual
              </div>
              {history.map((c) => (
                <button key={c.id} className="fh-row" onClick={() => onOpenCommit(c)} title="Ver el cambio de este commit en el archivo">
                  <Avatar name={c.author} email={c.email} size={22} />
                  <span className="fh-main">
                    <span className="fh-summary">{c.summary}</span>
                    <span className="muted small">{c.author} · {relativeTime(c.time)}</span>
                  </span>
                  <span
                    className="commit-sha link-like"
                    onClick={(e) => {
                      e.stopPropagation();
                      onPickCommit(c.id);
                    }}
                    title="Mostrar en el historial"
                  >
                    {c.shortId}
                  </span>
                </button>
              ))}
            </div>
          )
        )}

        {tab === "blame" && !error && (
          !blame ? (
            <div className="center muted"><Spinner /></div>
          ) : (
            <table className="diff-table blame">
              <tbody>
                {blame.flatMap((h, hi) =>
                  h.lines.map((line, i) => (
                    <tr key={`${hi}-${i}`} className={`${i === 0 ? "bl-first" : ""}${hi % 2 ? " bl-alt" : ""}`}>
                      <td className="bl-who">
                        {i === 0 && (
                          <button className="bl-commit" onClick={() => onPickCommit(h.commit.id)} title={`${h.commit.summary}\n${h.commit.author} · ${h.commit.shortId}`}>
                            <Avatar name={h.commit.author} email={h.commit.email} size={16} />
                            <span className="bl-summary">{h.commit.summary}</span>
                            <span className="bl-time">{relativeTime(h.commit.time)}</span>
                          </button>
                        )}
                      </td>
                      <td className="ln-no">{h.start + i}</td>
                      <td className="ln-text selectable">{line || " "}</td>
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          )
        )}
      </div>
    </div>
  );
}
