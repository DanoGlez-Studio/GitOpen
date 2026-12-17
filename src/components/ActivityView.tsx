import { useEffect, useState } from "react";
import { api, fullDate, ReflogEntry, relativeTime } from "../api";
import { reflogAction } from "../undo";
import { Button, EmptyState, ErrorState, IconButton, Pill, SkeletonLines } from "./ui";

interface Props {
  repo: string;
  version: number;
  onClose: () => void;
  onPick: (id: string) => void;
  onBranchHere: (entry: ReflogEntry) => void;
  onReturn: (entry: ReflogEntry) => void;
}

/** Everywhere HEAD has been, newest first: the way back to commits that no branch has any more. */
export function ActivityView({ repo, version, onClose, onPick, onBranchHere, onReturn }: Props) {
  const [entries, setEntries] = useState<ReflogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.reflog(repo).then(
      (e) => live && (setEntries(e), setError(null)),
      (e) => live && setError(String(e)),
    );
    return () => {
      live = false;
    };
  }, [repo, version]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="diff-view">
      <div className="diff-head">
        <IconButton icon="arrow-left" label="Volver (Esc)" onClick={onClose} />
        <strong>Actividad</strong>
        <span className="hint">Todo lo que ha movido tu repositorio, también desde la terminal</span>
      </div>
      <div className="diff-body flush">
        {error ? (
          <ErrorState title="No se ha podido leer la actividad" message={error} />
        ) : !entries ? (
          <SkeletonLines widths={["70%", "90%", "55%", "80%", "65%"]} />
        ) : entries.length === 0 ? (
          <EmptyState title="Todavía no hay actividad">Aparecerá aquí con tu primer commit.</EmptyState>
        ) : (
          <ul className="activity">
            {entries.map((e, i) => (
              <li key={e.index}>
                <Pill>{reflogAction(e)}</Pill>
                <button className="activity-text" disabled={!e.summary} onClick={() => onPick(e.id)} title={e.message}>
                  <span>{e.summary ?? "Este commit ya no existe"}</span>
                  <span className="muted small">{e.message}</span>
                </button>
                <span className="mono muted">{e.shortId}</span>
                <span className="muted small activity-time" title={fullDate(e.time)}>{relativeTime(e.time)}</span>
                <span className="activity-actions">
                  {i === 0 ? (
                    <Pill tone="accent">Estás aquí</Pill>
                  ) : (
                    e.summary && (
                      <>
                        <Button small onClick={() => onBranchHere(e)}>Crear rama aquí</Button>
                        <Button small onClick={() => onReturn(e)}>Volver a este punto</Button>
                      </>
                    )
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
