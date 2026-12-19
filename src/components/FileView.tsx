import { useEffect, useState } from "react";
import { api, BlameHunk, CommitBrief, relativeTime, UNKNOWN } from "../api";
import { isComposing } from "../commands/keys";
import { t } from "../i18n";
import { Avatar, EmptyState, ErrorState, IconButton, moveFocus, Segmented, SkeletonLines } from "./ui";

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

function History({ commits, onOpen, onPick }: { commits: CommitBrief[]; onOpen: (c: CommitBrief) => void; onPick: (id: string) => void }) {
  if (commits.length === 0) return <EmptyState title={t("diff.noHistory")}>{t("diff.noHistoryHint")}</EmptyState>;
  return (
    <div className="fh-list" onKeyDown={(e) => moveFocus(e, ".fh-row")}>
      <div className="fh-count">{t("diff.fileCommits", { n: commits.length })}</div>
      {commits.map((c) => (
        <div
          key={c.id}
          className="fh-row"
          role="button"
          tabIndex={0}
          title={t("diff.openFileCommit")}
          onClick={() => onOpen(c)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
            e.preventDefault();
            onOpen(c);
          }}
        >
          <Avatar name={c.author} email={c.email} size={26} />
          <span className="fh-main">
            <span className="fh-summary">{c.summary}</span>
            <span className="fh-meta">{c.author || UNKNOWN} · {relativeTime(c.time)}</span>
          </span>
          <button
            className="link mono"
            title={t("diff.showInHistory")}
            onClick={(e) => {
              e.stopPropagation();
              onPick(c.id);
            }}
          >
            {c.shortId}
          </button>
        </div>
      ))}
    </div>
  );
}

function Blame({ hunks, onPick }: { hunks: BlameHunk[]; onPick: (id: string) => void }) {
  return (
    <div className="blame">
      <table className="diff-table">
        <tbody>
          {hunks.flatMap((h, hi) =>
            h.lines.map((line, i) => (
              <tr key={`${hi}-${i}`} className={`${i === 0 ? "bl-first" : ""}${hi % 2 ? " bl-alt" : ""}`}>
                <td className="bl-who">
                  {i === 0 && (
                    <button className="bl-commit" onClick={() => onPick(h.commit.id)} title={`${h.commit.summary}\n${h.commit.author || UNKNOWN} · ${h.commit.shortId}`}>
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
    </div>
  );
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
      if (e.key === "Escape" && !isComposing(e)) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const slash = file.lastIndexOf("/");
  const data = tab === "history" ? history : blame;

  return (
    <div className="diff-view">
      <div className="diff-head">
        <IconButton icon="arrow-left" label={t("diff.back")} onClick={onClose} />
        <span className="diff-path selectable" title={file}>
          <span className="muted">{slash > 0 ? file.slice(0, slash + 1) : ""}</span>
          <strong>{file.slice(slash + 1)}</strong>
        </span>
        <span className="spacer" />
        <Segmented label={t("diff.fileView")} value={tab} options={[["history", t("diff.history")], ["blame", t("diff.blame")]]} onChange={onTab} />
      </div>

      <div className={tab === "history" ? "diff-body flush" : "diff-body"}>
        {error ? (
          <ErrorState title={t("diff.fileError")} message={error} />
        ) : !data ? (
          <SkeletonLines widths={["70%", "90%", "55%", "80%", "65%"]} />
        ) : tab === "history" ? (
          <History commits={history!} onOpen={onOpenCommit} onPick={onPickCommit} />
        ) : (
          <Blame hunks={blame!} onPick={onPickCommit} />
        )}
      </div>
    </div>
  );
}
