import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../api";
import { Modal, Spinner, useStored } from "./ui";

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
    const dir = await open({ directory: true, multiple: false, title: "Carpeta donde clonar" });
    if (typeof dir === "string") setParent(dir);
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

  return (
    <Modal title="Clonar un repositorio" onClose={() => !cloning && onClose()} width={480}>
      <form className="modal-form" onSubmit={clone}>
        <label className="field">
          <span>URL del repositorio</span>
          <input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/usuario/repo.git" disabled={cloning} spellCheck={false} />
        </label>
        <label className="field">
          <span>Carpeta de destino</span>
          <div className="input-row">
            <input readOnly value={parent} placeholder="Elige una carpeta" onClick={choose} disabled={cloning} />
            <button type="button" className="btn" onClick={choose} disabled={cloning}>Elegir…</button>
          </div>
        </label>
        <label className="check small">
          <input type="checkbox" checked={submodules} onChange={(e) => setSubmodules(e.target.checked)} disabled={cloning} />
          Descargar también los submódulos
        </label>
        {dest && <div className="muted small">Se clonará en <code>{dest}</code></div>}
        {error && <div className="error inline">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose} disabled={cloning}>Cancelar</button>
          <button type="submit" className="btn primary" disabled={!dest || cloning}>
            {cloning ? <><Spinner /> {step === "submodules" ? "Descargando submódulos…" : "Clonando…"}</> : "Clonar"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
