import { openUrl } from "@tauri-apps/plugin-opener";
import { api, BranchInfo, CommitRow, RefLabel } from "../api";
import { branchRef, tagRef } from "../compare";
import { actionOf, menuItem } from "../commands/registry";
import { MenuEntry, MenuPoint, modKey } from "../components/ui";
import type { WorktreeActions } from "../components/Worktrees";
import { CommandError } from "../errors";
import { commitWebUrl } from "../forge";
import { ALL_BRANCHES, canHide, commitOf, hideRefs, isFiltering, isShown, refName, showRefs } from "../history";
import { t, tx } from "../i18n";
import { pullRef } from "../pulls";
import type { Join } from "./useJoin";
import type { Navigation } from "./useNavigation";
import type { Remote } from "./useRemote";
import { errorToast, Repo } from "./useRepoData";
import type { View } from "./useView";

const badBranchName = (name: string) => (/\s/.test(name) ? t("repo.branchNoSpaces") : null);

/** Branches, tags, remotes and commits: what can be done with each one. */
export function useRefs(repo: Repo, view: View, nav: Navigation, remotes: Remote, worktrees: WorktreeActions, join: Join, onOpenRepo: (path: string) => void) {
  const { path, ui, info, log, headName, hosts, filter, setRefFilter, load, readUndo, undoAction, run, runPush } = repo;
  const { compareHead, compare, compareCommits } = nav;
  const { setRebaseBase } = view;
  const { requestOf, createRequest, pullOf, showPull, forge } = remotes;

  const newBranch = async (start: string | null, startLabel: string) => {
    const v = await ui.prompt({
      title: t("repo.newBranch"),
      message: tx("repo.from", { ref: <code>{startLabel}</code> }),
      fields: [
        { name: "name", label: t("repo.name"), placeholder: t("repo.branchExample"), mono: true, validate: badBranchName },
        { name: "switch", label: t("repo.switchToNew"), checkbox: true, value: "true" },
      ],
      confirm: t("repo.createBranch"),
    });
    if (!v?.name.trim()) return;
    await run(() => api.createBranch(path, v.name.trim(), start, v.switch === "true"), t("repo.branchCreated", { name: v.name.trim() }));
  };

  const newTag = async (sha: string) => {
    const v = await ui.prompt({
      title: t("repo.newTag"),
      message: tx("repo.at", { ref: <code>{sha.slice(0, 7)}</code> }),
      fields: [
        { name: "name", label: t("repo.name"), placeholder: "v1.0.0", mono: true },
        { name: "message", label: t("repo.tagMessage"), multiline: true },
      ],
      confirm: t("repo.createTag"),
    });
    if (!v?.name.trim()) return;
    await run(() => api.createTag(path, v.name.trim(), sha, v.message || null), t("repo.tagCreated", { name: v.name.trim() }));
  };

  const checkout = (branch: string, remote: boolean) =>
    run(() => api.checkout(path, branch, remote), t("repo.nowOn", { branch: remote ? branch.split("/").slice(1).join("/") : branch }), { label: t("repo.switching") });

  const deleteBranch = async (b: BranchInfo) => {
    const ok = await ui.confirm({ title: t("repo.deleteBranchAsk", { name: b.name }), message: t("repo.onlyLocalBranch"), confirm: t("repo.delete"), danger: true });
    if (!ok) return;
    try {
      await api.deleteBranch(path, b.name, false);
      ui.toast(t("repo.branchDeleted", { name: b.name }), "success", { actions: undoAction(await readUndo()) });
    } catch (e) {
      if (e instanceof CommandError && e.code === "branchNotMerged") {
        const back = await api.canUndo(path, { kind: "deleteBranch", name: b.name }).catch(() => false);
        const force = await ui.confirm({
          title: t("repo.unmergedTitle"),
          message: t(back ? "repo.unmergedText" : "repo.unmergedFinal", { name: b.name }),
          confirm: t("repo.deleteAnyway"),
          danger: true,
        });
        if (force) await run(() => api.deleteBranch(path, b.name, true), t("repo.branchDeleted", { name: b.name }));
        return;
      }
      ui.toast(t("repo.branchNotDeleted", { name: b.name }), "error", errorToast(e, onOpenRepo));
    }
    load();
  };

  /** What the branch's menu says about the graph. */
  const graphMenu = (b: BranchInfo, remote: boolean): MenuEntry[] => {
    const ref = refName(b.name, remote);
    // Its own remote branch would keep the same commits in the graph.
    const refs = !remote && b.upstream?.endsWith(`/${b.name}`) ? [ref, refName(b.upstream, true)] : [ref];
    const only = filter.only.length > 0;
    const own = only ? [ref] : refs;
    return [
      isShown(filter, ref)
        ? { label: t("history.hide"), icon: "filter", disabled: (!remote && b.isHead && !only) || !canHide(filter, ref), onClick: () => setRefFilter(hideRefs(filter, own)) }
        : { label: t("history.show"), icon: "filter", onClick: () => setRefFilter(showRefs(filter, own)) },
      { label: t("history.onlyThis"), disabled: only && filter.only.length === 1 && filter.only[0] === ref, onClick: () => setRefFilter({ only: [ref], hidden: [] }) },
      ...(isFiltering(filter) ? [{ label: t("history.showAll"), onClick: () => setRefFilter(ALL_BRANCHES) }] : []),
    ];
  };

  const branchMenu = (e: React.MouseEvent, b: BranchInfo, remote: boolean): void => {
    const isHead = !remote && b.isHead;
    const used = remote ? undefined : worktrees.used.get(b.name);
    const joined = isHead ? { merge: null, rebase: null } : join.withCurrent(branchRef(b.name, remote));
    const items: MenuEntry[] = [
      used ? { label: t("worktrees.openUsing"), icon: "folder-tree", disabled: used.missing, onClick: () => worktrees.open(used) } :
      { label: remote ? t("repo.checkoutRemote") : t("repo.checkout"), icon: "square-check", hint: t("repo.doubleClick"), disabled: isHead, onClick: () => checkout(b.name, remote) },
      "-",
      // With what each one would do, as when dropping one branch on another.
      joined.merge ?? { label: t("repo.mergeInto", { from: b.name, into: headName }), icon: "git-merge", disabled: true },
      joined.rebase ?? { label: t("repo.rebaseOnto", { branch: headName, onto: b.name }), icon: "list", disabled: true },
      "-",
      { label: t("inspect.compareWith", { name: headName }), icon: "arrow-left-right", disabled: isHead || !compareHead, onClick: () => compareHead && compare(compareHead, branchRef(b.name, remote), "contribution") },
      { label: t("repo.branchFromHere"), icon: "git-branch", onClick: () => newBranch(branchRef(b.name, remote), b.name) },
      { label: t("worktrees.from"), icon: "folder-tree", onClick: () => worktrees.create({ branch: b, remote }) },
    ];
    if (!remote) {
      items.push({
        label: t("repo.rename"),
        onClick: async () => {
          const v = await ui.prompt({ title: t("repo.renameTitle"), fields: [{ name: "name", label: t("repo.newName"), value: b.name, mono: true, validate: badBranchName }], confirm: t("repo.renameConfirm") });
          if (v?.name.trim() && v.name.trim() !== b.name) run(() => api.renameBranch(path, b.name, v.name.trim()), t("repo.branchRenamed"));
        },
      });
      if (isHead) items.push(menuItem(actionOf("push")));
    }
    const page = remote ? null : requestOf(b);
    const pull = pullOf(b.name, remote);
    if (pull) {
      items.push({ label: t("pulls.see", { ref: pullRef(forge!.service, pull.number) }), icon: "git-pull-request", onClick: () => showPull(pull) });
    } else if (page) {
      items.push({
        label: t(page.service === "gitlab" ? "repo.newMergeRequest" : "repo.newPullRequest"),
        icon: "git-pull-request",
        // Only the current branch can be pushed from here.
        hint: !b.upstream && !b.isHead ? t("repo.notPushed") : undefined,
        disabled: !b.upstream && !b.isHead,
        onClick: () => createRequest(b),
      });
    }
    items.push("-", { label: t("repo.copyName"), icon: "copy", onClick: () => navigator.clipboard.writeText(b.name) }, "-", ...graphMenu(b, remote), "-");
    if (remote) {
      items.push({
        label: t("repo.deleteFromRemote"),
        icon: "trash-2",
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({ title: t("repo.deleteRemoteAsk", { name: b.name }), message: t("repo.deleteRemoteText"), confirm: t("repo.delete"), danger: true });
          if (ok) runPush((task) => api.deleteRemoteBranch(path, b.name, task), t("repo.remoteDeleted", { name: b.name }), t("repo.deleting"));
        },
      });
    } else {
      items.push({ label: t("repo.deleteMenu"), icon: "trash-2", danger: true, disabled: isHead, onClick: () => deleteBranch(b) });
    }
    ui.menu(e, items);
  };

  const tagMenu = (e: React.MouseEvent, tag: string) => {
    const remote = info?.remotes.includes("origin") ? "origin" : info?.remotes[0];
    ui.menu(e, [
      { label: remote ? t("repo.pushTag", { remote }) : t("repo.pushTagNoRemote"), disabled: !remote, onClick: () => remote && runPush((task) => api.pushTag(path, remote, tag, task), t("repo.tagPushed", { name: tag }), t("repo.pushing")) },
      // From the tag, to see what came after it: a tag is usually behind.
      { label: t("inspect.compareWith", { name: headName }), icon: "arrow-left-right", disabled: !compareHead, onClick: () => compareHead && compare(tagRef(tag), compareHead, "contribution") },
      { label: t("repo.branchFromHere"), icon: "git-branch", onClick: () => newBranch(`refs/tags/${tag}`, tag) },
      { label: t("repo.copyName"), icon: "copy", onClick: () => navigator.clipboard.writeText(tag) },
      "-",
      {
        label: t("repo.deleteTagMenu"),
        icon: "trash-2",
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({ title: t("repo.deleteTagAsk", { name: tag }), message: t("repo.onlyLocal"), confirm: t("repo.delete"), danger: true });
          if (ok) run(() => api.deleteTag(path, tag), t("repo.tagDeleted", { name: tag }));
        },
      },
    ]);
  };

  const addRemote = async () => {
    const v = await ui.prompt({
      title: t("repo.addRemote"),
      fields: [
        { name: "name", label: t("repo.name"), value: info?.remotes.length ? "" : "origin" },
        { name: "url", label: "URL", placeholder: t("repo.urlExample"), mono: true },
      ],
      confirm: t("repo.add"),
    });
    if (v?.name.trim() && v.url.trim()) await run(() => api.addRemote(path, v.name.trim(), v.url.trim()), t("repo.remoteAdded"));
  };

  const remoteMenu = (e: React.MouseEvent, remote: string) =>
    ui.menu(e, [
      menuItem(actionOf("fetch")),
      menuItem(actionOf("addRemote"), { label: t("repo.addAnotherRemote"), icon: "plus" }),
      "-",
      {
        label: t("repo.removeNamed", { name: remote }),
        icon: "trash-2",
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({ title: t("repo.removeRemoteAsk", { name: remote }), message: t("repo.removeRemoteText"), confirm: t("repo.remove"), danger: true });
          if (ok) run(() => api.removeRemote(path, remote), t("repo.remoteRemoved"));
        },
      },
    ]);

  const webUrl = (sha: string) => {
    if (!info) return null;
    const i = Math.max(0, info.remotes.indexOf("origin"));
    return info.remoteUrls[i] ? commitWebUrl(info.remoteUrls[i], sha, hosts) : null;
  };

  const commitMenu = (e: MenuPoint, c: { id: string; summary: string; parents?: string[] }) => {
    const short = c.id.slice(0, 7);
    const isHead = c.id === info?.headTarget;
    const parents = c.parents ?? commitOf(log, c.id)?.parents ?? [];
    const url = webUrl(c.id);
    const host = url ? new URL(url).hostname.replace(/^www\./, "") : "";
    ui.menu(e, [
      { label: t("repo.checkoutCommit"), icon: "square-check", hint: t("repo.detached"), disabled: isHead, onClick: () => run(() => api.checkoutCommit(path, c.id), t("repo.headAt", { sha: short }), { label: t("repo.switchingShort") }) },
      { label: t("repo.branchHere"), icon: "git-branch", onClick: () => newBranch(c.id, short) },
      { label: t("worktrees.from"), icon: "folder-tree", onClick: () => worktrees.create({ sha: c.id }) },
      { label: t("repo.tagHere"), icon: "tag", onClick: () => newTag(c.id) },
      { label: t("inspect.compareWith", { name: headName }), icon: "arrow-left-right", hint: t("inspect.compareClick", { key: modKey }), disabled: isHead || !info?.headTarget, onClick: () => info?.headTarget && compareCommits(c.id, info.headTarget) },
      "-",
      ...(isHead
        ? [
            {
              label: t("repo.undoCommit"),
              icon: "undo-2" as const,
              hint: t("repo.keepsChanges"),
              disabled: parents.length !== 1,
              onClick: () => run(() => api.reset(path, "HEAD~1", "soft"), t("repo.commitUndone")),
            },
          ]
        : []),
      { label: t("repo.cherryPickInto", { branch: headName }), icon: "git-commit", disabled: isHead, onClick: () => join.once(() => join.pickHere(c.id)) },
      { label: t("commands.moveHere"), icon: "git-branch", onClick: () => join.once(() => join.moveHere(c.id)) },
      { label: t("repo.revertCommit"), icon: "undo-2", onClick: () => run(() => api.revert(path, c.id), t("repo.reverted"), { label: t("repo.reverting") }) },
      { label: t("repo.rebaseFromHere"), icon: "list", hint: t("repo.rebaseHint"), disabled: isHead || !info?.head, onClick: () => setRebaseBase({ sha: c.id, label: short }) },
      "-",
      { heading: t("repo.resetHere", { branch: headName }) },
      { label: "Soft", hint: t("repo.softHint"), disabled: isHead, onClick: () => run(() => api.reset(path, c.id, "soft"), t("repo.resetTo", { sha: short })) },
      { label: "Mixed", hint: t("repo.mixedHint"), disabled: isHead, onClick: () => run(() => api.reset(path, c.id, "mixed"), t("repo.resetTo", { sha: short })) },
      {
        label: "Hard…",
        hint: t("repo.hardHint"),
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({
            title: t("repo.resetHardAsk"),
            message: t("repo.resetHardText", { branch: headName, sha: short }),
            confirm: t("repo.resetHard"),
            danger: true,
          });
          if (ok) run(() => api.reset(path, c.id, "hard"), t("repo.resetTo", { sha: short }));
        },
      },
      "-",
      ...(url ? [{ label: t("repo.openOn", { host }), icon: "external-link" as const, onClick: () => openUrl(url) }] : []),
      { label: t("repo.copySha"), icon: "copy", onClick: () => navigator.clipboard.writeText(c.id) },
      { label: t("repo.copyMessage"), onClick: () => navigator.clipboard.writeText(c.summary) },
    ]);
  };

  const refMenu = (e: React.MouseEvent, r: RefLabel) => {
    if (r.kind === "tag") return tagMenu(e, r.name);
    const list = r.kind === "remote" ? info?.remoteBranches : info?.localBranches;
    const b = list?.find((x) => x.name === r.name);
    if (b) branchMenu(e, b, r.kind === "remote");
  };

  const activate = (c: CommitRow) => {
    const local = c.refs.find((r) => r.kind === "local");
    const remote = c.refs.find((r) => r.kind === "remote");
    if (local) checkout(local.name, false);
    else if (remote && !c.refs.some((r) => r.kind === "head")) checkout(remote.name, true);
  };

  return { newBranch, newTag, checkout, branchMenu, tagMenu, addRemote, remoteMenu, commitMenu, refMenu, activate };
}

export type Refs = ReturnType<typeof useRefs>;
