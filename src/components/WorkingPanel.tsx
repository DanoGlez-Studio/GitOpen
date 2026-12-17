import { useEffect, useRef, useState } from "react";
import { api, canStage, StatusEntry, SubmoduleInfo, WorkingStatus } from "../api";
import { conflictChoices } from "../conflict";
import { number, t } from "../i18n";
import { DiffTarget } from "./DiffView";
import { Button, Checkbox, FilePath, IconButton, Pill, shortcut, StatusDot, useExit, useUI } from "./ui";

interface Props {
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
}

/** What to say next to a submodule, where a file would show nothing. */
function submoduleNote(e: StatusEntry): string | null {
  const s = e.submodule;
  if (!s) return null;
  if (s.foreign) return t("panels.foreignRepo");
  if (s.from === s.to) return t("panels.submoduleInside");
  return t("panels.submodule");
}

function FileRow({
  e,
  note = submoduleNote(e),
  active,
  arriving,
  onOpen,
  actions,
  onMenu,
}: {
  e: StatusEntry;
  note?: string | null;
  active: boolean;
  /** The panel was already there: the row slides in, as if it came from the other list. */
  arriving: React.RefObject<boolean>;
  onOpen: () => void;
  actions: React.ReactNode;
  onMenu: (ev: React.MouseEvent) => void;
}) {
  const ref = useRef<HTMLLIElement>(null);
  const [enter] = useState(() => arriving.current);
  useExit(ref, ".wlists");
  return (
    <li
      ref={ref}
      className={`file-row${active ? " active" : ""}${enter ? " enter" : ""}`}
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(ev) => ev.key === "Enter" && ev.target === ev.currentTarget && onOpen()}
      onContextMenu={onMenu}
      title={e.oldPath ? `${e.oldPath} → ${e.path}` : e.path}
    >
      <StatusDot status={e.status} />
      <FilePath path={e.path} />
      {note && <Pill tone="accent">{note}</Pill>}
      <span className="file-actions" onClick={(ev) => ev.stopPropagation()}>{actions}</span>
    </li>
  );
}

export function WorkingPanel({ repo, status, submodules, openDiff, onOpenFile, run, onFileView, onDiscard }: Props) {
  const ui = useUI();
  const [summary, setSummary] = useState("");
  const [body, setBody] = useState("");
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState(false);
  const prefilled = useRef<string | null>(null);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
  }, []);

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

  const fileMenu = (e: React.MouseEvent, entry: StatusEntry, staged: boolean) =>
    ui.menu(e, [
      staged
        ? { label: t("panels.unstage"), icon: "minus" as const, onClick: () => run(() => api.unstage(repo, [entry.path])) }
        : { label: t("panels.stage"), icon: "plus" as const, disabled: !canStage(entry.submodule), onClick: () => run(() => api.stage(repo, [entry.path])) },
      { label: t("panels.viewChanges"), onClick: () => onOpenFile({ source: staged ? "staged" : "unstaged", file: entry.path }) },
      "-",
      { label: t("panels.fileHistory"), disabled: entry.status === "untracked" || entry.status === "added", onClick: () => onFileView(entry.path, "history") },
      { label: t("panels.blame"), disabled: !!entry.submodule || entry.status === "untracked" || entry.status === "added", onClick: () => onFileView(entry.path, "blame") },
      { label: t("panels.copyPath"), icon: "copy", onClick: () => navigator.clipboard.writeText(entry.path) },
      ...(staged || entry.submodule?.foreign ? [] : ["-" as const, { label: t("panels.discardMenu"), icon: "undo-2" as const, danger: true, onClick: () => onDiscard([entry]) }]),
    ]);

  const total = status.staged.length + status.unstaged.length + status.conflicted.length;
  // Changes inside a submodule, or in a repository that isn't one, can't go in this commit.
  const stageable = status.unstaged.filter((e) => canStage(e.submodule)).length;
  const discardable = status.unstaged.filter((e) => !e.submodule?.foreign);
  const canCommit = !busy && summary.trim() !== "" && status.conflicted.length === 0 && (status.staged.length > 0 || amend || stageable > 0);
  const willStageAll = status.staged.length === 0 && stageable > 0 && !amend;

  const commit = async () => {
    if (!canCommit) return;
    setBusy(true);
    const message = body.trim() ? `${summary.trim()}\n\n${body.trim()}` : summary.trim();
    const ok = await run(async () => {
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

  const isSubmoduleConflict = (path: string) => submodules.some((s) => s.path === path && s.state === "conflicted");
  const isOpen = (source: "staged" | "unstaged", path: string) => openDiff?.source === source && openDiff.file === path;

  return (
    <aside className="panel">
      <div className="panel-head">
        <div className="panel-titles panel-title">{t("panels.uncommittedChanges")}</div>
        <Pill>{t("panels.files", { n: total })}</Pill>
      </div>

      <div className="wlists">
        {status.conflicted.length > 0 && (
          <section>
            <div className="wsection-head conflict">{t("panels.conflicted", { n: status.conflicted.length })}</div>
            <ul className="files conflicts">
              {status.conflicted.map((e) => {
                const submodule = isSubmoduleConflict(e.path);
                const choices = conflictChoices(status.state, e.gone).map((c) => ({ ...c, use: () => run(() => api.resolve(repo, e.path, c.side), t("panels.conflictResolved")) }));
                return (
                  <FileRow
                    key={e.path}
                    e={e}
                    note={submodule ? t("panels.submodule") : null}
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
                      <>
                        {!submodule &&
                          choices.map((c) => (
                            <Button key={c.side} small className={e.gone ? undefined : c.side} title={c.title} onClick={c.use}>{c.short}</Button>
                          ))}
                        <IconButton
                          icon="check"
                          tone="ok"
                          size={24}
                          iconSize={14}
                          label={submodule ? t("panels.resolveSubmodule") : t("panels.resolveEdited")}
                          onClick={() => run(() => api.stage(repo, [e.path]))}
                        />
                      </>
                    }
                  />
                );
              })}
            </ul>
          </section>
        )}

        <section>
          <div className="wsection-head">
            {t("panels.unstaged", { n: status.unstaged.length })}
            <span className="spacer" />
            {discardable.length > 0 && <button className="link danger" onClick={() => onDiscard(discardable)}>{t("panels.discardAll")}</button>}
            {stageable > 0 && <button className="link" onClick={() => run(() => api.stageAll(repo))}>{t("panels.stageAll")}</button>}
          </div>
          {status.unstaged.length === 0 ? (
            <p className="wempty">{t("panels.nothingToStage")}</p>
          ) : (
            <ul className="files">
              {status.unstaged.map((e) => (
                <FileRow
                  key={e.path}
                  e={e}
                  active={isOpen("unstaged", e.path)}
                  arriving={shown}
                  onOpen={() => onOpenFile({ source: "unstaged", file: e.path })}
                  onMenu={(ev) => fileMenu(ev, e, false)}
                  actions={
                    <>
                      {!e.submodule?.foreign && <IconButton icon="undo-2" tone="danger" size={24} iconSize={14} label={t("panels.discard")} onClick={() => onDiscard([e])} />}
                      {canStage(e.submodule) && <IconButton icon="plus" tone="ok" size={24} iconSize={14} label={t("panels.stage")} onClick={() => run(() => api.stage(repo, [e.path]))} />}
                    </>
                  }
                />
              ))}
            </ul>
          )}
        </section>

        <section>
          <div className="wsection-head">
            {t("panels.staged", { n: status.staged.length })}
            <span className="spacer" />
            {status.staged.length > 0 && <button className="link" onClick={() => run(() => api.unstageAll(repo))}>{t("panels.unstageAll")}</button>}
          </div>
          {status.staged.length === 0 ? (
            <p className="wempty">{t("panels.nothingStaged")}</p>
          ) : (
            <ul className="files">
              {status.staged.map((e) => (
                <FileRow
                  key={e.path}
                  e={e}
                  active={isOpen("staged", e.path)}
                  arriving={shown}
                  onOpen={() => onOpenFile({ source: "staged", file: e.path })}
                  onMenu={(ev) => fileMenu(ev, e, true)}
                  actions={<IconButton icon="minus" size={24} iconSize={14} label={t("panels.unstage")} onClick={() => run(() => api.unstage(repo, [e.path]))} />}
                />
              ))}
            </ul>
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
            value={summary}
            placeholder={t("panels.summary")}
            aria-label={t("panels.summary")}
            spellCheck
            onChange={(e) => setSummary(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) commit();
            }}
          />
          <span className={`commit-count${summary.length > 72 ? " over" : ""}`} title={t("panels.summaryLength")}>{number(summary.length)}</span>
        </div>
        <textarea
          rows={4}
          value={body}
          placeholder={t("panels.description")}
          aria-label={t("panels.descriptionLabel")}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              commit();
            }
          }}
        />
        <Checkbox checked={amend} onChange={toggleAmend} disabled={status.unborn}>{t("panels.amendCheck")}</Checkbox>
        <Button type="submit" variant="primary" className="block" disabled={!canCommit} loading={busy} title={shortcut("↵")}>
          {busy
            ? t("panels.committing")
            : amend
              ? t("panels.amend")
              : willStageAll
                ? t("panels.stageAllAndCommit", { n: stageable })
                : t("panels.commitFiles", { n: status.staged.length })}
        </Button>
        {status.conflicted.length > 0 && <span className="hint">{t("panels.resolveFirst")}</span>}
      </form>
    </aside>
  );
}
