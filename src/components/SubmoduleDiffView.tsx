import { CommitBrief, relativeTime, SubmoduleDiff } from "../api";
import { Button, Pill } from "./ui";

const commits = (n: number) => `${n} ${n === 1 ? "commit" : "commits"}`;

function Commits({ title, list }: { title: string; list: CommitBrief[] }) {
  if (list.length === 0) return null;
  return (
    <section>
      <h4 className="sub-diff-title">{title}</h4>
      <ul className="sub-commits">
        {list.map((c) => (
          <li key={c.id} title={c.summary}>
            <code className="mono selectable">{c.shortId}</code>
            <span className="sub-commit-summary selectable">{c.summary}</span>
            <span className="muted small">{c.author} · {relativeTime(c.time)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function summary({ from, to, added, removed, known }: SubmoduleDiff): { text: string; warn?: boolean } | null {
  if (!from || !to || from === to) return null;
  if (!known) return { text: "No se pueden leer sus commits: el submódulo no está descargado o le faltan." };
  if (removed.length === 0) return { text: `Avanza ${commits(added.length)}.` };
  // Going back is usually a slip: the folder was left at an older version.
  if (added.length === 0) return { text: `Retrocede ${commits(removed.length)}: vuelve a una versión anterior.`, warn: true };
  return { text: `Cambia de historia: ${added.length === 1 ? "entra" : "entran"} ${commits(added.length)} y ${removed.length === 1 ? "sale" : "salen"} ${removed.length}.`, warn: true };
}

/** What changed in a submodule: the commit it points to, rather than lines of text. */
export function SubmoduleDiffView({ diff, onOpen }: { diff: SubmoduleDiff; onOpen?: () => void }) {
  const from = diff.from?.slice(0, 7);
  const to = diff.to?.slice(0, 7);
  const direction = summary(diff);
  return (
    <div className="sub-diff">
      <div className="sub-diff-head">
        <Pill tone="accent">{diff.foreign ? "otro repositorio" : "submódulo"}</Pill>
        <span className="mono selectable">
          {diff.foreign ? <>En {to ?? "ningún commit"}</>
            : !from ? <>Se añade en {to}</>
            : !to ? <>Se quita (estaba en {from})</>
            : from === to ? <>Sigue en {from}</>
            : <>{from} → {to}</>}
        </span>
        <span className="spacer" />
        {onOpen && <Button small onClick={onOpen}>Abrir en una pestaña</Button>}
      </div>
      {direction && <p className={direction.warn ? "warn-text" : undefined}>{direction.text}</p>}
      {diff.foreign && (
        <p className="muted">
          Es un repositorio dentro de este que no está en <code>.gitmodules</code>. GitOpen no lo incluye al preparar todo ni lo borra al descartar.
        </p>
      )}
      {diff.dirty && <p className="warn-text">Tiene cambios sin confirmar dentro. Para guardarlos, ábrelo y haz el commit allí.</p>}
      <Commits title="Entran" list={diff.added} />
      <Commits title="Salen" list={diff.removed} />
    </div>
  );
}
