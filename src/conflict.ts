import { ConflictSide, GoneSide, RepoState } from "./api";
import { Key, t } from "./i18n";

type Ours = "current" | "target";
type Theirs = "merged" | "yourCommit" | "picked" | "reverted" | "incoming";
/** Each one has its own texts: `diff.currentName`, `diff.currentUse`… */
interface Sides {
  ours: Ours;
  theirs: Theirs;
}

// Never "mine" and "theirs": in a rebase git swaps the sides, and "ours" is the
// branch you rebase onto. Each side is named after where it comes from.
const SIDES: Partial<Record<RepoState, Sides>> = {
  merge: { ours: "current", theirs: "merged" },
  rebase: { ours: "target", theirs: "yourCommit" },
  "cherry-pick": { ours: "current", theirs: "picked" },
  revert: { ours: "current", theirs: "reverted" },
};

/** Applying a stash or a patch. */
const OTHER: Sides = { ours: "current", theirs: "incoming" };

/** What each side of a conflict is called, for the colours of the conflict view. */
export function sideNames(state: RepoState): Record<ConflictSide, string> {
  const s = SIDES[state] ?? OTHER;
  return { ours: t(`diff.${s.ours}Name`), theirs: t(`diff.${s.theirs}Name`) };
}

/** Which side no longer has a conflicted file. */
export function goneText(state: RepoState, gone: GoneSide): string {
  if (gone === "both") return t("diff.goneFromBoth");
  const { theirs } = SIDES[state] ?? OTHER;
  return gone === "theirs" ? t(`diff.${theirs}Missing`) : t(`diff.${theirs}Only`);
}

export interface ConflictChoice {
  side: ConflictSide;
  label: string;
  title: string;
}

/** The ways to settle a conflicted file. `gone`: the side that doesn't have it. */
export function conflictChoices(state: RepoState, gone: GoneSide | null): ConflictChoice[] {
  const s = SIDES[state] ?? OTHER;
  if (gone === null) {
    return (["ours", "theirs"] as const).map((side) => ({
      side,
      label: t(`diff.${s[side]}Use`),
      title: t(`diff.${s[side]}Keep`),
    }));
  }
  const remove = { label: t("diff.deleteFile") };
  if (gone === "both") return [{ side: "ours", ...remove, title: t("diff.goneFromBothHint") }];
  const kept = gone === "ours" ? "theirs" : "ours";
  return [
    { side: kept, label: t("diff.keepFile"), title: t(`diff.${s[kept]}Keep`) },
    { side: gone, ...remove, title: t(`diff.${s[gone]}Delete`) },
  ];
}

/** What a repository is in the middle of. */
export const STATE_TEXT: Record<string, Key> = {
  merge: "repo.stateMerge",
  rebase: "repo.stateRebase",
  "cherry-pick": "repo.stateCherryPick",
  revert: "repo.stateRevert",
  bisect: "repo.stateBisect",
  apply: "repo.stateApply",
};
