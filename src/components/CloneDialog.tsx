import { useState } from "react";
import { api } from "../api";
import { t, tx } from "../i18n";
import { notifyAway } from "../notify";
import { cancelOperation, CLONE, follow, isCancelled, progressText, useOperation } from "../operations";
import { pickDirectory } from "../pick";
import { Icon } from "./icons";
import { ProgressBar } from "./ProgressBar";
import { Button, Checkbox, FieldRow, Modal, splitError, useStored } from "./ui";

/** Folder name git would pick for a URL: last segment without ".git". */
export function repoNameFromUrl(url: string): string {
  const clean = url.trim().replace(/[\\/]+$/, "").replace(/\.git$/, "");
  return clean.split(/[\\/:]/).filter(Boolean).pop() ?? "";
}

export interface CloneFailure {
  what: "lfs" | "submodules";
  error: string;
}

interface Props {
  onClose: () => void;
  /** The repository is cloned; `failed`, what couldn't be downloaded with it. */
  onCloned: (path: string, failed: CloneFailure[]) => void;
}

export function CloneDialog({ onClose, onCloned }: Props) {
  const [url, setUrl] = useState("");
  const [parent, setParent] = useStored<string>("gitopen.cloneParent", "");
  const [submodules, setSubmodules] = useStored("gitopen.cloneSubmodules", true);
  const [step, setStep] = useState<"clone" | "lfs" | "submodules" | null>(null);
  const cloning = step !== null;
  const [error, setError] = useState<string | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const operation = useOperation(CLONE);
  const progress = operation?.progress ?? null;
  const stepLabel = step === "submodules" ? t("app.downloadingSubmodules") : step === "lfs" ? t("lfs.downloading") : t("app.cloningLong");

  const name = repoNameFromUrl(url);
  const sep = parent.includes("\\") ? "\\" : "/";
  const dest = parent && name ? `${parent.replace(/[\\/]+$/, "")}${sep}${name}` : "";

  const choose = async () => {
    const dir = await pickDirectory(t("app.cloneWhere"));
    if (dir) setParent(dir);
  };

  const clone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dest || cloning) return;
    setStep("clone");
    setError(null);
    setCancelled(false);
    let path: string;
    try {
      path = await follow(CLONE, t("app.cloning"), (task) => api.cloneRepo(url.trim(), dest, task));
    } catch (err) {
      setStep(null);
      if (isCancelled(err)) return setCancelled(true);
      setError(String(err));
      notifyAway(t("sync.cloneFailed"), name);
      return;
    }
    // Separate steps: if one fails, the repository is still there to open.
    const failed: CloneFailure[] = [];
    const lfs = await api.lfsStatus(path, []).catch(() => null);
    if (lfs?.pending && !lfs.skips && (lfs.setup === "ready" || lfs.setup === "noHook")) {
      setStep("lfs");
      try {
        await follow(CLONE, t("lfs.downloading"), (task) => api.lfsDownload(path, task));
      } catch (err) {
        // Cancelled, the sidebar offers it again.
        if (!isCancelled(err)) failed.push({ what: "lfs", error: String(err) });
      }
    }
    if (submodules) {
      setStep("submodules");
      try {
        await follow(CLONE, t("app.downloadingSubmodules"), (task) => api.submoduleUpdate(path, [], task));
      } catch (err) {
        failed.push({ what: "submodules", error: String(err) });
      }
    }
    onCloned(path, failed);
  };

  const { note, detail } = error ? splitError(error) : { note: null, detail: null };

  return (
    <Modal title={t("app.cloneTitle")} onClose={() => !cloning && onClose()} width={520}>
      <form onSubmit={clone}>
        <div className="modal-body">
          <FieldRow label={t("app.repoUrl")}>
            <input
              className="mono"
              data-autofocus=""
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={t("app.urlExample")}
              disabled={cloning}
              spellCheck={false}
            />
          </FieldRow>
          {/* Not a <label>: it would pass on to the field the clicks on the button. */}
          <div className="field">
            <span className="field-label">{t("app.destination")}</span>
            <div className="input-row">
              <input className="mono" readOnly value={parent} placeholder={t("app.chooseFolder")} aria-label={t("app.destination")} onClick={choose} disabled={cloning} />
              <Button onClick={choose} disabled={cloning}>{t("app.choose")}</Button>
            </div>
            {dest && <span className="hint">{tx("app.cloneInto", { folder: <span className="mono">{dest}</span> })}</span>}
          </div>
          <Checkbox checked={submodules} onChange={setSubmodules} disabled={cloning}>{t("app.cloneSubmodules")}</Checkbox>
          {cloning && (
            <div className="clone-progress" role="status">
              <ProgressBar progress={progress} label={stepLabel} />
              <span className="hint">{stepLabel}</span>
            </div>
          )}
          {progressText(progress) && <span className="hint clone-phase">{progressText(progress)}{progress?.transfer && <span className="mono">{progress.transfer}</span>}</span>}
          {cancelled && <span className="hint" role="status">{t("sync.cloneCancelled")}</span>}
          {detail && <pre className="error-block" role="alert">{detail}</pre>}
          {note && (detail ? <span className="hint">{note}</span> : <div className="notice bad" role="alert"><Icon name="triangle-alert" size={14} /><span>{note}</span></div>)}
        </div>
        <div className="modal-actions">
          <Button onClick={cloning ? () => cancelOperation(CLONE) : onClose} disabled={cloning && (!operation || operation.cancelling || progress?.cancellable === false)}>
            {t(operation?.cancelling ? "sync.cancelling" : "sync.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={!dest} loading={cloning}>{cloning ? t("app.cloning") : t("app.clone")}</Button>
        </div>
      </form>
    </Modal>
  );
}
