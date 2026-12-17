import { useEffect, useState } from "react";
import { api, canStage, ConflictSide, DiffSource, FileDiff, HunkAction, RepoState } from "../api";
import { conflictChoices, sideNames } from "../conflict";
import { SubmoduleDiffView } from "./SubmoduleDiffView";
import { Icon } from "./icons";
import { Button, EmptyState, ErrorState, IconButton, SkeletonLines } from "./ui";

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

const SIGN: Record<string, string> = { "\\": "", "<": "‹", ">": "›", "|": "", "=": "" };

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
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const slash = target.file.lastIndexOf("/");
  const editable = target.source !== "commit" && !diff?.conflict;
  const submodule = diff?.submodule ?? null;
  const names = sideNames(state);

  const message = (title: string, text: string) => <EmptyState title={title}>{text}</EmptyState>;

  return (
    <div className="diff-view">
      <div className="diff-head with-actions">
        <IconButton icon="arrow-left" label="Volver al historial (Esc)" onClick={onClose} />
        {diff?.conflict ? (
          <span className="diff-source src-conflict">En conflicto</span>
        ) : (
          <span className={`diff-source src-${target.source}`}>
            {target.source === "commit" ? target.commit?.slice(0, 7) : target.source === "staged" ? "Preparado" : "Sin preparar"}
          </span>
        )}
        <span className="diff-path selectable" title={target.file}>
          <span className="muted">{slash > 0 ? target.file.slice(0, slash + 1) : ""}</span>
          <strong>{target.file.slice(slash + 1)}</strong>
          {diff?.oldPath && <span className="muted"> (antes {diff.oldPath})</span>}
        </span>
        {diff && !submodule && !diff.conflict && (
          <>
            <span className="add">+{diff.additions}</span>
            <span className="del">−{diff.deletions}</span>
          </>
        )}
        <span className="spacer" />
        {onFileView && (
          <span className="diff-links">
            <button className="link quiet" onClick={() => onFileView("history")}>Historial</button>
            {!submodule && <button className="link quiet" onClick={() => onFileView("blame")}>Blame</button>}
            {onReveal && <button className="link quiet" onClick={onReveal}>Mostrar en carpeta</button>}
          </span>
        )}
        {diff?.conflict && onFileAction && (
          <Button small onClick={() => onFileAction("stage")} title="Ya lo editaste: marcarlo como resuelto">Marcar resuelto</Button>
        )}
        {onFileAction && target.source === "unstaged" && diff && !diff.conflict && (
          <>
            {!submodule?.foreign && <Button small onClick={() => onFileAction("discard")}>{submodule ? "Descartar" : "Descartar archivo"}</Button>}
            {canStage(submodule) && <Button small variant="primary" onClick={() => onFileAction("stage")}>{submodule ? "Preparar" : "Preparar archivo"}</Button>}
          </>
        )}
        {onFileAction && target.source === "staged" && (
          <Button small onClick={() => onFileAction("unstage")}>{submodule ? "Quitar de preparados" : "Quitar archivo"}</Button>
        )}
      </div>

      <div className="diff-body">
        {error && <ErrorState title="No se ha podido leer el diff" message={error} />}
        {!diff && !error && <SkeletonLines widths={["45%", "70%", "60%", "85%", "40%", "65%"]} />}
        {diff?.conflict && onFileAction && (
          <div className="conflict-bar">
            <Icon name="triangle-alert" />
            <p>
              {diff.gone === "both"
                ? "Ninguno de los dos lados tiene ya este archivo: se borró o cambió de nombre en ambos."
                : diff.gone
                  ? `${names[diff.gone]} no tiene este archivo (se borró o cambió de nombre) y ${names[diff.gone === "ours" ? "theirs" : "ours"].toLowerCase()} sí.`
                  : "Este archivo tiene un conflicto. Elige una versión o edítalo y márcalo como resuelto."}
            </p>
            {!diff.gone && diff.hunks.length > 0 && (
              <>
                <span className="legend">{names.ours}</span>
                <span className="legend theirs">{names.theirs}</span>
              </>
            )}
            {conflictChoices(state, diff.gone).map((c) => (
              <Button key={c.side} small onClick={() => onFileAction(c.side)} title={c.title}>{c.label}</Button>
            ))}
          </div>
        )}
        {diff?.binary && message("Archivo binario", "No se puede mostrar el diff.")}
        {diff?.tooLarge && message("Diff demasiado grande", `Tiene ${(diff.additions + diff.deletions).toLocaleString("es")} líneas y no se muestra.`)}
        {submodule && <SubmoduleDiffView diff={submodule} onOpen={onOpenSubmodule} />}
        {diff && !submodule && !diff.gone && !diff.binary && !diff.tooLarge && diff.hunks.length === 0 && message("Sin cambios de contenido", "Puede ser un cambio de permisos o un archivo vacío.")}
        {diff?.hunks.map((h, i) => (
          <div key={i} className="hunk">
            <div className="hunk-head">
              <span className="mono" title={h.header}>{h.header}</span>
              {editable &&
                (target.source === "unstaged" ? (
                  <>
                    <Button small onClick={() => onHunk(i, "discard")} title="Descartar estos cambios del archivo">Descartar bloque</Button>
                    <Button small onClick={() => onHunk(i, "stage")}>Preparar bloque</Button>
                  </>
                ) : (
                  <Button small onClick={() => onHunk(i, "unstage")}>Quitar bloque</Button>
                ))}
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
