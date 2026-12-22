import { RefObject, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { api, canStage, LargeFiles, StatusEntry, SubmoduleInfo, WorkingStatus } from "../api";
import { hover, resolve, States } from "../commands/registry";
import { stageable, whyNoCommit } from "../commit";
import { conflictChoices } from "../conflict";
import { number, t } from "../i18n";
import { patternFor, trackingFor } from "../lfs";
import { DiffTarget } from "./DiffView";
import { FileRow, FileRows, FileViewSwitch } from "./FileRows";
import { LargeChoice, LargeFilesDialog, noteHooks } from "./Lfs";
import { Button, Checkbox, IconButton, MenuEntry, moveFocus, Pill, useUI } from "./ui";

/** What the actions of the repository ask of the panel. */
export interface PanelHandle {
  /** Commit with what is written, or ask for a message if there is none. */
  commit: () => Promise<void>;
  /** Stage the file that has the focus or is open, or unstage it. Without one, go to the first. */
  toggleFile: () => Promise<unknown>;
  focusFiles: () => void;
}

interface Props {
  handle: RefObject<PanelHandle | null>;
  /** What the repository can do now. */
  actions: States;
  amend: boolean;
  onAmend: (on: boolean) => void;
  repo: string;
  status: WorkingStatus;
  submodules: SubmoduleInfo[];
  openDiff: DiffTarget | null;
  onOpenFile: (target: DiffTarget) => void;
  /** Runs a Git action with a toast on failure, then refreshes. */
  run: (fn: () => Promise<unknown>, success?: string) => Promise<boolean>;
  onFileView: (file: string, tab: "history" | "blame") => void;
  /** Asks first, then throws away the unstaged changes of these entries. */
  onDiscard: (entries: StatusEntry[]) => void;
  /** The changed files that go to Git LFS. */
  lfs: string[];
  onTrack: (entry: StatusEntry, staged: boolean) => void;
}

/** What to say next to a submodule, where a file would show nothing. */
function submoduleNote(e: StatusEntry): string | null {
  const s = e.submodule;
  if (!s) return null;
  if (s.foreign) return t("panels.foreignRepo");
  if (s.from === s.to) return t("panels.submoduleInside");
  return t("panels.submodule");
}

export function WorkingPanel({ handle, actions, amend, onAmend: setAmend, repo, status, submodules, openDiff, onOpenFile, run, onFileView, onDiscard, lfs, onTrack }: Props) {
  const ui = useUI();
  const [summary, setSummary] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const summaryBox = useRef<HTMLInputElement>(null);
  const lists = useRef<HTMLDivElement>(null);
  const [large, setLarge] = useState<{ files: LargeFiles; done: (choice: LargeChoice) => void } | null>(null);
  const prefilled = useRef<string | null>(null);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    // What is being written goes with the panel, and this with it.
    return () => setAmend(false);
  }, [setAmend]);

  // Offer git's prepared message (merge, revert, cherry-pick) once, and take
  // it away again when the operation ends, unless it was edited.
  useEffect(() => {
    const m = status.preparedMessage;
    if (m && prefilled.current !== m && !summary && !body) {
      prefilled.current = m;
      const [s, ...rest] = m.split("\n");
      setSummary(s);
      setBody(rest.join("\n").trim());
    } else if (!m && prefilled.current) {
      const [s, ...rest] = prefilled.current.split("\n");
      if (summary === s && body === rest.join("\n").trim()) {
        setSummary("");
        setBody("");
      }
      prefilled.current = null;
    }
  }, [status.preparedMessage, summary, body]);

  const toggleAmend = async (on: boolean) => {
    setAmend(on);
    if (on && !summary && !body) {
      try {
        const m = await api.headMessage(repo);
        const [s, ...rest] = m.split("\n");
        setSummary(s);
        setBody(rest.join("\n").trim());
      } catch {
        /* no commits yet */
      }
    }
  };

  const ignore = (file: string, what: "file" | "folder" | "kind") => run(() => api.ignore(repo, file, what), t("panels.ignored"));
  /** Git only ignores what it doesn't follow yet: a new file, or another repository inside this one, which is a folder. */
  const ignoreMenu = (entry: StatusEntry, staged: boolean): MenuEntry[] => {
    if (staged || entry.status !== "untracked") return [];
    if (entry.submodule) return ["-", { label: t("panels.ignoreFolder"), onClick: () => ignore(entry.path, "folder") }];
    const kind = patternFor(entry.path);
    return [
      "-",
      { label: t("panels.ignoreFile"), onClick: () => ignore(entry.path, "file") },
      ...(kind ? [{ label: t("panels.ignoreKind", { kind }), onClick: () => ignore(entry.path, "kind") }] : []),
    ];
  };

  const fileMenu = (e: React.MouseEvent, entry: StatusEntry, staged: boolean) =>
    ui.menu(e, [
      staged
        ? { label: t("panels.unstage"), icon: "minus" as const, onClick: () => run(() => api.unstage(repo, [entry.path])) }
        : { label: t("panels.stage"), icon: "plus" as const, disabled: !canStage(entry.submodule), onClick: () => run(() => api.stage(repo, [entry.path])) },
      { label: t("panels.viewChanges"), onClick: () => onOpenFile({ source: staged ? "staged" : "unstaged", file: entry.path }) },
      "-",
      { label: t("panels.fileHistory"), disabled: entry.status === "untracked" || entry.status === "added", onClick: () => onFileView(entry.path, "history") },
      { label: t("panels.blame"), disabled: !!entry.submodule || entry.status === "untracked" || entry.status === "added", onClick: () => onFileView(entry.path, "blame") },
      ...(entry.submodule || entry.status === "deleted" || lfs.includes(entry.path) ? [] : [{ label: t("lfs.trackMenu"), icon: "cloud" as const, onClick: () => onTrack(entry, staged) }]),
      { label: t("panels.copyPath"), icon: "copy", onClick: () => navigator.clipboard.writeText(entry.path) },
      ...ignoreMenu(entry, staged),
      ...(staged || entry.submodule?.foreign ? [] : ["-" as const, { label: t("panels.discardMenu"), icon: "undo-2" as const, danger: true, onClick: () => onDiscard([entry]) }]),
    ]);

  const stage = (entries: StatusEntry[]) => run(() => api.stage(repo, entries.filter((e) => canStage(e.submodule)).map((e) => e.path)));
  const unstage = (entries: StatusEntry[]) => run(() => api.unstage(repo, entries.map((e) => e.path)));
  const discard = (entries: StatusEntry[]) => onDiscard(entries.filter((e) => !e.submodule?.foreign));

  /** For one file, or for all the ones in a folder. */
  const unstagedActions = (entries: StatusEntry[], discardLabel: string, stageLabel: string) => (
    <>
      {entries.some((e) => !e.submodule?.foreign) && <IconButton icon="undo-2" tone="danger" size={24} iconSize={14} label={discardLabel} onClick={() => discard(entries)} />}
      {entries.some((e) => canStage(e.submodule)) && <IconButton icon="plus" tone="ok" size={24} iconSize={14} label={stageLabel} onClick={() => stage(entries)} />}
    </>
  );

  const total = status.staged.length + status.unstaged.length + status.conflicted.length;
  const canBeStaged = stageable(status).length;
  const discardable = status.unstaged.filter((e) => !e.submodule?.foreign);
  const canCommit = !busy && summary.trim() !== "" && whyNoCommit(status, amend) === null;
  const willStageAll = status.staged.length === 0 && canBeStaged > 0 && !amend;

  const note = (e: StatusEntry) => submoduleNote(e) ?? (lfs.includes(e.path) ? t("lfs.mark") : null);

  const commit = async () => {
    if (!summary.trim()) return summaryBox.current?.focus();
    if (!canCommit) return;
    setBusy(true);
    // If it can't be known, the commit itself will say what is wrong.
    const files = await api.largeFiles(repo, willStageAll ? status.unstaged.filter((e) => !e.submodule).map((e) => e.path) : []).catch(() => null);
    let choice: LargeChoice = "plain";
    if (files?.files.length) {
      choice = await new Promise<LargeChoice>((done) => setLarge({ files, done }));
      setLarge(null);
    }
    if (!choice) return setBusy(false);
    const message = body.trim() ? `${summary.trim()}\n\n${body.trim()}` : summary.trim();
    const ok = await run(async () => {
      if (files && choice === "lfs") noteHooks(ui, await api.lfsTrack(repo, trackingFor(files.files)));
      if (willStageAll) await api.stageAll(repo);
      await api.commit(repo, message, amend);
    }, amend ? t("panels.commitAmended") : t("panels.commitCreated"));
    setBusy(false);
    if (ok) {
      setSummary("");
      setBody("");
      setAmend(false);
      prefilled.current = null;
    }
  };

  // --- With the keyboard
  const rows = (list?: string) => [...(lists.current?.querySelectorAll<HTMLElement>(list ? `[data-list="${list}"] .file-row` : ".file-row") ?? [])];
  /** Where the focus was among the files, for when its row goes to the other list. */
  const at = useRef<{ list: string; index: number; row: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    const was = at.current;
    if (!was || was.row.isConnected || document.activeElement !== document.body) return;
    const rest = rows(was.list);
    (rest[Math.min(was.index, rest.length - 1)] ?? rows()[0])?.focus();
  }, [status]);

  const focusFiles = () => (rows().find((r) => r.classList.contains("active")) ?? rows()[0])?.focus();

  const toggleFile = async () => {
    const row = document.activeElement?.closest<HTMLElement>(".file-row");
    const focused = row && lists.current?.contains(row) ? { list: row.closest<HTMLElement>("[data-list]")!.dataset.list, path: row.dataset.path! } : null;
    const open = openDiff && (openDiff.source === "staged" || openDiff.source === "unstaged") ? { list: openDiff.source as string, path: openDiff.file } : null;
    const it = focused ?? open;
    if (!it) return focusFiles();
    // A folder of the tree stands for what it has inside.
    const isIt = (e: StatusEntry) => e.path === it.path || (it.path.endsWith("/") && e.path.startsWith(it.path));
    if (it.list === "staged") return unstage(status.staged.filter(isIt));
    // Staging a conflict says it is solved: that is asked for by its name.
    const ready = status.unstaged.filter((e) => isIt(e) && canStage(e.submodule));
    return ready.length > 0 ? stage(ready) : ui.toast(t(it.list === "conflicted" ? "panels.resolveFirst" : "commands.nothingToStage"));
  };

  useImperativeHandle(handle, () => ({ commit, toggleFile, focusFiles }));

  const act = (id: "commit" | "stageAll" | "unstageAll" | "discardAll") => resolve(id, actions);
  const commitAction = act("commit");

  const isSubmoduleConflict = (path: string) => submodules.some((s) => s.path === path && s.state === "conflicted");
  const isOpen = (source: "staged" | "unstaged", path: string) => openDiff?.source === source && openDiff.file === path;

  return (
    <aside className="panel">
      <div className="panel-head">
        <div className="panel-titles panel-title">{t("panels.uncommittedChanges")}</div>
        <Pill>{t("panels.files", { n: total })}</Pill>
        <FileViewSwitch />
      </div>

      <div
        className="wlists"
        ref={lists}
        onFocus={(e) => {
          const row = e.target.closest<HTMLElement>(".file-row");
          const list = row?.closest<HTMLElement>("[data-list]")?.dataset.list;
          at.current = row && list ? { list, index: rows(list).indexOf(row), row } : null;
        }}
        onKeyDown={(e) => moveFocus(e, ".file-row")}
      >
        {status.conflicted.length > 0 && (
          <section data-list="conflicted">
            <div className="wsection-head conflict">{t("panels.conflicted", { n: status.conflicted.length })}</div>
            <ul className="files conflicts" role="listbox" aria-label={t("panels.conflicted", { n: status.conflicted.length })}>
              {status.conflicted.map((e) => {
                const submodule = isSubmoduleConflict(e.path);
                const choices = conflictChoices(status.state, e.gone).map((c) => ({ ...c, use: () => run(() => api.resolve(repo, e.path, c.side), t("panels.conflictResolved")) }));
                return (
                  <FileRow
                    key={e.path}
                    e={e}
                    note={submodule ? t("panels.submodule") : note(e)}
                    active={isOpen("unstaged", e.path)}
                    arriving={shown}
                    onOpen={() => onOpenFile({ source: "unstaged", file: e.path })}
                    onMenu={(ev) =>
                      ui.menu(ev, [
                        ...choices.map((c) => ({ label: c.label, disabled: submodule, onClick: c.use })),
                        { label: t("panels.markResolved"), icon: "check", hint: t("panels.markResolvedHint"), onClick: () => run(() => api.stage(repo, [e.path])) },
                      ])
                    }
                    actions={
                      // The other files are settled where they are opened; a submodule, where its commit is.
                      submodule && (
                        <IconButton icon="check" tone="ok" size={24} iconSize={14} label={t("panels.resolveSubmodule")} onClick={() => run(() => api.stage(repo, [e.path]))} />
                      )
                    }
                  />
                );
              })}
            </ul>
          </section>
        )}

        <section data-list="unstaged">
          <div className="wsection-head">
            {t("panels.unstaged", { n: status.unstaged.length })}
            <span className="spacer" />
            {discardable.length > 0 && <button className="link danger" onClick={act("discardAll").run}>{t("panels.discardAll")}</button>}
            {canBeStaged > 0 && <button className="link" onClick={act("stageAll").run}>{t("panels.stageAll")}</button>}
          </div>
          {status.unstaged.length === 0 ? (
            <p className="wempty">{t("panels.nothingToStage")}</p>
          ) : (
            <FileRows
              files={status.unstaged}
              label={t("panels.unstaged", { n: status.unstaged.length })}
              note={note}
              isActive={(e) => isOpen("unstaged", e.path)}
              arriving={shown}
              onOpen={(e) => onOpenFile({ source: "unstaged", file: e.path })}
              onMenu={(ev, e) => fileMenu(ev, e, false)}
              actions={(e) => unstagedActions([e], t("panels.discard"), t("panels.stage"))}
              folderActions={(inside) => unstagedActions(inside, t("inspect.discardFolder"), t("inspect.stageFolder"))}
              folderMenu={(inside, folder) => [
                { label: t("inspect.stageFolder"), icon: "plus", disabled: !inside.some((e) => canStage(e.submodule)), onClick: () => stage(inside) },
                // With a file that git already follows inside, the rule would only hide the new ones.
                ...(inside.every((e) => e.status === "untracked") ? [{ label: t("panels.ignoreFolder"), onClick: () => ignore(folder, "folder") }] : []),
                { label: t("inspect.discardFolderMenu"), icon: "undo-2", danger: true, disabled: inside.every((e) => e.submodule?.foreign), onClick: () => discard(inside) },
                "-",
              ]}
            />
          )}
        </section>

        <section data-list="staged">
          <div className="wsection-head">
            {t("panels.staged", { n: status.staged.length })}
            <span className="spacer" />
            {status.staged.length > 0 && <button className="link" onClick={act("unstageAll").run}>{t("panels.unstageAll")}</button>}
          </div>
          {status.staged.length === 0 ? (
            <p className="wempty">{t("panels.nothingStaged")}</p>
          ) : (
            <FileRows
              files={status.staged}
              label={t("panels.staged", { n: status.staged.length })}
              note={note}
              isActive={(e) => isOpen("staged", e.path)}
              arriving={shown}
              onOpen={(e) => onOpenFile({ source: "staged", file: e.path })}
              onMenu={(ev, e) => fileMenu(ev, e, true)}
              actions={(e) => <IconButton icon="minus" size={24} iconSize={14} label={t("panels.unstage")} onClick={() => unstage([e])} />}
              folderActions={(inside) => <IconButton icon="minus" size={24} iconSize={14} label={t("inspect.unstageFolder")} onClick={() => unstage(inside)} />}
              folderMenu={(inside) => [{ label: t("inspect.unstageFolder"), icon: "minus", onClick: () => unstage(inside) }, "-"]}
            />
          )}
        </section>
      </div>

      <form
        className="commit-box"
        onSubmit={(e) => {
          e.preventDefault();
          commit();
        }}
      >
        <div className="commit-summary-field">
          <input
            ref={summaryBox}
            value={summary}
            placeholder={t("panels.summary")}
            aria-label={t("panels.summary")}
            spellCheck
            onChange={(e) => setSummary(e.target.value)}
          />
          <span className={`commit-count${summary.length > 72 ? " over" : ""}`} title={t("panels.summaryLength")}>{number(summary.length)}</span>
        </div>
        <textarea
          rows={4}
          value={body}
          placeholder={t("panels.description")}
          aria-label={t("panels.descriptionLabel")}
          onChange={(e) => setBody(e.target.value)}
        />
        <Checkbox checked={amend} onChange={toggleAmend} disabled={status.unborn}>{t("panels.amendCheck")}</Checkbox>
        <Button type="submit" variant="primary" className="block" disabled={!canCommit} loading={busy} title={hover(commitAction, t("commands.commit"))}>
          {busy
            ? t("panels.committing")
            : amend
              ? t("panels.amend")
              : willStageAll
                ? t("panels.stageAllAndCommit", { n: canBeStaged })
                : t("panels.commitFiles", { n: status.staged.length })}
        </Button>
        {status.conflicted.length > 0 && <span className="hint">{t("panels.resolveFirst")}</span>}
      </form>
      {large && <LargeFilesDialog large={large.files} onDone={large.done} />}
    </aside>
  );
}
