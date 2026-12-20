import type { ReactNode } from "react";
import { api, SubmoduleFollow } from "../api";
import { branchRef, refName } from "../compare";
import { Choice, Drop, dropOf, Facts, Thing } from "../drag";
import { commitOf } from "../history";
import { gap, t, tx } from "../i18n";
import { requestInto } from "../pulls";
import { MergeNote, MoveNote, RebaseNote } from "../components/JoinNote";
import type { MenuItem, MenuPoint } from "../components/ui";
import type { WorktreeActions } from "../components/Worktrees";
import type { Remote } from "./useRemote";
import type { Repo } from "./useRepoData";

/** Merge, rebase, pull requests, cherry-pick and moving branches: from a drop, a menu or the palette. */
export function useJoin(repo: Repo, remote: Remote, worktrees: WorktreeActions) {
  const { path, ui, info, status, log, hosts, busyRef, turn, run } = repo;
  const facts: Facts | null =
    info && status ? { info, state: status.state, dirty: status.staged.length + status.unstaged.length + status.conflicted.length > 0, log, used: worktrees.used, request: (b, into) => requestInto(info, b, into, hosts) } : null;
  const head: Thing | null = info?.head ? { kind: "branch", ref: branchRef(info.head, false) } : null;

  /** One at a time, as the actions of the registry. */
  const once = (work: () => unknown) => {
    if (busyRef.current || turn.taken) ui.toast(t("repo.waitBusy"));
    else void turn.take(work);
  };

  /**
   * Switch first, if it has to, and then the rest, as one thing. If the rest doesn't even
   * start, the user goes back to where they were, with their changes.
   */
  const afterSwitching = (switchTo: string | null, work: () => Promise<SubmoduleFollow>, success: string, label: string) =>
    run(
      async () => {
        const from = info?.head;
        const first = switchTo ? await api.checkout(path, switchTo, false) : null;
        let then: SubmoduleFollow;
        try {
          then = await work();
        } catch (e) {
          if (first && from && (await api.workingStatus(path).catch(() => null))?.state === "clean") {
            // The undo of the switch, which checks that nothing else has changed since.
            const last = await api.undoLast(path).catch(() => null);
            const back = last?.kind === "checkout" ? api.undoRun(path, last.id) : api.checkout(path, from, false);
            await back.then(
              () => ui.toast(t("drag.switchedBack", { branch: from }), "warn"),
              () => ui.toast(t("drag.stayed", { branch: switchTo! }), "warn"),
            );
          }
          throw e;
        }
        return first ? { updated: [...new Set([...first.updated, ...then.updated])], warnings: [...first.warnings, ...then.warnings] } : then;
      },
      success,
      { label },
    );

  const move = async (c: Extract<Choice, { action: "move" }>) => {
    const sha = c.to.slice(0, 7);
    const loss = await api.movePreview(path, c.branch, c.to).catch(() => null);
    if (!loss || loss.leftOut > 0 || c.current) {
      const back = !!loss?.nowhere && (await api.canUndo(path, { kind: "moveBranch", name: c.branch, to: c.to }).catch(() => false));
      const ok = await ui.confirm({
        title: t("drag.moveAsk", { branch: c.branch, sha }),
        message: (
          <>
            {loss && loss.leftOut > 0 && <p>{t("drag.moveLeaves", { n: loss.leftOut, branch: c.branch })}{gap()}{loss.nowhere > 0 && t(back ? "drag.moveNowhere" : "drag.moveNowhereFinal", { n: loss.nowhere })}</p>}
            {c.current && <p>{t("drag.moveCurrent", { sha })}</p>}
          </>
        ),
        confirm: t("drag.move"),
        danger: !loss || loss.leftOut > 0,
      });
      if (!ok) return;
    }
    await run(() => api.moveBranch(path, c.branch, c.from, c.to), t("drag.moved", { branch: c.branch, sha }), { label: t("drag.moving") });
  };

  /** Do it, with whatever it asks first. */
  const choose = (c: Choice): unknown => {
    if (c.off) return ui.toast(t(c.off.key, c.off.params));
    switch (c.action) {
      case "merge":
        return afterSwitching(c.switchTo, () => api.merge(path, c.from, false), t("repo.merged"), t("repo.merging"));
      case "rebase":
        return afterSwitching(c.switchTo, () => api.rebase(path, c.onto), t("repo.rebased"), t("repo.rebasing"));
      case "request":
        return remote.createRequest(c.branch, c.page);
      case "cherryPick":
        return run(() => api.cherryPick(path, c.id), t("repo.cherryPicked"), { label: t("repo.cherryPicking") });
      case "move":
        return move(c);
    }
  };

  const detail = (first: ReactNode, rest: ReactNode) => (
    <>
      {first && <span className="menu-first">{first}</span>}
      {rest}
    </>
  );

  /** The entry of a menu for a choice. */
  const itemOf = (c: Choice): MenuItem => {
    const off = c.off && <span className="menu-off">{t(c.off.key, c.off.params)}</span>;
    const switching = "switchTo" in c && c.switchTo && t("drag.switchFirst", { branch: c.switchTo });
    const base = { disabled: !!c.off, onClick: () => once(() => choose(c)) };
    switch (c.action) {
      case "merge":
        return { ...base, icon: "git-merge", label: t("repo.mergeInto", { from: refName(c.from), into: c.into }), detail: detail(switching, off || <MergeNote path={path} from={c.from} into={branchRef(c.into, false)} />) };
      case "rebase":
        return { ...base, icon: "list", label: t("repo.rebaseOnto", { branch: c.branch, onto: refName(c.onto) }), detail: detail(switching, off || <RebaseNote path={path} branch={c.branch} onto={c.onto} />) };
      case "request": {
        const gitlab = (c.page?.service ?? remote.requests?.service) === "gitlab";
        return { ...base, icon: "git-pull-request", label: t(gitlab ? "drag.mergeRequestInto" : "drag.requestInto", { from: c.branch.name, into: c.into }), detail: off || undefined };
      }
      case "cherryPick":
        return { ...base, icon: "git-commit", label: t("repo.cherryPickInto", { branch: c.into }), detail: off || commitOf(log, c.id)?.summary || c.id.slice(0, 7) };
      case "move":
        return { ...base, icon: "git-branch", label: t("drag.moveTo", { branch: c.branch, sha: c.to.slice(0, 7) }), detail: off || <MoveNote path={path} branch={c.branch} to={c.to} /> };
    }
  };

  const drop = (what: Thing, on: Thing): Drop | null => (facts ? dropOf(facts, what, on) : null);

  /** What a drop offers. Nothing runs until one is chosen. */
  const dropMenu = (at: MenuPoint, what: Thing, on: Thing) => {
    const d = drop(what, on);
    if (d && !d.off) ui.menu(at, d.choices.map(itemOf));
  };

  /** For the menu of a branch: merge it into the current one, or rebase the current one onto it. */
  const withCurrent = (ref: string): { merge: MenuItem | null; rebase: MenuItem | null } => {
    const it: Thing = { kind: "branch", ref };
    const merge = head && drop(it, head)?.choices.find((c) => c.action === "merge");
    const rebase = head && drop(head, it)?.choices.find((c) => c.action === "rebase");
    return { merge: merge ? itemOf(merge) : null, rebase: rebase ? itemOf(rebase) : null };
  };

  /** Choose another branch, with what it would do under it, and do it. */
  const pickBranch = async (kind: "merge" | "rebase") => {
    if (!info?.head || !head) return;
    const others = [
      ...info.localBranches.filter((b) => !b.isHead).map((b) => [branchRef(b.name, false), b.name] as [string, string]),
      ...info.remoteBranches.map((b) => [branchRef(b.name, true), b.name] as [string, string]),
    ];
    const current = info.head;
    const v = await ui.prompt({
      title: t(kind === "merge" ? "commands.mergeTitle" : "commands.rebaseTitle", { branch: current }),
      fields: [{
        name: "ref",
        label: t("commands.branch"),
        options: others,
        value: (kind === "merge" ? others[0] : others.find(([ref]) => ref === `refs/remotes/${info.localBranches.find((b) => b.isHead)?.upstream}`) ?? others[0])?.[0],
        describe: (ref) => (kind === "merge" ? <MergeNote path={path} from={ref} into={head.kind === "branch" ? head.ref : ""} /> : <RebaseNote path={path} branch={current} onto={ref} />),
      }],
      confirm: t(kind === "merge" ? "commands.doMerge" : "commands.doRebase"),
    });
    if (!v?.ref) return;
    const it: Thing = { kind: "branch", ref: v.ref };
    const c = (kind === "merge" ? drop(it, head) : drop(head, it))?.choices.find((x) => x.action === kind);
    if (c) await choose(c);
  };

  /** Choose a local branch and move it to `id`. */
  const moveHere = async (id: string) => {
    if (!info) return;
    const sha = id.slice(0, 7);
    const options = info.localBranches.filter((b) => b.target !== id).map((b) => [b.name, b.name] as [string, string]);
    if (options.length === 0) return ui.toast(t("commands.noOtherBranch"));
    const v = await ui.prompt({
      title: t("commands.moveTitle", { sha }),
      message: tx("repo.at", { ref: <code>{commitOf(log, id)?.summary ?? sha}</code> }),
      fields: [{ name: "branch", label: t("commands.branch"), options, value: options.find(([name]) => name === info.head)?.[0] ?? options[0][0], describe: (name) => <MoveNote path={path} branch={name} to={id} /> }],
      confirm: t("drag.move"),
    });
    const c = v?.branch ? drop({ kind: "branch", ref: branchRef(v.branch, false) }, { kind: "commit", id })?.choices[0] : undefined;
    if (c) await choose(c);
  };

  /** Pick a commit into the current branch, if it can be. */
  const pickHere = (id: string) => {
    const c = head && drop({ kind: "commit", id }, head)?.choices[0];
    return c ? choose(c) : undefined;
  };

  return { facts, drop, dropMenu, withCurrent, pickBranch, moveHere, pickHere, once };
}

export type Join = ReturnType<typeof useJoin>;
