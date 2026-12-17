import { useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, BranchInfo, MergeMethod, NewPull, PullDetail, PullMode, PullRequest } from "../api";
import { useStored } from "../components/ui";
import { CommandError } from "../errors";
import { isTrusted, RequestPage, requestFor, requestsHome } from "../forge";
import { t } from "../i18n";
import { follow, inBackground, isCancelled } from "../operations";
import { checkoutName, pullRef, pullsByBranch, pushTarget, remoteOf } from "../pulls";
import { usePulls } from "../usePulls";
import type { Navigation } from "./useNavigation";
import { errorToast, isFollow, Repo } from "./useRepoData";
import type { View } from "./useView";

/** Fetch, pull, push and pull requests. */
export function useRemote(repo: Repo, view: View, { pick }: Navigation) {
  const { path, ui, info, data, mounted, busyRef, setBusy, head, remoteName, hosts, read, load, loadNews, readUndo, tell, noteSubmodules, undoAction, run, runRemote } = repo;
  const { selected, setReveal, comparing } = view;
  const [pullMode, setPullMode] = useStored<PullMode>("gitopen.pullMode", "ff");

  const doFetch = async () => {
    const before = read();
    const label = t("repo.fetchingFrom", { remote: remoteName });
    setBusy(label);
    try {
      await follow(path, label, (task) => api.fetch(path, task));
      const news = await loadNews(before);
      tell(t("repo.fetched"), "success", { text: news ? t("repo.sentence", { text: news.text }) : news === null ? t("repo.noNewCommits") : undefined });
    } catch (e) {
      if (isCancelled(e)) ui.toast(t("sync.fetchCancelled"));
      else tell(t("repo.fetchFailed"), "error", errorToast(e));
      await load();
    } finally {
      setBusy(null);
      pulls.refresh();
    }
  };

  const doPull = async (mode = pullMode) => {
    const before = read();
    const label = t("repo.fetchingFrom", { remote: (head && pushTarget(head, hosts)) ?? remoteName });
    setBusy(label);
    try {
      const moved = await follow(path, label, (task) => api.pull(path, mode, task));
      const undo = await readUndo();
      const news = await loadNews(before);
      tell(t("repo.pulled"), "success", { text: news ? t("repo.sentence", { text: news.text }) : undefined, actions: undoAction(undo) });
      if (isFollow(moved)) noteSubmodules(moved);
    } catch (e) {
      if (isCancelled(e)) ui.toast(t("sync.pullCancelled"), "info", { text: t("sync.pullCancelledText") });
      else tell(t("repo.pullFailed"), "error", errorToast(e));
      await load();
    } finally {
      setBusy(null);
    }
  };

  /** After cancelling a push: the remote may have received it before that. */
  const checkPush = async (sha: string, target: string) => {
    const label = t("sync.checkingPush");
    setBusy(label);
    const checked = await follow(path, label, (task) => api.fetch(path, task)).then(() => load(), () => false);
    const there = data.current?.info.remoteBranches.find((b) => b.name === target)?.target === sha;
    ui.toast(t("sync.pushCancelled"), checked && !there ? "info" : "warn", { text: !checked ? t("sync.pushUnknown") : there ? t("sync.pushArrived", { target }) : t("sync.pushNotArrived", { target }) });
  };

  const doPush = async (force: boolean) => {
    const ahead = head?.ahead ?? 0;
    const target = head && pushTarget(head, hosts);
    const label = t("repo.pushingTo", { remote: target ?? remoteName });
    setBusy(label);
    try {
      await follow(path, label, (task) => api.push(path, force, task));
      // The first push of a branch is usually to propose it.
      const first = !target && request ? [{ label: t(request.service === "gitlab" ? "repo.newMergeRequest" : "repo.newPullRequest"), onClick: () => createLater.current(head!.name, request.url) }] : undefined;
      tell(t("repo.pushed"), "success", { text: target && ahead > 0 ? t("repo.commitsPushed", { n: ahead, target }) : undefined, actions: first, stays: !!first });
      return true;
    } catch (e) {
      if (isCancelled(e) && head?.link) return void ui.toast(t("sync.pushCancelled"), "warn", { text: t("sync.pushUnknown") });
      if (isCancelled(e) && head) return void (await checkPush(head.target, target ?? `${info?.remotes.includes("origin") ? "origin" : info?.remotes[0]}/${head.name}`));
      const rejected = e instanceof CommandError && e.code === "pushRejected";
      const canPull = rejected && !force && !!target;
      tell(rejected ? t("repo.pushRejected") : t("repo.pushFailed"), "error", {
        ...errorToast(e),
        actions: !canPull
          ? undefined
          : pullMode !== "ff"
            ? [{ label: t("repo.doPull"), primary: true, onClick: () => pullLater.current(pullMode) }]
            : // Both sides have commits: a fast-forward pull, the default, would only fail again.
              [
                { label: t("repo.pullMerge"), primary: true, onClick: () => pullLater.current("merge") },
                { label: t("repo.pullRebase"), onClick: () => pullLater.current("rebase") },
              ],
      });
    } finally {
      setBusy(t("repo.reading"));
      pulls.refresh();
      await load();
      setBusy(null);
    }
  };

  const requestOf = (b: BranchInfo | null) => (info && b && !b.link ? requestFor(info, b.name, b.upstream, hosts) : null);
  const request = requestOf(head);

  /** Propose a branch: from here with the user's `gh` or `glab`, or else on the website. */
  /** `page` to propose it somewhere else than the main branch. */
  const createRequest = (b: BranchInfo, page = requestOf(b)) => {
    if (!page) return;
    if (pulls.list && !pulls.error && page.to.repo === forge?.repo) setCreating({ branch: b, page });
    else return createOnWeb(b, page);
  };

  /** Open the website with the pull request ready, pushing first what it would lack. */
  const createOnWeb = async (b: BranchInfo, page: RequestPage) => {
    if (b.upstream && b.ahead === 0) return void openUrl(page.url);
    const v = await ui.confirm({
      title: t("repo.requestPushTitle"),
      message: b.upstream ? t("repo.requestPushAhead", { n: b.ahead, branch: b.name }) : t("repo.requestPushNew", { branch: b.name }),
      confirm: b.isHead ? t("repo.pushAndCreate") : t("repo.createWithout"),
    });
    if (v && (!b.isHead || (await doPush(false)))) openUrl(page.url);
  };
  const createLater = useRef<(branch: string, url: string) => void>(() => {});
  createLater.current = (name, url) => {
    const b = mounted.current && !busyRef.current ? info?.localBranches.find((b) => b.name === name) : undefined;
    b ? createRequest(b) : void openUrl(url);
  };

  // --- Pull requests ---------------------------------------------------------
  const requests = useMemo(() => info && requestsHome(info, hosts), [info, hosts]);
  const forge = requests && (requests.service === "github" || requests.service === "gitlab") && isTrusted(requests, hosts) ? requests : null;
  const pulls = usePulls(forge);
  const pullMarks = useMemo(() => (info && forge && pulls.list ? { home: forge, byBranch: pullsByBranch(pulls.list.pulls, info, forge.host, hosts) } : null), [info, forge, pulls.list, hosts]);
  const pullOf = (name: string, remote: boolean) => pullMarks?.byBranch.get(`${remote ? "remote" : "local"}:${name}`);
  const headPull = head && pullOf(head.name, false);
  /** What is chosen can also be a pull request: "pull:12". */
  const pullOnShow = forge && !comparing && selected?.startsWith("pull:") ? Number(selected.slice(5)) : null;
  const [creating, setCreating] = useState<{ branch: BranchInfo; page: RequestPage } | null>(null);
  const [merging, setMerging] = useState<PullDetail | null>(null);

  const showPull = (p: PullRequest) => {
    pick(`pull:${p.number}`);
    setReveal({ id: p.headSha });
  };

  const pullName = (p: PullRequest) => checkoutName(p, info!, forge!.host, hosts);
  const checkoutPull = (p: PullRequest) =>
    runRemote((task) => api.pullCheckout(path, forge!, p.number, pullName(p), remoteOf(info!, forge!, hosts), task), t("repo.nowOn", { branch: pullName(p) }), t("repo.switching"));

  const createPull = async (b: BranchInfo, page: RequestPage, pull: NewPull) => {
    let made: number | null = null;
    const pr = page.service === "gitlab" ? "MR" : "PR";
    await run(
      async () => {
        if (b.isHead && (!b.upstream || b.ahead > 0)) {
          // Only the current branch can be pushed, and it may not be this one any more.
          if ((await api.repoInfo(path)).head !== b.name) throw new CommandError("badAction");
          await follow(path, t("repo.pushingTo", { remote: b.upstream ?? remoteName }), (task) => api.push(path, false, task));
        }
        made = (await api.pullCreate(page.to, pull)).number;
      },
      undefined,
      { label: t("pulls.creating", { pr }), failure: t("pulls.createFailed") },
    );
    if (made === null) return false;
    ui.toast(t("pulls.created", { ref: pullRef(page.service, made) }), "success");
    pulls.refresh();
    pick(`pull:${made}`);
    return true;
  };

  const mergePull = async (p: PullDetail, method: MergeMethod) => {
    setMerging(null);
    const ref = pullRef(forge!.service, p.number);
    await run(
      async () => {
        await api.pullMerge(forge!, p.number, method, p.headSha);
        // Bring the result. If it fails, the next fetch will.
        await inBackground(path, (task) => api.fetch(path, task)).catch(() => {});
      },
      t("pulls.mergedDone", { ref, target: p.target }),
      { label: t("pulls.merging", { ref }), failure: t("pulls.mergeFailed") },
    );
    pulls.refresh();
  };

  // A toast can outlive the moment it was shown: by then something else may be
  // running, or this repository may not be the one on screen.
  const pullLater = useRef<(mode: PullMode) => void>(() => {});
  pullLater.current = (mode) => {
    if (!mounted.current) ui.toast(t("repo.backToTabPull"));
    else if (busyRef.current) ui.toast(t("repo.waitBusy"));
    else doPull(mode);
  };

  const push = async (force: boolean) => {
    if (force) {
      const ok = await ui.confirm({
        title: t("repo.forcePushAsk"),
        message: t("repo.forcePushText"),
        confirm: t("repo.forcePush"),
        danger: true,
      });
      if (!ok) return;
    }
    await doPush(force);
  };

  return {
    pullMode, setPullMode, doFetch, doPull, push, request, requestOf, createRequest, createOnWeb, requests, forge, pulls, pullMarks, pullOf, headPull, pullOnShow,
    creating, setCreating, merging, setMerging, showPull, checkoutPull, createPull, mergePull,
  };
}

export type Remote = ReturnType<typeof useRemote>;
