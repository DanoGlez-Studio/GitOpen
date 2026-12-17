import { useEffect, useState } from "react";
import { api, PullMode } from "../api";
import { Icon } from "./icons";
import { Button, FieldRow, Modal, Segmented, SkeletonLines, useStored, useUI } from "./ui";

export type Theme = "system" | "dark" | "light";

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

  if (!loaded) return <SkeletonLines widths={["100%", "45%"]} />;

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
    <form onSubmit={save}>
      {missing && (
        <div className="notice">
          <Icon name="triangle-alert" size={14} />
          <span>Git no sabe quién eres: sin nombre y correo no se pueden crear commits.</span>
        </div>
      )}
      <div className="field-row">
        <FieldRow label="Nombre">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Ada Lovelace" />
        </FieldRow>
        <FieldRow label="Correo">
          <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ada@example.com" spellCheck={false} />
        </FieldRow>
      </div>
      <Segmented
        label="Dónde se guarda"
        value={local ? "local" : "global"}
        options={[["global", "Global"], ["local", "Solo este repositorio"]]}
        onChange={(v) => setLocal(v === "local")}
      />
      <Button type="submit" disabled={!name.trim() || !email.trim()} loading={saving}>Guardar identidad</Button>
    </form>
  );
}

export function SettingsDialog({ repoPath, theme, onTheme, onClose }: { repoPath: string | null; theme: Theme; onTheme: (t: Theme) => void; onClose: () => void }) {
  const [pullMode, setPullMode] = useStored<PullMode>("gitopen.pullMode", "ff");
  const [autoFetch, setAutoFetch] = useStored<number>("gitopen.autoFetchMinutes", 10);

  return (
    <Modal title="Ajustes" onClose={onClose} width={520}>
      <div className="modal-body settings">
        <section className="settings-section">
          <h4>Apariencia</h4>
          <Segmented label="Apariencia" value={theme} onChange={onTheme} options={[["system", "Sistema"], ["light", "Claro"], ["dark", "Oscuro"]]} />
        </section>
        <section className="settings-section">
          <h4>Pull por defecto</h4>
          <Segmented label="Pull por defecto" value={pullMode} onChange={setPullMode} options={[["ff", "Solo fast-forward"], ["merge", "Merge"], ["rebase", "Rebase"]]} />
        </section>
        <section className="settings-section">
          <h4>Fetch automático</h4>
          <Segmented label="Fetch automático" value={autoFetch} onChange={setAutoFetch} options={[[0, "Nunca"], [5, "5 min"], [10, "10 min"], [30, "30 min"]]} />
          <span className="hint">Trae los cambios de los remotos en segundo plano mientras la ventana está abierta.</span>
        </section>
        <section className="settings-section">
          <h4>Identidad de Git</h4>
          {repoPath ? <IdentityForm repoPath={repoPath} /> : <span className="hint">Abre un repositorio para ver con qué nombre firmas tus commits.</span>}
        </section>
      </div>
      <div className="modal-actions">
        <Button onClick={onClose}>Cerrar</Button>
      </div>
    </Modal>
  );
}
