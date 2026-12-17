import type { ReflogEntry, UndoInfo } from "./api";

const NAMES: Record<UndoInfo["kind"], (subject: string) => string> = {
  commit: (s) => `commit ${s}`,
  amend: () => "corrección del último commit",
  merge: (s) => `merge de ${s}`,
  rebase: (s) => `rebase sobre ${s}`,
  cherryPick: (s) => `cherry-pick de ${s}`,
  revert: (s) => `revert de ${s}`,
  pull: () => "pull",
  reset: (s) => `reset a ${s}`,
  checkout: (s) => `cambio a ${s}`,
  createBranch: (s) => `creación de la rama ${s}`,
  renameBranch: (s) => `cambio de nombre a ${s}`,
  deleteBranch: (s) => `borrado de la rama ${s}`,
  moveBranch: (s) => `movimiento de la rama ${s}`,
  deleteTag: (s) => `borrado de la etiqueta ${s}`,
  createTag: (s) => `creación de la etiqueta ${s}`,
  dropStash: () => "borrado del stash",
  discard: (s) => (/^\d+$/.test(s) ? `descarte de ${s} archivos` : `descarte de ${s.split("/").pop()}`),
};

/** "Deshacer merge de feature". */
export const undoLabel = ({ kind, subject }: UndoInfo) => `Deshacer ${NAMES[kind](subject ?? "")}`.trim();

/** What a line of the reflog did, in a few words. */
export function reflogAction({ action }: Pick<ReflogEntry, "action">): string {
  const verb = action.split(" ")[0];
  const names: Record<string, string> = {
    commit: /initial/.test(action) ? "Primer commit" : /amend/.test(action) ? "Corrección" : /merge/.test(action) ? "Merge" : "Commit",
    checkout: "Cambio",
    merge: "Merge",
    rebase: "Rebase",
    pull: "Pull",
    reset: "Reset",
    "cherry-pick": "Cherry-pick",
    revert: "Revert",
    clone: "Clonado",
    branch: "Rama",
  };
  return names[verb.replace(/:$/, "")] ?? (verb || "Otro");
}
