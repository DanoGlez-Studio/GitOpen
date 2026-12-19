import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { api, StashEntry, StashFile, StatusEntry } from "../api";
import { actionOf, menuItem } from "../commands/registry";
import type { MenuEntry } from "../components/ui";
import { gap, t, tx } from "../i18n";
import type { Navigation } from "./useNavigation";
import { errorToast, Repo } from "./useRepoData";

/** What is done with files that have changed, and with stashes. */
export function useFiles(repo: Repo, { openFileView }: Navigation) {
  const { path, ui, info, submodules, wipFiles, run } = repo;

  const stash = async () => {
    if (!wipFiles) return ui.toast(t("repo.nothingToStash"));
    const v = await ui.prompt({
      title: t("repo.stashTitle"),
      fields: [
        { name: "message", label: t("repo.optionalMessage") },
        { name: "untracked", label: t("repo.stashUntracked"), checkbox: true, value: "true" },
      ],
      confirm: t("repo.saveStash"),
    });
    if (v) await run(() => api.stashSave(path, v.message || null, v.untracked === "true"), t("repo.stashed"));
  };

  /** Throw away the unstaged changes of these entries, after asking. */
  const discard = async (entries: StatusEntry[]) => {
    if (entries.length === 0) return false;
    const subs = entries.filter((e) => e.submodule);
    const loose = submodules.filter((s) => s.looseCommits > 0 && subs.some((e) => e.path === s.path));
    const [only] = entries;
    const back = await api.canRestore(path, entries.map((e) => e.path)).catch(() => false);
    const ok = await ui.confirm({
      title: t("repo.discardAsk", { n: entries.length }),
      message: (
        <>
          {entries.length > 1 ? (
            t("repo.discardMany")
          ) : only.submodule ? (
            tx("repo.discardSubmodule", { path: <code>{only.path}</code>, sha: <code>{only.submodule.from?.slice(0, 7)}</code> })
          ) : (
            tx("repo.discardOne", { path: <code>{only.path}</code> })
          )}
          {entries.length > 1 && subs.length > 0 && <>{gap()}{t("repo.discardSubmodules")}</>}
          {loose.map((s) => (
            <span key={s.path}> <strong>{t("repo.looseCommits", { n: s.looseCommits, path: s.path })}</strong></span>
          ))}
          {gap()}
          {back ? t("repo.canUndo") : <strong>{t("repo.cannotUndo")}</strong>}
        </>
      ),
      confirm: t("repo.discard"),
      danger: true,
    });
    return ok && run(() => api.discard(path, entries.map((e) => e.path)), t("repo.discarded"));
  };

  /** Bring one file back from a stash, after asking if that writes over something. */
  const restoreFile = async (f: StashFile) => {
    const changed = await api.fileChanged(path, f.path).catch(() => true);
    if (changed) {
      const back = await api.canRestore(path, [f.path]).catch(() => false);
      const ok = await ui.confirm({
        title: t("inspect.overwriteAsk"),
        message: <>{tx("inspect.overwriteText", { path: <code>{f.path}</code> })}{gap()}{back ? t("repo.canUndo") : <strong>{t("repo.cannotUndo")}</strong>}</>,
        confirm: t("inspect.overwrite"),
        danger: true,
      });
      if (!ok) return;
    }
    run(() => api.restoreFile(path, f.commit, f.path), t(f.status === "deleted" ? "inspect.restoredDeleted" : "inspect.restored", { name: f.path.split("/").pop()! }));
  };

  const stashAction = async (s: StashEntry, action: "apply" | "pop" | "drop") => {
    if (action === "drop" && !(await ui.confirm({ title: t("repo.dropAsk"), message: s.message, confirm: t("repo.drop"), danger: true }))) return;
    const done = { apply: "repo.stashApplied", pop: "repo.stashPopped", drop: "repo.stashDropped" } as const;
    run(() => api.stashAction(path, action, s.id), t(done[action]));
  };

  const stashMenu = (e: React.MouseEvent, s: StashEntry) =>
    ui.menu(e, [
      { label: t("repo.apply"), icon: "archive-restore", onClick: () => stashAction(s, "apply") },
      { label: t("repo.pop"), onClick: () => stashAction(s, "pop") },
      "-",
      { label: t("repo.dropMenu"), icon: "trash-2", danger: true, onClick: () => stashAction(s, "drop") },
    ]);

  const fileMenu = (e: React.MouseEvent, file: string, submodule: boolean, extra: MenuEntry[] = []) =>
    ui.menu(e, [
      ...extra,
      { label: t("repo.fileHistory"), onClick: () => openFileView(file, "history") },
      { label: "Blame", hint: t("repo.blameHint"), disabled: submodule, onClick: () => openFileView(file, "blame") },
      { label: t("repo.showInFolder"), icon: "folder-open", onClick: () => revealFile(file) },
      { label: t("repo.copyPath"), icon: "copy", onClick: () => navigator.clipboard.writeText(file) },
    ]);

  const revealFile = (file: string) => {
    if (!info) return;
    revealItemInDir(`${info.path}/${file}`).catch((e) => ui.toast(t("repo.folderFailed"), "error", errorToast(e)));
  };

  const wipMenu = (e: React.MouseEvent) =>
    ui.menu(e, [
      menuItem(actionOf("stageAll")),
      menuItem(actionOf("stash")),
      "-",
      menuItem(actionOf("discardAll")),
    ]);

  return { stash, discard, restoreFile, stashAction, stashMenu, fileMenu, revealFile, wipMenu };
}

export type Files = ReturnType<typeof useFiles>;
