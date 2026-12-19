import { api, SubmoduleInfo } from "../api";
import { repoNameFromUrl } from "../components/CloneDialog";
import { WIP } from "../components/CommitGraph";
import { gap, t, tx } from "../i18n";
import type { Files } from "./useFiles";
import type { Repo } from "./useRepoData";
import type { View } from "./useView";

export function useSubmodules(repo: Repo, view: View, { revealFile }: Files, onOpenRepo: (path: string) => void) {
  const { path, ui, info, status, submodules, run, runRemote } = repo;
  const { setComparing, setSelected, setDiff } = view;

  const downloadSubmodules = (files: string[]) =>
    runRemote((task) => api.submoduleUpdate(path, files, task), files.length === 1 ? t("repo.submoduleDownloaded", { name: files[0] }) : t("repo.submodulesDownloaded"), t("repo.downloadingSubmodules"));

  const openSubmodule = (s: SubmoduleInfo) => {
    if (s.state === "missing") downloadSubmodules([s.path]);
    else if (info) onOpenRepo(`${info.path}/${s.path}`);
  };

  /** Ask before leaving commits that nothing else in the submodule points to. */
  const canLeave = async (s: SubmoduleInfo) =>
    s.looseCommits === 0 ||
    ui.confirm({
      title: t("repo.looseTitle"),
      message: tx("repo.looseText", { n: s.looseCommits, path: <code>{s.path}</code> }),
      confirm: t("repo.moveAnyway"),
      danger: true,
    });

  const addSubmodule = async () => {
    const v = await ui.prompt({
      title: t("repo.addSubmodule"),
      message: t("repo.addSubmoduleText"),
      fields: [
        { name: "url", label: t("repo.repoUrl"), placeholder: t("repo.urlExample"), mono: true },
        { name: "dest", label: t("repo.submoduleFolder"), placeholder: "vendor/repo", mono: true },
        { name: "branch", label: t("repo.submoduleBranch") },
      ],
      confirm: t("repo.add"),
    });
    if (!v?.url.trim()) return;
    const dest = v.dest.trim() || repoNameFromUrl(v.url);
    await runRemote((task) => api.submoduleAdd(path, v.url.trim(), dest, v.branch.trim() || null, task), t("repo.submoduleAdded", { name: dest }), t("repo.downloadingSubmodule"));
  };

  const removeSubmodule = async (s: SubmoduleInfo) => {
    const ok = await ui.confirm({
      title: t("repo.removeSubmoduleAsk", { name: s.path }),
      message: (
        <>
          {tx("repo.removeSubmoduleText", { file: <code>.gitmodules</code> })}
          {s.dirty && <strong>{gap()}{t("repo.removeSubmoduleDirty")}</strong>}
          {s.looseCommits > 0 && <strong>{gap()}{t("repo.removeSubmoduleLoose", { n: s.looseCommits })}</strong>}
        </>
      ),
      confirm: t("repo.remove"),
      danger: true,
    });
    // Forced only for what the message mentioned: git refuses if something else changed meanwhile.
    if (ok) run(() => api.submoduleRemove(path, s.path, s.dirty || s.state === "moved"), t("repo.submoduleRemoved", { name: s.path }));
  };

  const submoduleMenu = (e: React.MouseEvent, s: SubmoduleInfo) => {
    const missing = submodules.filter((x) => x.state === "missing" && x.url);
    const changed = status?.unstaged.some((x) => x.path === s.path) ?? false;
    ui.menu(e, [
      s.state === "missing"
        ? { label: t("repo.download"), icon: "download", disabled: !s.url, onClick: () => downloadSubmodules([s.path]) }
        : { label: t("repo.openInTab"), icon: "external-link", onClick: () => openSubmodule(s) },
      ...(missing.length > 1 ? [{ label: t("repo.downloadMissing", { count: missing.length }), onClick: () => downloadSubmodules(missing.map((x) => x.path)) }] : []),
      {
        label: t("repo.viewChanges"),
        disabled: !changed,
        onClick: () => {
          setComparing(null);
          setSelected(WIP);
          setDiff({ source: "unstaged", file: s.path });
        },
      },
      "-",
      {
        label: t("repo.backToRecorded"),
        hint: s.recorded?.slice(0, 7),
        disabled: s.state !== "moved" || !s.url,
        onClick: async () => {
          if (await canLeave(s)) runRemote((task) => api.submoduleUpdate(path, [s.path], task), t("repo.submoduleBack", { name: s.path, sha: s.recorded?.slice(0, 7) ?? "" }), t("repo.updatingSubmodule"));
        },
      },
      {
        label: t("repo.updateToLatest"),
        disabled: !s.url || s.state === "conflicted",
        onClick: async () => {
          if (await canLeave(s)) runRemote((task) => api.submoduleLatest(path, s.path, task), t("repo.submoduleLatest", { name: s.path }), t("repo.updatingSubmodule"));
        },
      },
      "-",
      { label: t("repo.showInFolder"), icon: "folder-open", onClick: () => revealFile(s.path) },
      { label: t("repo.copyPath"), icon: "copy", onClick: () => navigator.clipboard.writeText(s.path) },
      ...(s.url ? [{ label: t("repo.copyUrl"), onClick: () => navigator.clipboard.writeText(s.url!) }] : []),
      "-",
      { label: t("repo.addAnotherSubmodule"), icon: "plus", onClick: addSubmodule },
      { label: t("repo.removeMenu"), icon: "trash-2", danger: true, disabled: s.state === "conflicted", onClick: () => removeSubmodule(s) },
    ]);
  };

  return { openSubmodule, addSubmodule, submoduleMenu };
}
