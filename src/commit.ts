import { canStage, WorkingStatus } from "./api";
import type { Key } from "./i18n";

/** The files that "stage all" would prepare: not what is inside a submodule, nor a repository that isn't one. */
export const stageable = (status: Pick<WorkingStatus, "unstaged">) => status.unstaged.filter((e) => canStage(e.submodule));

/** Why there can't be a commit now, apart from its message. Amending can change only that. */
export function whyNoCommit(status: Pick<WorkingStatus, "staged" | "unstaged" | "conflicted">, amend: boolean): Key | null {
  if (status.conflicted.length > 0) return "panels.resolveFirst";
  if (amend || status.staged.length > 0 || stageable(status).length > 0) return null;
  return status.unstaged.length > 0 ? "commands.nothingToCommit" : "commands.noChanges";
}
