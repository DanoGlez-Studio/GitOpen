import { ReactNode, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { api, BranchInfo, RepoInfo, LostCommits, SubmoduleFollow, Worktree, WorktreeLoss, WorktreeSource } from "../api";
import { STATE_TEXT } from "../conflict";
import { CommandError } from "../errors";
import { t, tx } from "../i18n";
import { pickDirectory } from "../pick";
import { firstFew, freeBranches, isFolderName, joinPath, localName, proposeFolder, splitPath, usedElsewhere } from "../worktrees";
import { Icon } from "./icons";
import { Button, FieldRow, MenuEntry, MenuPoint, Modal, Segmented, splitError, useUI } from "./ui";

export const folderOf = (w: Worktree) => splitPath(w.path)[1];

/** Where a new worktree is asked from. */
export type WorktreeOrigin = { branch: BranchInfo; remote: boolean } | { sha: string };

interface Actions {
  path: string;
  info: RepoInfo | null;
  trees: Worktree[];
  run: (fn: () => Promise<unknown>, success?: string, options?: { label?: string }) => Promise<boolean>;
  onBusy: (label: string | null) => void;
  onOpen: (path: string) => void;
  /** Worktrees that are gone; `next` is the one to show if it was the one on screen. */
  onGone: (gone: Worktree[], next: string | null) => void;
  onMoved: (w: Worktree, to: string) => void;
  /** `where`: the worktree it is about, if it isn't this one. */
  onFollow: (f: SubmoduleFollow, where?: string) => void;
}

/** Everything that can be done with worktrees, and the dialog to create one. */
export function useWorktreeActions({ path, info, trees, run, onBusy, onOpen, onGone, onMoved, onFollow }: Actions) {
  const ui = useUI();
  const [creating, setCreating] = useState<WorktreeOrigin | "here" | null>(null);

  const canOpen = (w: Worktree) => !w.current && !w.bare && !w.missing;
  const open = (w: Worktree) => canOpen(w) && onOpen(w.path);

  const lock = async (w: Worktree) => {
    const v = await ui.prompt({ title: t("worktrees.lockTitle", { name: folderOf(w) }), message: t("worktrees.lockText"), fields: [{ name: "reason", label: t("worktrees.reason") }], confirm: t("worktrees.lock") });
    if (v) run(() => api.worktreeLock(path, w.path, v.reason), t("worktrees.lockDone"));
  };

  const move = async (w: Worktree) => {
    const v = await ui.prompt({ title: t("worktrees.moveTitle", { name: folderOf(w) }), fields: [{ name: "to", label: t("worktrees.moveTo"), value: w.path, mono: true }], confirm: t("worktrees.move") });
    const to = v?.to.trim();
    if (to && to !== w.path) run(async () => onMoved(w, await api.worktreeMove(path, w.path, to)), t("worktrees.moved"));
  };

  /** What would be lost, or null after saying why it can't be known: then nothing is removed. */
  const readLoss = async (folders: string[]): Promise<WorktreeLoss | null> => {
    onBusy(t("worktrees.checking"));
    try {
      return await api.worktreeLoss(path, folders);
    } catch (e) {
      const { note, detail } = splitError(String(e));
      ui.toast(t("worktrees.notRemoved"), "error", { text: note ?? undefined, detail: detail ?? undefined });
      return null;
    } finally {
      onBusy(null);
    }
  };

  const prune = async (gone: Worktree[]) => {
    const folders = gone.map((w) => w.path);
    const loss = await readLoss(folders);
    if (!loss) return;
    const lost = lostThings(loss);
    const ok = await ui.confirm({
      title: t("worktrees.pruneAsk", { n: gone.length }),
      message: (
        <>
          {t("worktrees.pruneText")}
          <ul className="loss">{gone.map((w) => <li key={w.id}><code>{w.path}</code></li>)}</ul>
          <LossList items={lost} />
        </>
      ),
      confirm: t("worktrees.pruneConfirm"),
      danger: lost.length > 0,
    });
    if (ok && (await run(() => api.worktreePrune(path, folders, loss.fingerprint), t("worktrees.pruned")))) onGone(gone, null);
  };

  const remove = async (w: Worktree) => {
    const loss = await readLoss([w.path]);
    if (!loss) return;
    const lost = lostThings(loss);
    const ok = await ui.confirm({
      title: t("worktrees.removeAsk", { name: folderOf(w) }),
      message: (
        <>
          {w.missing ? t("worktrees.removeMissing") : tx("worktrees.removeText", { path: <code>{w.path}</code> })}
          {w.branch && <> {tx("worktrees.removeBranch", { branch: <code>{w.branch}</code> })}</>}
          {w.current && <> {t("worktrees.removeCurrent")}</>}
          <LossList items={lost} />
        </>
      ),
      confirm: lost.length > 0 ? t("worktrees.removeAnyway") : t("worktrees.remove"),
      danger: lost.length > 0,
    });
    if (!ok) return;
    const next = [...trees].sort((a, b) => Number(b.main) - Number(a.main)).find(canOpen)?.path ?? null;
    const done = await run(
      async () => {
        const left = await api.worktreeRemove(path, w.path, loss.fingerprint);
        if (!left) return ui.toast(t("worktrees.removed"), "success");
        const { note, detail } = splitError(String(CommandError.from(left)));
        ui.toast(t("worktrees.removed"), "warn", { text: note ?? undefined, detail: detail ?? undefined });
      },
      undefined,
      { label: t("worktrees.removing") },
    );
    if (done) onGone([w], next);
  };

  const menu = (e: MenuPoint, w: Worktree) => {
    const gone = trees.filter((x) => x.missing && x.locked === null && !x.main);
    const fixed = w.main || w.locked !== null;
    const hint = !w.main && w.locked !== null ? t("worktrees.unlockFirst") : undefined;
    const items: MenuEntry[] = [
      { label: t("repo.openInTab"), icon: "external-link", hint: t("repo.doubleClick"), disabled: !canOpen(w), onClick: () => open(w) },
      { label: t("repo.showInFolder"), icon: "folder-open", disabled: w.missing, onClick: () => void revealItemInDir(w.path).catch((e) => ui.toast(t("repo.folderFailed"), "error", { detail: String(e) })) },
      { label: t("repo.copyPath"), icon: "copy", onClick: () => navigator.clipboard.writeText(w.path) },
      "-",
      w.locked === null
        ? { label: t("worktrees.lockMenu"), icon: "lock", disabled: w.main, onClick: () => lock(w) }
        : { label: t("worktrees.unlock"), icon: "lock", onClick: () => run(() => api.worktreeUnlock(path, w.path), t("worktrees.unlockDone")) },
      { label: t("worktrees.moveMenu"), hint, disabled: fixed || w.current || w.missing, onClick: () => move(w) },
      "-",
      { label: t("worktrees.addMenu"), icon: "plus", onClick: () => setCreating("here") },
      ...(gone.length > 0 ? [{ label: t("worktrees.prune", { count: gone.length }), onClick: () => prune(gone) }] : []),
      { label: t("repo.removeMenu"), icon: "trash-2", danger: true, hint, disabled: fixed, onClick: () => remove(w) },
    ];
    ui.menu(e, items);
  };

  const dialog = creating && info && (
    <WorktreeDialog
      info={info}
      trees={trees}
      origin={creating === "here" ? null : creating}
      onClose={() => setCreating(null)}
      onCreated={(made) => {
        setCreating(null);
        ui.toast(t("worktrees.created"), "success");
        onFollow(made, made.path);
        onOpen(made.path);
      }}
    />
  );

  return { trees, used: usedElsewhere(trees), open, menu, create: (origin?: WorktreeOrigin) => setCreating(origin ?? "here"), dialog };
}

export type WorktreeActions = ReturnType<typeof useWorktreeActions>;

// --- What is lost --------------------------------------------------------------

/** A line with the first few names, and all of them on hover. */
interface Lost {
  text: string;
  all?: string[];
}

function LossList({ items }: { items: Lost[] }) {
  if (items.length === 0) return null;
  return (
    <div className="loss-box">
      <strong>{t("worktrees.removeLoses")}</strong>
      <ul className="loss">{items.map(({ text, all }) => <li key={text} title={all?.slice(0, 200).join("\n")}>{text}</li>)}</ul>
    </div>
  );
}

function some(names: string[], total = names.length): string {
  const few = firstFew(names, undefined, total);
  return few.rest > 0 ? t("worktrees.more", { names: few.names, count: few.rest }) : few.names;
}

const lostList = (key: "worktrees.lostFiles" | "worktrees.lostIgnored" | "worktrees.lostRepositories" | "worktrees.unsearched", all: string[]): Lost[] => (all.length > 0 ? [{ text: t(key, { n: all.length, names: some(all) }), all }] : []);

function lostCommits(key: "worktrees.lostCommits" | "worktrees.lostPast", { total, list }: LostCommits): Lost[] {
  const all = list.map((c) => `${c.shortId} ${c.summary}`);
  return total > 0 ? [{ text: t(key, { n: total, names: some(all, total) }), all }] : [];
}

function lostThings({ files, ignored, repositories, unsearched, commits, past, submodules, state, autostash }: WorktreeLoss): Lost[] {
  return [
    ...lostList("worktrees.lostFiles", files),
    ...lostCommits("worktrees.lostCommits", commits),
    ...(STATE_TEXT[state] ? [{ text: t(STATE_TEXT[state]) }] : []),
    ...(autostash ? [{ text: t("worktrees.lostAutostash") }] : []),
    ...submodules.flatMap((s) => [
      ...(s.commits > 0 ? [{ text: t("worktrees.lostSubmoduleCommits", { n: s.commits, path: s.path }) }] : []),
      ...(s.autostash ? [{ text: t("worktrees.lostSubmoduleAutostash", { path: s.path }) }] : []),
    ]),
    ...lostCommits("worktrees.lostPast", past),
    ...lostList("worktrees.lostIgnored", ignored),
    ...lostList("worktrees.lostRepositories", repositories),
    ...lostList("worktrees.unsearched", unsearched),
  ];
}

// --- New worktree --------------------------------------------------------------

type Start = "existing" | "new" | "commit";

interface DialogProps {
  info: RepoInfo;
  trees: Worktree[];
  /** The branch or commit it was asked from. */
  origin: WorktreeOrigin | null;
  onClose: () => void;
  onCreated: (made: SubmoduleFollow & { path: string }) => void;
}

function WorktreeDialog({ info, trees, origin, onClose, onCreated }: DialogProps) {
  const { local, remote } = freeBranches(info, trees);
  // As values of the list: "local:main", "remote:origin/main".
  const options = [...local.map((b) => `local:${b.name}`), ...remote.map((b) => `remote:${b.name}`)];
  const from = origin && "branch" in origin ? origin : null;
  const asked = from && `${from.remote ? "remote" : "local"}:${from.branch.name}`;

  const [start, setStart] = useState<Start>(options.length === 0 || (origin && !(asked && options.includes(asked))) ? "new" : "existing");
  const [chosen, setChosen] = useState(asked && options.includes(asked) ? asked : options[0] ?? "");
  const [newName, setNewName] = useState("");
  const [folder, setFolder] = useState<string | null>(null);
  const main = trees.find((w) => w.main);
  const [parent, setParent] = useState(() => splitPath(main?.path ?? info.path)[0]);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sha = origin && "sha" in origin ? origin.sha : from?.branch.target ?? info.headTarget;
  const startRef = from?.branch.name ?? (origin ? sha?.slice(0, 7) : info.head ?? sha?.slice(0, 7)) ?? "HEAD";
  const [kind, branch] = [chosen.slice(0, chosen.indexOf(":")), chosen.slice(chosen.indexOf(":") + 1)];
  const badName = /\s/.test(newName.trim()) ? t("repo.branchNoSpaces") : null;
  const named = start === "new" ? newName.trim() : start === "commit" ? sha?.slice(0, 7) ?? "" : kind === "remote" ? localName(branch) : branch;
  const proposed = proposeFolder(info.worktreeOf ?? info.name, named, parent, trees.map((w) => w.path));
  const name = folder ?? proposed;
  const ready = !!named && !badName && !!name.trim() && isFolderName(name.trim());
  const dest = joinPath(parent, name.trim());

  const starts: [Start, string][] = [
    ...(options.length > 0 ? [["existing", t("worktrees.existing")] as [Start, string]] : []),
    ["new", t("worktrees.newBranch")],
    ...(sha ? [["commit", t("worktrees.onCommit")] as [Start, string]] : []),
  ];

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready || working) return;
    const source: WorktreeSource =
      start === "commit" ? { kind: "commit", sha: sha! } : start === "new" ? { kind: "newBranch", name: named, start: origin ? from?.branch.name ?? sha : null } : { kind: "branch", name: branch, remote: kind === "remote" };
    setWorking(true);
    setError(null);
    try {
      onCreated(await api.worktreeAdd(info.path, dest, source));
    } catch (err) {
      setWorking(false);
      setError(String(err));
    }
  };

  const choose = async () => {
    const dir = await pickDirectory(t("worktrees.chooseParent"));
    if (dir) setParent(dir);
  };

  const { note, detail } = error ? splitError(error) : { note: null, detail: null };
  const group = (label: string, remote: boolean, list: BranchInfo[]): ReactNode =>
    list.length > 0 && <optgroup label={label}>{list.map((b) => <option key={b.name} value={`${remote ? "remote" : "local"}:${b.name}`}>{b.name}</option>)}</optgroup>;

  return (
    <Modal title={t("worktrees.dialogTitle")} subtitle={t("worktrees.dialogText")} onClose={() => !working && onClose()} width={520}>
      <form onSubmit={create}>
        <div className="modal-body">
          <Segmented label={t("worktrees.start")} value={start} options={starts} onChange={setStart} />
          {start === "existing" ? (
            <FieldRow label={t("worktrees.branch")} hint={trees.length > 1 && t("worktrees.inUse")}>
              <span className="select wide">
                <select data-autofocus="" value={chosen} disabled={working} onChange={(e) => setChosen(e.target.value)}>
                  {group(t("worktrees.local"), false, local)}
                  {group(t("worktrees.remote"), true, remote)}
                </select>
                <Icon name="chevron-down" size={12} />
              </span>
            </FieldRow>
          ) : start === "new" ? (
            <FieldRow label={t("worktrees.branchName")} error={badName} hint={tx("worktrees.startsAt", { ref: <span className="mono">{startRef}</span> })}>
              <input className="mono" data-autofocus="" value={newName} disabled={working} onChange={(e) => setNewName(e.target.value)} placeholder={t("repo.branchExample")} spellCheck={false} aria-invalid={!!badName} />
            </FieldRow>
          ) : (
            <span className="hint">{tx("worktrees.commitText", { ref: <span className="mono">{sha?.slice(0, 7)}</span> })}</span>
          )}
          <FieldRow label={t("worktrees.folder")} error={isFolderName(name.trim()) ? null : t("worktrees.folderBad")}>
            <input className="mono" value={named || folder !== null ? name : ""} disabled={working} onChange={(e) => setFolder(e.target.value || null)} spellCheck={false} />
          </FieldRow>
          {/* Not a <label>: it would pass on to the field the clicks on the button. */}
          <div className="field">
            <span className="field-label">{t("worktrees.parent")}</span>
            <div className="input-row">
              <input className="mono" readOnly value={parent} aria-label={t("worktrees.parent")} onClick={choose} disabled={working} />
              <Button onClick={choose} disabled={working}>{t("app.choose")}</Button>
            </div>
            {ready && <span className="hint">{tx("worktrees.createdAt", { folder: <span className="mono">{dest}</span> })}</span>}
          </div>
          {note && <div className="notice bad" role="alert"><Icon name="triangle-alert" size={14} /><span>{note}</span></div>}
          {detail && <pre className="error-block" role={note ? undefined : "alert"}>{detail}</pre>}
        </div>
        <div className="modal-actions">
          <Button onClick={onClose} disabled={working}>{t("app.cancel")}</Button>
          <Button type="submit" variant="primary" disabled={!ready} loading={working}>{t(working ? "worktrees.creating" : "worktrees.create")}</Button>
        </div>
      </form>
    </Modal>
  );
}
