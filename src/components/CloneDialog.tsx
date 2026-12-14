import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../api";
import { Modal, Spinner, useStored } from "./ui";

/** Folder name git would pick for a URL: last segment without ".git". */
export function repoNameFromUrl(url: string): string {
  const clean = url.trim().replace(/[\\/]+$/, "").replace(/\.git$/, "");
  return clean.split(/[\\/:]/).filter(Boolean).pop() ?? "";
}

export function CloneDialog({ onClose, onCloned }: { onClose: () => void; onCloned: (path: string) => void }) {
  const [url, setUrl] = useState("");
  const [parent, setParent] = useStored<string>("gitopen.cloneParent", "");
  const [cloning, setCloning] = useState(false);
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
    setCloning(true);
    setError(null);
    try {
      onCloned(await api.cloneRepo(url.trim(), dest));
    } catch (err) {
      setError(String(err));
      setCloning(false);
    }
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
        {dest && <div className="muted small">Se clonará en <code>{dest}</code></div>}
        {error && <div className="error inline">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose} disabled={cloning}>Cancelar</button>
          <button type="submit" className="btn primary" disabled={!dest || cloning}>
            {cloning ? <><Spinner /> Clonando…</> : "Clonar"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
