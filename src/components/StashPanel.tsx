import { useEffect, useState } from "react";
import { api, fullDate, StashDetail, StashFile } from "../api";
import { t } from "../i18n";
import { stashName } from "../stash";
import { PanelSkeleton } from "./CommitPanel";
import { FileList } from "./FileList";
import { Button, ErrorState, IconButton } from "./ui";

interface Props {
  repo: string;
  /** Use it as the `key` too: each stash starts from nothing. */
  id: string;
  isActive: (file: StashFile) => boolean;
  onOpenFile: (file: StashFile) => void;
  onFileMenu: (e: React.MouseEvent, file: StashFile) => void;
  onRestore: (file: StashFile) => void;
  onAction: (action: "apply" | "drop") => void;
  onPick: (commit: string) => void;
}

/** What restoring a file of a stash does: if the stash deleted it, so does this. */
export const restoreLabel = (f: StashFile) => (f.status === "deleted" ? t("inspect.restoreDeleted") : t("inspect.restore"));

export function StashPanel({ repo, id, isActive, onOpenFile, onFileMenu, onRestore, onAction, onPick }: Props) {
  const [detail, setDetail] = useState<StashDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.stashDetail(repo, id).then(
      (d) => live && setDetail(d),
      (e) => live && setError(String(e)),
    );
    return () => {
      live = false;
    };
  }, [repo, id]);

  if (error) return <aside className="panel"><ErrorState title={t("inspect.stashError")} message={error} /></aside>;
  if (!detail) return <aside className="panel"><PanelSkeleton /></aside>;

  const { title, body, branch } = stashName(detail.message);
  return (
    <aside className="panel">
      <div className="panel-in">
        <div className="panel-head">
          <div className="panel-titles">
            <div className="panel-title selectable">{title}</div>
            {body && <pre className="panel-body selectable">{body}</pre>}
            <div className="panel-buttons">
              <Button small variant="primary" icon="archive-restore" onClick={() => onAction("apply")}>{t("repo.apply")}</Button>
              <Button small onClick={() => onAction("drop")}>{t("repo.dropMenu")}</Button>
            </div>
          </div>
        </div>
        <dl className="meta">
          <dt>{t("inspect.branch")}</dt>
          <dd>{branch ?? t("inspect.noBranch")}</dd>
          <dt>{t("inspect.date")}</dt>
          <dd>{fullDate(detail.time)}</dd>
          {detail.base && (
            <>
              <dt>{t("inspect.madeOn")}</dt>
              <dd><button className="link" onClick={() => onPick(detail.base!)} title={t("panels.goToCommit")}>{detail.base.slice(0, 7)}</button></dd>
            </>
          )}
        </dl>
        <FileList
          files={detail.files}
          isActive={isActive}
          onOpen={onOpenFile}
          onMenu={onFileMenu}
          actions={(f) => !f.submodule && <IconButton icon={f.status === "deleted" ? "trash-2" : "archive-restore"} label={restoreLabel(f)} size={22} iconSize={14} onClick={() => onRestore(f)} />}
        />
        {detail.files.length === 0 && <p className="wempty">{t("inspect.stashEmpty")}</p>}
      </div>
    </aside>
  );
}
