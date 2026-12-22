import { ReactNode } from "react";
import { FileChange } from "../api";
import { number, t } from "../i18n";
import { FileRows, FileViewSwitch } from "./FileRows";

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

interface Props<F extends FileChange> {
  files: F[];
  /** Next to the totals. */
  note?: ReactNode;
  isActive: (file: F) => boolean;
  onOpen: (file: F) => void;
  onMenu: (e: React.MouseEvent, file: F) => void;
  /** Buttons that show up on the row. */
  actions?: (file: F) => ReactNode;
}

/** The files a commit, a stash or a comparison changes. */
export function FileList<F extends FileChange>({ files, note, isActive, onOpen, onMenu, actions }: Props<F>) {
  const adds = files.reduce((n, f) => n + f.additions, 0);
  const dels = files.reduce((n, f) => n + f.deletions, 0);
  return (
    <>
      <div className="files-head">
        {t("panels.files", { n: files.length })}
        <span className="add">+{number(adds)}</span>
        <span className="del">−{number(dels)}</span>
        {files.some((f) => f.uncounted) && <span className="files-note" title={t("panels.uncountedHint")}>{t("panels.uncounted")}</span>}
        {note}
        <span className="spacer" />
        <FileViewSwitch />
      </div>
      <FileRows
        files={files}
        isActive={isActive}
        onOpen={onOpen}
        onMenu={onMenu}
        note={(f) => (f.submodule ? t("panels.submodule") : f.lfs ? t("lfs.mark") : null)}
        detail={(f) => (
          <>
            {f.additions > 0 && <span className="add">+{number(f.additions)}</span>}
            {f.deletions > 0 && <span className="del">−{number(f.deletions)}</span>}
            <ChangeBar additions={f.additions} deletions={f.deletions} />
          </>
        )}
        actions={actions}
      />
    </>
  );
}
