import { ConflictSide, GoneSide, RepoState } from "./api";

interface SideName {
  /** As in "Usar la rama actual". */
  name: string;
  /** For small buttons. */
  short: string;
}

const CURRENT: SideName = { name: "la rama actual", short: "Actual" };

// Never "mine" and "theirs": in a rebase git swaps the sides, and "ours" is the
// branch you rebase onto. Each side is named after where it comes from.
const SIDES: Partial<Record<RepoState, Record<ConflictSide, SideName>>> = {
  merge: { ours: CURRENT, theirs: { name: "la rama que se fusiona", short: "Fusionada" } },
  rebase: { ours: { name: "la rama de destino", short: "Destino" }, theirs: { name: "tu commit", short: "Tu commit" } },
  "cherry-pick": { ours: CURRENT, theirs: { name: "el commit que se aplica", short: "Commit" } },
  revert: { ours: CURRENT, theirs: { name: "el resultado de revertir", short: "Revertido" } },
};

/** Applying a stash or a patch. */
const OTHER: Record<ConflictSide, SideName> = { ours: CURRENT, theirs: { name: "los cambios que llegan", short: "Entrante" } };

const capitalize = (s: string) => s[0].toUpperCase() + s.slice(1);

/** What each side of a conflict is called, for the colours of the conflict view. */
export function sideNames(state: RepoState): Record<ConflictSide, string> {
  const s = SIDES[state] ?? OTHER;
  return { ours: capitalize(s.ours.name), theirs: capitalize(s.theirs.name) };
}

export interface ConflictChoice {
  side: ConflictSide;
  label: string;
  short: string;
  title: string;
}

/** The ways to settle a conflicted file. `gone`: the side that doesn't have it. */
export function conflictChoices(state: RepoState, gone: GoneSide | null): ConflictChoice[] {
  const s = SIDES[state] ?? OTHER;
  if (gone === null) {
    return (["ours", "theirs"] as const).map((side) => ({
      side,
      label: `Usar ${s[side].name}`,
      short: s[side].short,
      title: `Quedarse con la versión de «${s[side].name}»`,
    }));
  }
  if (gone === "both") {
    return [{ side: "ours", label: "Borrar el archivo", short: "Borrar", title: "El archivo no está en ninguno de los dos lados" }];
  }
  const kept = gone === "ours" ? "theirs" : "ours";
  return [
    { side: kept, label: "Conservar el archivo", short: "Conservar", title: `Quedarse con la versión de «${s[kept].name}»` },
    { side: gone, label: "Borrar el archivo", short: "Borrar", title: `Como en «${s[gone].name}», donde no está` },
  ];
}
