import { useEffect, useState } from "react";
import { api, PullMode } from "../api";
import { Modal, Spinner, useStored, useUI } from "./ui";

export type Theme = "system" | "dark" | "light";

function Seg<T extends string | number>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="seg-group" role="radiogroup">
      {options.map(([v, label]) => (
        <button key={String(v)} role="radio" aria-checked={v === value} className={`seg${v === value ? " active" : ""}`} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function IdentityForm({ repoPath }: { repoPath: string }) {
  const ui = useUI();
  const [loaded, setLoaded] = useState(false);
  const [missing, setMissing] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [local, setLocal] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.identity(repoPath).then(
      (id) => {
        setName(id.name ?? "");
        setEmail(id.email ?? "");
        setLocal(id.local);
        setMissing(!id.name || !id.email);
        setLoaded(true);
      },
      (e) => {
        ui.toast(String(e), "error");
        setLoaded(true);
      },
    );
  }, [repoPath, ui]);

  if (!loaded) return <Spinner />;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.setIdentity(repoPath, name, email, !local);
      setMissing(false);
      ui.toast("Identidad guardada", "success");
    } catch (err) {
      ui.toast(String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="modal-form" onSubmit={save}>
      {missing && <div className="notice">Git no sabe quién eres: sin nombre y correo no se pueden crear commits.</div>}
      <div className="field-row">
        <label className="field">
          <span>Nombre</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Ada Lovelace" />
        </label>
        <label className="field">
          <span>Correo</span>
          <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ada@example.com" spellCheck={false} />
        </label>
      </div>
      <div className="field-row center-y">
        <label className="check">
          <input type="checkbox" checked={local} onChange={(e) => setLocal(e.target.checked)} />
          Solo para este repositorio
        </label>
        <span className="spacer" />
        <button type="submit" className="btn primary small" disabled={!name.trim() || !email.trim() || saving}>
          {saving ? <Spinner /> : "Guardar identidad"}
        </button>
      </div>
    </form>
  );
}

export function SettingsDialog({ repoPath, theme, onTheme, onClose }: { repoPath: string | null; theme: Theme; onTheme: (t: Theme) => void; onClose: () => void }) {
  const [pullMode, setPullMode] = useStored<PullMode>("gitopen.pullMode", "ff");
  const [autoFetch, setAutoFetch] = useStored<number>("gitopen.autoFetchMinutes", 10);

  return (
    <Modal title="Ajustes" onClose={onClose} width={520}>
      <section className="settings-section">
        <h4>Apariencia</h4>
        <Seg value={theme} onChange={onTheme} options={[["system", "Sistema"], ["dark", "Oscuro"], ["light", "Claro"]]} />
      </section>
      <section className="settings-section">
        <h4>Pull por defecto</h4>
        <Seg value={pullMode} onChange={setPullMode} options={[["ff", "Solo fast-forward"], ["merge", "Merge"], ["rebase", "Rebase"]]} />
      </section>
      <section className="settings-section">
        <h4>Fetch automático</h4>
        <Seg value={autoFetch} onChange={setAutoFetch} options={[[0, "Nunca"], [5, "5 min"], [10, "10 min"], [30, "30 min"]]} />
        <p className="muted small hint">Trae los cambios de los remotos en segundo plano mientras la ventana está abierta.</p>
      </section>
      <section className="settings-section">
        <h4>Identidad de Git</h4>
        {repoPath ? <IdentityForm repoPath={repoPath} /> : <p className="muted small">Abre un repositorio para ver con qué nombre firmas tus commits.</p>}
      </section>
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>Cerrar</button>
      </div>
    </Modal>
  );
}
