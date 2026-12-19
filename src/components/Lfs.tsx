import { useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, LargeFiles, LfsPattern, LfsStatus, LfsVersion, LfsVersions, StatusEntry, SubmoduleFollow, Task } from "../api";
import { Key, gap, t, tx, listed } from "../i18n";
import { fileSize } from "../image";
import { follow, isCancelled } from "../operations";
import { isPattern, patternFor, REFUSED } from "../lfs";
import { Icon } from "./icons";
import { WebLink } from "./Markdown";
import { Section } from "./Sidebar";
import { hover, resolve, States } from "../commands/registry";
import { below, Button, IconButton, Modal, splitError, useUI } from "./ui";

const HOME = "https://git-lfs.com";
/** Patterns here are the user's own, outside the repository: `git lfs untrack` doesn't reach them. */
const OUTSIDE = ".git/info/attributes";

/** Say which hooks of the repository's own git-lfs couldn't add itself to. */
export function noteHooks(ui: ReturnType<typeof useUI>, hooks: string[]) {
  if (hooks.length === 0) return;
  ui.toast(t("lfs.hooksLeft"), "warn", { text: t("lfs.hooksLeftText", { hooks: listed(hooks), example: `git lfs ${hooks[0]} "$@"` }), stays: true });
}

/**
 * An operation has left files as their pointers: bring their content, as a step of its
 * own that can be cancelled or fail without undoing anything.
 */
export async function noteLeft(ui: ReturnType<typeof useUI>, path: string, left: NonNullable<SubmoduleFollow["lfs"]>) {
  if (!left.download) return ui.toast(t("lfs.left", { n: left.files }), "warn", { text: t("lfs.leftText") });
  try {
    await follow(path, t("lfs.downloading"), (task) => api.lfsDownload(path, task));
  } catch (e) {
    if (isCancelled(e)) return ui.toast(t("lfs.left", { n: left.files }), "info", { text: t("lfs.leftLater") });
    const { note, detail } = splitError(String(e));
    ui.toast(t("lfs.left", { n: left.files }), "warn", { text: [note, t("lfs.leftLater")].filter(Boolean).join(gap()), detail: detail ?? undefined });
  }
}

interface Actions {
  path: string;
  lfs: LfsStatus | null;
  busy: boolean;
  run: (fn: () => Promise<unknown>, success?: string, options?: { label?: string }) => Promise<boolean>;
  runRemote: (work: (task: Task) => Promise<unknown>, success: string, label: string) => Promise<boolean>;
}

/** Everything about Git LFS in a repository: the warning on top, its section of the sidebar and what the menus do. */
export function useLfsActions({ path, lfs, busy, run, runRemote }: Actions) {
  const ui = useUI();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const setup = lfs?.setup ?? null;

  /** `entry`: a file to start from. */
  const track = async (entry?: StatusEntry, staged = false) => {
    const v = await ui.prompt({
      title: t("lfs.trackTitle"),
      message: t("lfs.trackText"),
      fields: [{ name: "pattern", label: t("lfs.pattern"), value: entry && (patternFor(entry.path) ?? entry.path), placeholder: "*.psd", mono: true, validate: (text) => (isPattern(text) ? null : t("lfs.badPattern")) }],
      confirm: t("lfs.track"),
    });
    const pattern = v?.pattern.trim();
    if (!pattern) return;
    // A name without an extension is that file, whatever characters it has.
    const named = pattern === entry?.path;
    run(async () => noteHooks(ui, await api.lfsTrack(path, { patterns: named ? [] : [pattern], names: named ? [pattern] : [], stored: entry && staged ? [entry.path] : [] })), t("lfs.tracked", { pattern }));
  };

  const untrack = async (p: LfsPattern) => {
    const ok = await ui.confirm({ title: t("lfs.untrackAsk", { pattern: p.pattern }), message: t("lfs.untrackText"), confirm: t("lfs.untrack") });
    if (ok) run(() => api.lfsUntrack(path, p.pattern, p.file), t("lfs.untracked", { pattern: p.pattern }));
  };

  const setUp = () => run(async () => noteHooks(ui, await api.lfsSetUp(path)), t("lfs.setUpDone"));
  const download = () => runRemote((task) => api.lfsDownload(path, task), t("lfs.downloaded"), t("lfs.downloading"));
  const problem = setup && setup !== "ready" ? setup : null;
  const solve = (states: States) => {
    if (problem === "missing") return <Button small onClick={() => void openUrl(HOME)}>{t("lfs.get")}</Button>;
    const setUp = resolve("lfsSetUp", states);
    return <Button small disabled={setUp.off !== null} title={hover(setUp)} onClick={setUp.run}>{t("lfs.setUp")}</Button>;
  };
  const banner = (states: States) => problem && problem !== dismissed && (
    <div className="state-banner" role="status">
      <Icon name="triangle-alert" />
      <strong>{t(`lfs.${problem}` as Key)}</strong>
      <span>{t(`lfs.${problem}Text` as Key)}</span>
      <span className="spacer" />
      {solve(states)}
      <IconButton icon="x" label={t("app.close")} onClick={() => setDismissed(problem)} />
    </div>
  );

  const works = setup === "ready" || setup === "noHook";
  const section = (states: States, match: (text: string) => boolean) => {
    const download = resolve("lfsDownload", states);
    const add = resolve("lfsTrack", states);
    const patterns = lfs?.patterns.filter((p) => match(p.pattern)) ?? [];
    return (
      <Section id="lfs" title="Git LFS" count={patterns.length} action={{ title: hover(add), onClick: add.run }}>
        {/* Its way out stays here once the notice on top is closed. */}
        {problem && problem === dismissed && (
          <div className="side-note">
            <p title={t(`lfs.${problem}Text` as Key)}>{t(`lfs.${problem}` as Key)}</p>
            {solve(states)}
          </div>
        )}
        {!!lfs?.pending && (
          <div className="side-note">
            <p>{t("lfs.pending", { n: lfs.pending })}</p>
            {works && (
              <Button small disabled={download.off !== null} title={hover(download)} onClick={download.run}>
                {lfs.pendingBytes > 0 ? t("lfs.downloadSize", { size: fileSize(lfs.pendingBytes) }) : t("lfs.download")}
              </Button>
            )}
          </div>
        )}
        {!!lfs?.plain.length && works && (
          <div className="side-note">
            <p title={lfs.plain.slice(0, 20).join("\n")}>{t("lfs.plain", { n: lfs.plain.length })}</p>
            <Button small disabled={busy} onClick={() => run(() => api.lfsTrack(path, { patterns: [], names: [], stored: lfs.plain }), t("lfs.converted"))}>{t("lfs.convert")}</Button>
          </div>
        )}
        {patterns.map((p) => {
          const menu = (e: React.MouseEvent) =>
            ui.menu(e.type === "click" ? below(e.currentTarget) : e, [
              { label: t("repo.copyName"), icon: "copy", onClick: () => navigator.clipboard.writeText(p.pattern) },
              "-",
              { label: t("lfs.untrackMenu"), icon: "minus", disabled: busy || !works || p.file === OUTSIDE, onClick: () => untrack(p) },
            ]);
          return (
            <button key={`${p.file} ${p.pattern}`} className="side-item" onClick={menu} onContextMenu={menu} title={`${p.pattern}\n${p.file}`}>
              <Icon name="cloud" size={14} />
              <span className="side-name">{p.pattern}</span>
            </button>
          );
        })}
        {patterns.length === 0 && <div className="side-empty">{lfs?.patterns.length ? t("panels.noMatches") : t("lfs.none")}</div>}
      </Section>
    );
  };

  return { status: lfs, banner, section, track, setUp, download, marked: lfs?.marked ?? [] };
}

export type LfsActions = ReturnType<typeof useLfsActions>;

/** What is being compared when a side is in LFS: where each one is and how big. */
export function LfsNote({ versions, names }: { versions: LfsVersions; names: { old: string; new: string } }) {
  const side = (label: string, v: LfsVersion | null) =>
    v && (
      <span>
        <strong>{label}</strong> {fileSize(v.size)} · {t(!v.lfs ? "lfs.inHistory" : v.here ? "lfs.inLfs" : "lfs.notHere")}
      </span>
    );
  return (
    <div className="diff-note info">
      <Icon name="cloud" size={14} />
      {side(names.old, versions.old)}
      {side(names.new, versions.new)}
    </div>
  );
}

export const lfsMissing = (v: LfsVersions | null) => [v?.old, v?.new].some((side) => side?.here === false);

export type LargeChoice = "lfs" | "plain" | null;

/** Before committing files that are better in LFS. Null is not to commit. */
export function LargeFilesDialog({ large, onDone }: { large: LargeFiles; onDone: (choice: LargeChoice) => void }) {
  const { files, installed } = large;
  const strays = files.every((f) => f.tracked);
  return (
    <Modal title={strays ? t("lfs.straysTitle", { n: files.length }) : t("lfs.largeTitle", { n: files.length })} width={500} onClose={() => onDone(null)}>
      <div className="modal-body">
        <div className="modal-message">{t(strays ? "lfs.straysText" : "lfs.largeText")}</div>
        <ul className="loss">
          {files.slice(0, 8).map((f) => (
            <li key={f.path}><code>{f.path}</code> <span className="muted">{fileSize(f.size)}</span></li>
          ))}
          {files.length > 8 && <li>{t("lfs.more", { n: files.length - 8 })}</li>}
        </ul>
        {files.some((f) => f.size > REFUSED) && <span className="hint bad">{t("lfs.refused")}</span>}
        <span className="hint">{installed ? t("lfs.willTrack") : tx("lfs.needsInstall", { link: <WebLink url={HOME}>git-lfs.com</WebLink> })}</span>
      </div>
      <div className="modal-actions">
        <Button onClick={() => onDone(null)} data-autofocus={installed ? undefined : ""}>{t("app.cancel")}</Button>
        <Button onClick={() => onDone("plain")}>{t("lfs.commitAnyway")}</Button>
        {installed && <Button variant="primary" data-autofocus="" onClick={() => onDone("lfs")}>{t("lfs.useLfs")}</Button>}
      </div>
    </Modal>
  );
}
