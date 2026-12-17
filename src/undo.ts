import type { ReflogEntry, UndoInfo } from "./api";
import { Key, t } from "./i18n";

const UNDO: Record<UndoInfo["kind"], Key> = {
  commit: "diff.undoCommit",
  amend: "diff.undoAmend",
  merge: "diff.undoMerge",
  rebase: "diff.undoRebase",
  cherryPick: "diff.undoCherryPick",
  revert: "diff.undoRevert",
  pull: "diff.undoPull",
  reset: "diff.undoReset",
  checkout: "diff.undoCheckout",
  createBranch: "diff.undoCreateBranch",
  renameBranch: "diff.undoRenameBranch",
  deleteBranch: "diff.undoDeleteBranch",
  moveBranch: "diff.undoMoveBranch",
  deleteTag: "diff.undoDeleteTag",
  createTag: "diff.undoCreateTag",
  dropStash: "diff.undoDropStash",
  discard: "diff.undoDiscard",
};

/** "Deshacer merge de feature". */
export function undoLabel({ kind, subject }: UndoInfo): string {
  const s = subject ?? "";
  if (kind === "discard" && /^\d+$/.test(s)) return t("diff.undoDiscardFiles", { n: Number(s) });
  return t(UNDO[kind], { subject: kind === "discard" ? s.split("/").pop()! : s }).trim();
}

/** What a line of the reflog did, in a few words. */
export function reflogAction({ action }: Pick<ReflogEntry, "action">): string {
  const verb = action.split(" ")[0];
  const names: Record<string, Key> = {
    commit: /initial/.test(action) ? "diff.didInitial" : /amend/.test(action) ? "diff.didAmend" : /merge/.test(action) ? "diff.didMerge" : "diff.didCommit",
    checkout: "diff.didCheckout",
    merge: "diff.didMerge",
    rebase: "diff.didRebase",
    pull: "diff.didPull",
    reset: "diff.didReset",
    "cherry-pick": "diff.didCherryPick",
    revert: "diff.didRevert",
    clone: "diff.didClone",
    branch: "diff.didBranch",
  };
  const name = names[verb.replace(/:$/, "")];
  return name ? t(name) : verb || t("diff.didOther");
}
