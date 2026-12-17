import { useState } from "react";
import { api } from "../api";
import { t, tx } from "../i18n";
import { pickDirectory } from "../pick";
import { Icon } from "./icons";
import { Button, Checkbox, FieldRow, Modal, splitError, useStored } from "./ui";

/** Folder name git would pick for a URL: last segment without ".git". */
export function repoNameFromUrl(url: string): string {
  const clean = url.trim().replace(/[\\/]+$/, "").replace(/\.git$/, "");
  return clean.split(/[\\/:]/).filter(Boolean).pop() ?? "";
}

interface Props {
  onClose: () => void;
  /** `submoduleError`: the repository is cloned, but its submodules could not be downloaded. */
  onCloned: (path: string, submoduleError?: string) => void;
}

export function CloneDialog({ onClose, onCloned }: Props) {
  const [url, setUrl] = useState("");
  const [parent, setParent] = useStored<string>("gitopen.cloneParent", "");
  const [submodules, setSubmodules] = useStored("gitopen.cloneSubmodules", true);
  const [step, setStep] = useState<"clone" | "submodules" | null>(null);
  const cloning = step !== null;
  const [error, setError] = useState<string | null>(null);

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
    let path: string;
    try {
      path = await api.cloneRepo(url.trim(), dest);
    } catch (err) {
      setError(String(err));
      setStep(null);
      return;
    }
    // A separate step: if a submodule fails, the repository is still there to open.
    if (submodules) {
      setStep("submodules");
      try {
        await api.submoduleUpdate(path);
      } catch (err) {
        return onCloned(path, String(err));
      }
    }
    onCloned(path);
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
              <div className="progress" />
              <span className="hint">{step === "submodules" ? t("app.downloadingSubmodules") : t("app.cloningLong")}</span>
            </div>
          )}
          {detail && <pre className="error-block" role="alert">{detail}</pre>}
          {note && (detail ? <span className="hint">{note}</span> : <div className="notice bad" role="alert"><Icon name="triangle-alert" size={14} /><span>{note}</span></div>)}
        </div>
        <div className="modal-actions">
          <Button onClick={onClose} disabled={cloning}>{t("app.cancel")}</Button>
          <Button type="submit" variant="primary" disabled={!dest} loading={cloning}>{cloning ? t("app.cloning") : t("app.clone")}</Button>
        </div>
      </form>
    </Modal>
  );
}
