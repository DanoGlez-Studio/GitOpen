import { useEffect, useState } from "react";
import { api, canStage, ConflictSide, DiffSource, FileDiff, HunkAction, RepoState } from "../api";
import { conflictChoices, sideNames } from "../conflict";
import { SubmoduleDiffView } from "./SubmoduleDiffView";
import { Spinner } from "./ui";

export interface DiffTarget {
  source: DiffSource;
  file: string;
  commit?: string;
}

interface Props {
  repo: string;
  target: DiffTarget;
  /** The operation in progress: it decides what the sides of a conflict are called. */
  state: RepoState;
  /** Changes whenever the repository may have changed, to reload the diff. */
  version: number;
  onClose: () => void;
  onHunk: (hunk: number, action: HunkAction) => void;
  onFileAction?: (action: "stage" | "unstage" | "discard" | ConflictSide) => void;
  /** Open the file's history or blame. */
  onFileView?: (tab: "history" | "blame") => void;
  onReveal?: () => void;
  /** Open the submodule in its own tab; left out when the target isn't one that can be opened. */
  onOpenSubmodule?: () => void;
}

const LINE_CLASS: Record<string, string> = {
  "+": "ln-add",
  "-": "ln-del",
  "\\": "ln-meta",
  "<": "ln-ours",
  ">": "ln-theirs",
  "|": "ln-base",
  "=": "ln-marker",
};

const SIGN: Record<string, string> = { "\\": "", "<": "", ">": "", "|": "", "=": "" };

const SOURCE_LABEL: Record<DiffSource, string> = {
  unstaged: "Sin preparar",
  staged: "Preparado",
  commit: "Commit",
};

export function DiffView({ repo, target, state, version, onClose, onHunk, onFileAction, onFileView, onReveal, onOpenSubmodule }: Props) {
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.fileDiff(repo, target.source, target.file, target.commit).then(
      (d) => {
        if (!live) return;
        setDiff(d);
        setError(null);
      },
      (e) => {
        if (!live) return;
        setDiff(null);
        setError(String(e));
      },
    );
    return () => {
      live = false;
    };
  }, [repo, target.source, target.file, target.commit, version]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector(".overlay, .menu")) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const slash = target.file.lastIndexOf("/");
  const editable = target.source !== "commit" && !diff?.conflict;
  const submodule = diff?.submodule ?? null;
  const names = sideNames(state);

  return (
    <div className="diff-view">
      <div className="diff-head">
        <button className="icon-btn" onClick={onClose} title="Volver al historial (Esc)" aria-label="Volver al historial">
          ←
        </button>
        {diff?.conflict ? (
          <span className="diff-source src-conflict">En conflicto</span>
        ) : (
          <span className={`diff-source src-${target.source}`}>{SOURCE_LABEL[target.source]}</span>
        )}
        <span className="diff-path selectable">
          <span className="muted">{slash > 0 ? target.file.slice(0, slash + 1) : ""}</span>
          <strong>{target.file.slice(slash + 1)}</strong>
          {diff?.oldPath && <span className="muted"> (antes {diff.oldPath})</span>}
        </span>
        {diff && !submodule && !diff.conflict && (
          <span className="diff-stats">
            <span className="add">+{diff.additions}</span> <span className="del">−{diff.deletions}</span>
          </span>
        )}
        <span className="spacer" />
        {onFileView && (
          <span className="head-links">
            <button className="link-btn" onClick={() => onFileView("history")}>Historial</button>
            {!submodule && <button className="link-btn" onClick={() => onFileView("blame")}>Blame</button>}
            {onReveal && <button className="link-btn" onClick={onReveal}>Mostrar en carpeta</button>}
          </span>
        )}
        {onFileAction && target.source === "unstaged" && diff && !diff.conflict && (
          <>
            {!submodule?.foreign && <button className="btn small" onClick={() => onFileAction("discard")}>{submodule ? "Descartar" : "Descartar archivo"}</button>}
            {canStage(submodule) && <button className="btn small primary-soft" onClick={() => onFileAction("stage")}>{submodule ? "Preparar" : "Preparar archivo"}</button>}
          </>
        )}
        {onFileAction && target.source === "staged" && (
          <button className="btn small" onClick={() => onFileAction("unstage")}>{submodule ? "Quitar de preparados" : "Quitar archivo"}</button>
        )}
      </div>

      {diff?.conflict && onFileAction && (
        <div className="conflict-bar">
          {diff.gone ? (
            <span>
              {diff.gone === "both"
                ? "Ninguno de los dos lados tiene ya este archivo: se borró o cambió de nombre en ambos."
                : `${names[diff.gone]} no tiene este archivo (se borró o cambió de nombre) y ${names[diff.gone === "ours" ? "theirs" : "ours"].toLowerCase()} sí.`}
            </span>
          ) : (
            diff.hunks.length > 0 && (
              <span className="conflict-legend">
                <span className="sw ours" /> {names.ours} <span className="sw theirs" /> {names.theirs}
              </span>
            )
          )}
          <span className="conflict-actions">
            {conflictChoices(state, diff.gone).map((c) => (
              <button key={c.side} className="btn small" onClick={() => onFileAction(c.side)} title={c.title}>{c.label}</button>
            ))}
            <button className="btn small primary-soft" onClick={() => onFileAction("stage")} title="Ya lo editaste: marcarlo como resuelto">Marcar resuelto</button>
          </span>
        </div>
      )}

      <div className="diff-body">
        {error && <div className="error">{error}</div>}
        {!diff && !error && <div className="center muted"><Spinner /></div>}
        {diff && diff.binary && <div className="center muted">Archivo binario: no se puede mostrar el diff.</div>}
        {diff && diff.tooLarge && <div className="center muted">El diff es demasiado grande para mostrarlo ({diff.additions + diff.deletions} líneas).</div>}
        {submodule && <SubmoduleDiffView diff={submodule} onOpen={onOpenSubmodule} />}
        {diff && !submodule && !diff.gone && !diff.binary && !diff.tooLarge && diff.hunks.length === 0 && (
          <div className="center muted">Sin cambios de contenido (puede ser un cambio de permisos o un archivo vacío).</div>
        )}
        {diff?.hunks.map((h, i) => (
          <div key={i} className="hunk">
            <div className="hunk-head">
              <span className="mono muted">{h.header}</span>
              {editable && (
                <span className="hunk-actions">
                  {target.source === "unstaged" ? (
                    <>
                      <button className="btn tiny" onClick={() => onHunk(i, "discard")} title="Descartar estos cambios del archivo">
                        Descartar bloque
                      </button>
                      <button className="btn tiny primary-soft" onClick={() => onHunk(i, "stage")}>
                        Preparar bloque
                      </button>
                    </>
                  ) : (
                    <button className="btn tiny" onClick={() => onHunk(i, "unstage")}>
                      Quitar bloque
                    </button>
                  )}
                </span>
              )}
            </div>
            <table className="diff-table">
              <tbody>
                {h.lines.map((l, j) => (
                  <tr key={j} className={LINE_CLASS[l.kind] ?? ""}>
                    {!diff.conflict && <td className="ln-no">{l.oldNo ?? ""}</td>}
                    <td className="ln-no">{l.newNo ?? ""}</td>
                    <td className="ln-sign">{SIGN[l.kind] ?? l.kind}</td>
                    <td className="ln-text selectable">{l.kind === "\\" ? "Sin salto de línea al final del archivo" : l.text || " "}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>
    </div>
  );
}
