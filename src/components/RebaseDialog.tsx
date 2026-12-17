import { useEffect, useState } from "react";
import { api, CommitBrief, RebaseAction, SubmoduleFollow } from "../api";
import { Modal, Spinner } from "./ui";

interface Row {
  commit: CommitBrief;
  action: RebaseAction;
  message: string;
}

const ACTIONS: { value: RebaseAction; label: string; title: string }[] = [
  { value: "pick", label: "Mantener", title: "Dejar el commit como está" },
  { value: "reword", label: "Renombrar", title: "Cambiar su mensaje" },
  { value: "squash", label: "Fusionar", title: "Unirlo al de arriba, juntando los mensajes" },
  { value: "fixup", label: "Fusionar sin mensaje", title: "Unirlo al de arriba, quedándose con el mensaje de ese" },
  { value: "drop", label: "Quitar", title: "Eliminar el commit" },
];

interface Props {
  repo: string;
  base: string;
  baseLabel: string;
  onClose: () => void;
  onDone: (ok: boolean, message: string, submodules?: SubmoduleFollow) => void;
}

/** Interactive rebase: reorder, reword, squash or drop the commits after `base`. Oldest on top. */
export function RebaseDialog({ repo, base, baseLabel, onClose, onDone }: Props) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [original, setOriginal] = useState<string[]>([]);

  useEffect(() => {
    api.rebaseCommits(repo, base).then(
      (cs) => {
        setRows(cs.map((commit) => ({ commit, action: "pick", message: commit.summary })));
        setOriginal(cs.map((c) => c.id));
      },
      (e) => setError(String(e)),
    );
  }, [repo, base]);

  const update = (i: number, patch: Partial<Row>) => setRows((r) => r && r.map((row, j) => (j === i ? { ...row, ...patch } : row)));
  const move = (i: number, d: -1 | 1) =>
    setRows((r) => {
      if (!r || i + d < 0 || i + d >= r.length) return r;
      const next = [...r];
      [next[i], next[i + d]] = [next[i + d], next[i]];
      return next;
    });

  const changed = rows?.some((r, i) => r.action !== "pick" || r.commit.id !== original[i]) ?? false;

  const firstKept = rows?.find((r) => r.action !== "drop");
  const invalid =
    !rows ||
    rows.every((r) => r.action === "drop") ||
    (firstKept && (firstKept.action === "squash" || firstKept.action === "fixup")) ||
    rows.some((r) => r.action === "reword" && !r.message.trim());

  const start = async () => {
    if (!rows || invalid) return;
    setRunning(true);
    try {
      const submodules = await api.interactiveRebase(
        repo,
        base,
        rows.map((r) => ({ sha: r.commit.id, action: r.action, message: r.action === "reword" ? r.message : null })),
      );
      onDone(true, "Rebase interactivo hecho", submodules);
    } catch (e) {
      onDone(false, String(e));
    }
  };

  return (
    <Modal title="Rebase interactivo" onClose={() => !running && onClose()} width={720}>
      <div className="modal-form">
        <div className="modal-message">
          Reescribe los commits posteriores a <code>{baseLabel}</code>. El más antiguo está arriba; usa las flechas para cambiar el orden.
          Si alguno ya está en el remoto, después necesitarás un push forzado.
        </div>
        {error && <div className="error inline">{error}</div>}
        {!rows && !error && <div className="center"><Spinner /></div>}
        {rows && (
          <div className="rebase-list">
            {rows.map((r, i) => (
              <div key={r.commit.id} className={`rebase-row act-${r.action}`}>
                <div className="rebase-move">
                  <button className="icon-btn" onClick={() => move(i, -1)} disabled={i === 0 || running} aria-label="Subir">↑</button>
                  <button className="icon-btn" onClick={() => move(i, 1)} disabled={i === rows.length - 1 || running} aria-label="Bajar">↓</button>
                </div>
                <span className="commit-sha">{r.commit.shortId}</span>
                <div className="rebase-text">
                  {r.action === "reword" ? (
                    <input value={r.message} onChange={(e) => update(i, { message: e.target.value })} autoFocus disabled={running} />
                  ) : (
                    <span className="rebase-summary">{r.commit.summary}</span>
                  )}
                </div>
                <select value={r.action} onChange={(e) => update(i, { action: e.target.value as RebaseAction })} disabled={running} title={ACTIONS.find((a) => a.value === r.action)?.title}>
                  {ACTIONS.map((a) => (
                    <option key={a.value} value={a.value} disabled={i === 0 && (a.value === "squash" || a.value === "fixup")}>
                      {a.label}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>
        )}
        {rows && firstKept && (firstKept.action === "squash" || firstKept.action === "fixup") && (
          <div className="error inline">El primer commit que se mantiene no puede fusionarse con uno anterior.</div>
        )}
        <div className="modal-actions">
          <button className="btn" onClick={onClose} disabled={running}>Cancelar</button>
          <button className="btn primary" onClick={start} disabled={!!invalid || !changed || running}>
            {running ? <><Spinner /> Reescribiendo…</> : "Empezar rebase"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
