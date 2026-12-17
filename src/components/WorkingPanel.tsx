import { useEffect, useRef, useState } from "react";
import { api, canStage, StatusEntry, SubmoduleInfo, WorkingStatus } from "../api";
import { DiffTarget } from "./DiffView";
import { useUI } from "./ui";

export const STATUS_LETTER: Record<string, string> = {
  added: "A",
  deleted: "D",
  modified: "M",
  renamed: "R",
  copied: "C",
  typechange: "T",
  untracked: "U",
  conflicted: "!",
};

const STATUS_NAME: Record<string, string> = {
  added: "Nuevo",
  deleted: "Borrado",
  modified: "Modificado",
  renamed: "Renombrado",
  typechange: "Cambio de tipo",
  untracked: "Sin seguimiento",
  conflicted: "En conflicto",
};

interface Props {
  repo: string;
  status: WorkingStatus;
  submodules: SubmoduleInfo[];
  openDiff: DiffTarget | null;
  onOpenFile: (target: DiffTarget) => void;
  /** Runs a Git action with a toast on failure, then refreshes. */
  run: (fn: () => Promise<unknown>, success?: string) => Promise<boolean>;
  onFileView: (file: string, tab: "history" | "blame") => void;
  /** Asks first, then throws away the unstaged changes of these entries. */
  onDiscard: (entries: StatusEntry[]) => void;
}

/** What to say next to a submodule, where a file would show nothing. */
function submoduleNote(e: StatusEntry): string | null {
  const s = e.submodule;
  if (!s) return null;
  if (s.foreign) return "otro repositorio";
  if (s.from === s.to) return "submódulo con cambios dentro";
  return "submódulo";
}

function FileRow({
  e,
  note = submoduleNote(e),
  active,
  onOpen,
  actions,
  onMenu,
}: {
  e: StatusEntry;
  note?: string | null;
  active: boolean;
  onOpen: () => void;
  actions: React.ReactNode;
  onMenu: (ev: React.MouseEvent) => void;
}) {
  const slash = e.path.lastIndexOf("/");
  return (
    <li className={`wfile${active ? " active" : ""}`} onClick={onOpen} onContextMenu={onMenu} title={e.oldPath ? `${e.oldPath} → ${e.path}` : e.path}>
      <span className={`status st-${e.status}`} title={STATUS_NAME[e.status]}>{STATUS_LETTER[e.status]}</span>
      <span className="file-name">{e.path.slice(slash + 1)}</span>
      <span className="file-dir">{slash > 0 ? e.path.slice(0, slash) : ""}</span>
      {note && <span className="sub-tag">{note}</span>}
      <span className="wfile-actions" onClick={(ev) => ev.stopPropagation()}>{actions}</span>
    </li>
  );
}

export function WorkingPanel({ repo, status, submodules, openDiff, onOpenFile, run, onFileView, onDiscard }: Props) {
  const ui = useUI();
  const [summary, setSummary] = useState("");
  const [body, setBody] = useState("");
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState(false);
  const summaryRef = useRef<HTMLInputElement>(null);
  const prefilled = useRef<string | null>(null);

  // Offer git's prepared message (merge, revert, cherry-pick) once, and take
  // it away again when the operation ends, unless it was edited.
  useEffect(() => {
    const m = status.preparedMessage;
    if (m && prefilled.current !== m && !summary && !body) {
      prefilled.current = m;
      const [s, ...rest] = m.split("\n");
      setSummary(s);
      setBody(rest.join("\n").trim());
    } else if (!m && prefilled.current) {
      const [s, ...rest] = prefilled.current.split("\n");
      if (summary === s && body === rest.join("\n").trim()) {
        setSummary("");
        setBody("");
      }
      prefilled.current = null;
    }
  }, [status.preparedMessage, summary, body]);

  const toggleAmend = async (on: boolean) => {
    setAmend(on);
    if (on && !summary && !body) {
      try {
        const m = await api.headMessage(repo);
        const [s, ...rest] = m.split("\n");
        setSummary(s);
        setBody(rest.join("\n").trim());
      } catch {
        /* no commits yet */
      }
    }
  };

  const fileMenu = (e: React.MouseEvent, entry: StatusEntry, staged: boolean) =>
    ui.menu(e, [
      staged
        ? { label: "Quitar de preparados", onClick: () => run(() => api.unstage(repo, [entry.path])) }
        : { label: "Preparar", disabled: !canStage(entry.submodule), onClick: () => run(() => api.stage(repo, [entry.path])) },
      { label: "Ver cambios", onClick: () => onOpenFile({ source: staged ? "staged" : "unstaged", file: entry.path }) },
      "-",
      { label: "Historial del archivo", disabled: entry.status === "untracked" || entry.status === "added", onClick: () => onFileView(entry.path, "history") },
      { label: "Blame", disabled: !!entry.submodule || entry.status === "untracked" || entry.status === "added", onClick: () => onFileView(entry.path, "blame") },
      { label: "Copiar ruta", onClick: () => navigator.clipboard.writeText(entry.path) },
      ...(staged || entry.submodule?.foreign ? [] : ["-" as const, { label: "Descartar cambios…", danger: true, onClick: () => onDiscard([entry]) }]),
    ]);

  const total = status.staged.length + status.unstaged.length + status.conflicted.length;
  // Changes inside a submodule, or in a repository that isn't one, can't go in this commit.
  const stageable = status.unstaged.filter((e) => canStage(e.submodule)).length;
  const discardable = status.unstaged.filter((e) => !e.submodule?.foreign);
  const canCommit = !busy && summary.trim() !== "" && status.conflicted.length === 0 && (status.staged.length > 0 || amend || stageable > 0);
  const willStageAll = status.staged.length === 0 && stageable > 0 && !amend;

  const commit = async () => {
    if (!canCommit) return;
    setBusy(true);
    const message = body.trim() ? `${summary.trim()}\n\n${body.trim()}` : summary.trim();
    const ok = await run(async () => {
      if (willStageAll) await api.stageAll(repo);
      await api.commit(repo, message, amend);
    }, amend ? "Commit corregido" : "Commit creado");
    setBusy(false);
    if (ok) {
      setSummary("");
      setBody("");
      setAmend(false);
      prefilled.current = null;
    }
  };

  const isSubmoduleConflict = (path: string) => submodules.some((s) => s.path === path && s.state === "conflicted");
  const isOpen = (source: "staged" | "unstaged", path: string) => openDiff?.source === source && openDiff.file === path;

  return (
    <aside className="panel working">
      <div className="panel-head row">
        <div className="panel-title">Cambios sin confirmar</div>
        <span className="muted small">{total} {total === 1 ? "archivo" : "archivos"}</span>
      </div>

      <div className="wlists">
        {status.conflicted.length > 0 && (
          <section className="wsection">
            <div className="wsection-head conflict">
              <span>En conflicto ({status.conflicted.length})</span>
            </div>
            <ul className="files">
              {status.conflicted.map((e) => (
                <FileRow
                  key={e.path}
                  e={e}
                  note={isSubmoduleConflict(e.path) ? "submódulo" : null}
                  active={isOpen("unstaged", e.path)}
                  onOpen={() => onOpenFile({ source: "unstaged", file: e.path })}
                  onMenu={(ev) =>
                    ui.menu(ev, [
                      { label: "Usar mi versión (ours)", disabled: isSubmoduleConflict(e.path), onClick: () => run(() => api.resolve(repo, e.path, "ours"), "Conflicto resuelto") },
                      { label: "Usar la otra versión (theirs)", disabled: isSubmoduleConflict(e.path), onClick: () => run(() => api.resolve(repo, e.path, "theirs"), "Conflicto resuelto") },
                      { label: "Marcar como resuelto", hint: "tras editarlo", onClick: () => run(() => api.stage(repo, [e.path])) },
                    ])
                  }
                  actions={
                    <>
                      {!isSubmoduleConflict(e.path) && (
                        <>
                          <button className="btn tiny" onClick={() => run(() => api.resolve(repo, e.path, "ours"), "Conflicto resuelto")} title="Quedarse con la versión de la rama actual">
                            Mía
                          </button>
                          <button className="btn tiny" onClick={() => run(() => api.resolve(repo, e.path, "theirs"), "Conflicto resuelto")} title="Quedarse con la versión que llega">
                            Suya
                          </button>
                        </>
                      )}
                      <button
                        className="btn tiny"
                        onClick={() => run(() => api.stage(repo, [e.path]))}
                        title={isSubmoduleConflict(e.path) ? "Resolver con el commit que tiene puesto ahora el submódulo" : "Ya lo he editado: marcarlo como resuelto"}
                      >
                        ✓
                      </button>
                    </>
                  }
                />
              ))}
            </ul>
          </section>
        )}

        <section className="wsection">
          <div className="wsection-head">
            <span>Sin preparar ({status.unstaged.length})</span>
            {status.unstaged.length > 0 && (
              <span className="wsection-actions">
                {discardable.length > 0 && <button className="link-btn danger" onClick={() => onDiscard(discardable)}>Descartar todo</button>}
                {stageable > 0 && <button className="link-btn" onClick={() => run(() => api.stageAll(repo))}>Preparar todo</button>}
              </span>
            )}
          </div>
          {status.unstaged.length === 0 ? (
            <div className="muted small wempty">Nada por preparar.</div>
          ) : (
            <ul className="files">
              {status.unstaged.map((e) => (
                <FileRow
                  key={e.path}
                  e={e}
                  active={isOpen("unstaged", e.path)}
                  onOpen={() => onOpenFile({ source: "unstaged", file: e.path })}
                  onMenu={(ev) => fileMenu(ev, e, false)}
                  actions={
                    <>
                      {!e.submodule?.foreign && (
                        <button className="icon-btn danger" onClick={() => onDiscard([e])} title="Descartar cambios" aria-label="Descartar cambios">
                          ⟲
                        </button>
                      )}
                      {canStage(e.submodule) && (
                        <button className="icon-btn ok" onClick={() => run(() => api.stage(repo, [e.path]))} title="Preparar" aria-label="Preparar">
                          +
                        </button>
                      )}
                    </>
                  }
                />
              ))}
            </ul>
          )}
        </section>

        <section className="wsection">
          <div className="wsection-head">
            <span>Preparados ({status.staged.length})</span>
            {status.staged.length > 0 && (
              <span className="wsection-actions">
                <button className="link-btn" onClick={() => run(() => api.unstageAll(repo))}>Quitar todo</button>
              </span>
            )}
          </div>
          {status.staged.length === 0 ? (
            <div className="muted small wempty">Prepara archivos para incluirlos en el commit.</div>
          ) : (
            <ul className="files">
              {status.staged.map((e) => (
                <FileRow
                  key={e.path}
                  e={e}
                  active={isOpen("staged", e.path)}
                  onOpen={() => onOpenFile({ source: "staged", file: e.path })}
                  onMenu={(ev) => fileMenu(ev, e, true)}
                  actions={
                    <button className="icon-btn" onClick={() => run(() => api.unstage(repo, [e.path]))} title="Quitar de preparados" aria-label="Quitar de preparados">
                      −
                    </button>
                  }
                />
              ))}
            </ul>
          )}
        </section>
      </div>

      <form
        className="commit-box"
        onSubmit={(e) => {
          e.preventDefault();
          commit();
        }}
      >
        <div className="commit-summary-field">
          <input
            ref={summaryRef}
            value={summary}
            placeholder="Resumen del commit"
            spellCheck
            onChange={(e) => setSummary(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) commit();
            }}
          />
          <span className={`count${summary.length > 72 ? " over" : ""}`}>{summary.length}</span>
        </div>
        <textarea
          rows={4}
          value={body}
          placeholder="Descripción (opcional)"
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              commit();
            }
          }}
        />
        <label className="check small">
          <input type="checkbox" checked={amend} onChange={(e) => toggleAmend(e.target.checked)} disabled={status.unborn} />
          Corregir el último commit (amend)
        </label>
        <button type="submit" className="btn primary block" disabled={!canCommit} title="⌘/Ctrl + Enter">
          {busy
            ? "Creando commit…"
            : status.conflicted.length > 0
              ? "Resuelve los conflictos primero"
              : amend
                ? "Corregir el último commit"
                : willStageAll
                  ? `Preparar todo y confirmar (${stageable})`
                  : `Confirmar ${status.staged.length} ${status.staged.length === 1 ? "archivo" : "archivos"}`}
        </button>
      </form>
    </aside>
  );
}
