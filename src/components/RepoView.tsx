import { CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { api, BranchInfo, commitWebUrl, CommitLog, CommitRow, PullMode, RefLabel, RepoInfo, StashEntry, StatusEntry, SubmoduleFollow, SubmoduleInfo, UndoInfo, WorkingStatus } from "../api";
import { undoLabel } from "../undo";
import { isReading, readRepo } from "../readRepo";
import { ActivityView } from "./ActivityView";
import { CommitGraph, WIP } from "./CommitGraph";
import { repoNameFromUrl } from "./CloneDialog";
import { CommitPanel, PanelSkeleton } from "./CommitPanel";
import { DiffTarget, DiffView } from "./DiffView";
import { FileTab, FileView } from "./FileView";
import { RebaseDialog } from "./RebaseDialog";
import { Sidebar, SidebarSkeleton } from "./Sidebar";
import { Icon } from "./icons";
import { Toolbar } from "./Toolbar";
import { below, Button, EmptyState, ErrorState, MenuEntry, MenuPoint, Resizer, Skeleton, splitError, ToastOptions, useMedia, useStored, useUI } from "./ui";
import { WorkingPanel } from "./WorkingPanel";

const STATE_TEXT: Record<string, string> = {
  merge: "Merge en curso",
  rebase: "Rebase en curso",
  "cherry-pick": "Cherry-pick en curso",
  revert: "Revert en curso",
  bisect: "Bisect en curso",
  apply: "Aplicando parches",
};

const isFollow = (v: unknown): v is SubmoduleFollow => typeof v === "object" && v !== null && "warnings" in v && "updated" in v;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const badBranchName = (name: string) => (/\s/.test(name) ? "Los nombres de rama no pueden tener espacios." : null);

/** What an error message looks like as a toast: the explanation, then git's own words. */
function errorToast(error: unknown): ToastOptions {
  const { note, detail } = splitError(String(error));
  return { text: note ?? undefined, detail: detail ?? undefined };
}

interface RunOptions {
  /** Shown next to the toolbar while it runs. */
  label?: string;
  /** Title of the toast if it fails. */
  failure?: string;
}

/** Commits that a fetch or pull brought, and where they are. */
interface News {
  ids: string[];
  text: string;
}

interface RepoRead {
  info: RepoInfo;
  log: CommitLog;
}

// Toasts outlive the view that showed them, since each tab mounts its own: they
// find the one on screen by its repository.
const undoFromToast = new Map<string, (id: number) => void>();

interface Props {
  path: string;
  /** `lane`: graph lane of the current commit, for the color of the tab. */
  onLoaded: (info: RepoInfo, lane: number | undefined) => void;
  /** Open another repository (a submodule) in its own tab. */
  onOpenRepo: (path: string) => void;
}

export function RepoView({ path, onLoaded, onOpenRepo }: Props) {
  const ui = useUI();
  const [info, setInfo] = useState<RepoInfo | null>(null);
  const [log, setLog] = useState<CommitLog | null>(null);
  const [status, setStatus] = useState<WorkingStatus | null>(null);
  const [stashes, setStashes] = useState<StashEntry[]>([]);
  const [submodules, setSubmodules] = useState<SubmoduleInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ id: string } | null>(null);
  const [diff, setDiff] = useState<DiffTarget | null>(null);
  const [fileView, setFileView] = useState<{ file: string; tab: FileTab } | null>(null);
  const [activity, setActivity] = useState(false);
  const [undoInfo, setUndoInfo] = useState<UndoInfo | null>(null);
  const [rebaseBase, setRebaseBase] = useState<{ sha: string; label: string } | null>(null);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const [pullMode, setPullMode] = useStored<PullMode>("gitopen.pullMode", "ff");
  // A small window has widths of its own, so it doesn't squeeze the history with those of a big one.
  const small = useMedia("(max-width: 1000px)");
  const [sideWidth, setSideWidth] = useStored(small ? "gitopen.sideWidth.small" : "gitopen.sideWidth", small ? 200 : 248);
  const [panelWidth, setPanelWidth] = useStored(small ? "gitopen.panelWidth.small" : "gitopen.panelWidth", small ? 280 : 352);
  const searchRef = useRef<HTMLInputElement>(null);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const statusKey = useRef("");
  const [fresh, setFresh] = useState<string[]>([]);
  const last = useRef<RepoRead | null>(null);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Read what can be undone now, and say if it is something new. */
  const lastUndo = useRef(0);
  const readUndo = useCallback(async () => {
    const info = await api.undoLast(path).catch(() => null);
    if (mounted.current) setUndoInfo(info);
    const isNew = !!info && info.id > lastUndo.current;
    if (isNew) lastUndo.current = info.id;
    return isNew ? info : null;
  }, [path]);

  const load = useCallback(async (fresh = true) => {
    readUndo();
    try {
      const [i, l, s, st, subs] = await readRepo(path, fresh);
      // The tab was closed while reading: don't bring it back.
      if (!mounted.current) return false;
      setInfo(i);
      setLog(l);
      setStatus(s);
      statusKey.current = JSON.stringify(s);
      setStashes(st);
      setSubmodules(subs);
      setError(null);
      setVersion((v) => v + 1);
      last.current = { info: i, log: l };
      onLoadedRef.current(i, l.commits.find((c) => c.id === i.headTarget)?.graph.color);
      return true;
    } catch (e) {
      if (mounted.current) setError(String(e));
      return false;
    }
  }, [path, readUndo]);

  useEffect(() => {
    load(false);
  }, [load]);

  /**
   * Reload, and find out which commits the remote branches have that they didn't in `before`.
   * Null if there are none; undefined if there is no telling (the reload failed, or the tab was closed).
   */
  const loadNews = useCallback(async (before: RepoRead | null): Promise<News | null | undefined> => {
    const read = await load();
    const after = last.current;
    if (!read || !before || !after) return undefined;
    const heads = new Map(before.info.remoteBranches.map((b) => [b.name, b.target]));
    const moved = after.info.remoteBranches.filter((b) => heads.get(b.name) !== b.target);
    // From the new heads back to what was there. A merge or a rebase made by the pull stays out: it is ours.
    const known = new Set(before.log.commits.map((c) => c.id));
    const oldest = before.log.truncated ? before.log.commits[before.log.commits.length - 1]?.time ?? 0 : 0;
    const byId = new Map(after.log.commits.map((c) => [c.id, c]));
    const found = new Set<string>();
    const queue = moved.map((b) => b.target);
    for (let id = queue.pop(); id; id = queue.pop()) {
      const c = byId.get(id);
      // Older than anything read before: it was beyond the limit of the history, not new.
      if (!c || known.has(id) || found.has(id) || c.time < oldest) continue;
      found.add(id);
      queue.push(...c.parents);
    }
    if (found.size === 0) return null;
    const ids = after.log.commits.filter((c) => found.has(c.id)).map((c) => c.id);
    setFresh(ids);
    return { ids, text: `${plural(ids.length, "commit nuevo", "commits nuevos")} en ${moved.length === 1 ? moved[0].name : `${moved.length} ramas`}` };
  }, [load]);

  // Only the moment they arrive: scrolling must not play it again.
  useEffect(() => {
    if (fresh.length === 0) return;
    const t = setTimeout(() => setFresh([]), 700);
    return () => clearTimeout(t);
  }, [fresh]);

  // Pick up changes made elsewhere (editor, terminal): on focus, and every few
  // seconds while the window is in front.
  useEffect(() => {
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    // One check at a time: in a slow repository they would pile up.
    let checking = false;
    const timer = setInterval(async () => {
      if (!document.hasFocus() || busy || checking || isReading(path)) return;
      checking = true;
      try {
        const s = await api.workingStatus(path);
        const key = JSON.stringify(s);
        if (key !== statusKey.current) load();
      } catch {
        /* the full load reports errors */
      } finally {
        checking = false;
      }
    }, 3000);
    return () => {
      window.removeEventListener("focus", onFocus);
      clearInterval(timer);
    };
  }, [load, path, busy]);

  // Fetch in the background every few minutes (Settings › Fetch automático).
  // Failures stay quiet: a missing credential should not raise a toast every time.
  const lastFetch = useRef(Date.now());
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const hasRemotes = (info?.remotes.length ?? 0) > 0;
  useEffect(() => {
    if (!hasRemotes) return;
    const timer = setInterval(async () => {
      const minutes = Number(localStorage.getItem("gitopen.autoFetchMinutes") ?? "10");
      if (!minutes || busyRef.current || Date.now() - lastFetch.current < minutes * 60_000) return;
      lastFetch.current = Date.now();
      const before = last.current;
      try {
        await api.fetch(path);
        const news = await loadNews(before);
        if (news && mounted.current) ui.toast(news.text, "info", { text: "Traídos con el fetch automático." });
      } catch {
        /* try again next time */
      }
    }, 30_000);
    return () => clearInterval(timer);
  }, [hasRemotes, path, loadNews, ui]);

  /** Say which submodules moved with the repository, and which could not. */
  const noteSubmodules = useCallback(
    ({ updated, warnings }: SubmoduleFollow) => {
      if (updated.length === 1) ui.toast(`Submódulo ${updated[0]} actualizado`);
      if (updated.length > 1) ui.toast(`${updated.length} submódulos actualizados`);
      if (warnings.length > 0) ui.toast("Submódulos sin actualizar", "warn", { text: warnings.join("\n\n") });
    },
    [ui],
  );

  const undoAction = (undo: UndoInfo | null) =>
    undo
      ? [{
          label: "Deshacer",
          onClick: () => (undoFromToast.get(path) ?? (() => ui.toast("Vuelve a la pestaña del repositorio para deshacerlo")))(undo.id),
        }]
      : undefined;

  /** Run a Git action: busy state, a toast on failure (or success), then reload. */
  const run = useCallback(
    async (fn: () => Promise<unknown>, success?: string, { label = "Trabajando…", failure = "No se ha podido completar" }: RunOptions = {}) => {
      setBusy(label);
      try {
        const result = await fn();
        const undo = await readUndo();
        if (success) ui.toast(success, "success", { actions: undoAction(undo) });
        if (isFollow(result)) noteSubmodules(result);
        return true;
      } catch (e) {
        ui.toast(failure, "error", errorToast(e));
        return false;
      } finally {
        setBusy(null);
        await load();
      }
    },
    [ui, load, noteSubmodules, readUndo],
  );

  const undo = async (info: UndoInfo) => {
    if (
      info.pushed &&
      !(await ui.confirm({
        title: `¿${undoLabel(info)}?`,
        message: "Esos commits ya están en el remoto, y allí seguirán. Tu rama quedará por detrás, y para quitarlos también del remoto haría falta un push forzado.",
        confirm: "Deshacer aquí",
      }))
    )
      return;
    const done = await run(() => api.undoRun(path, info.id), undefined, { label: "Deshaciendo…", failure: "No se ha podido deshacer" });
    if (done) ui.toast(`${undoLabel(info).replace("Deshacer", "Deshecho:")}`, "success");
  };
  useEffect(() => {
    undoFromToast.set(path, (id) => {
      if (busyRef.current) ui.toast("Espera a que termine lo que está en marcha");
      else if (undoInfo?.id !== id) ui.toast("Ya has hecho otra cosa después: usa el botón Deshacer de la barra");
      else undo(undoInfo);
    });
    return () => void undoFromToast.delete(path);
  });

  const head = info?.localBranches.find((b) => b.isHead) ?? null;
  const headName = info?.head ?? "HEAD";
  const remoteName = info?.remotes.length === 1 ? info.remotes[0] : "los remotos";

  const doFetch = async () => {
    const before = last.current;
    setBusy(`Trayendo cambios de ${remoteName}…`);
    try {
      await api.fetch(path);
      const news = await loadNews(before);
      ui.toast("Fetch hecho", "success", { text: news ? `${news.text}.` : news === null ? "No hay commits nuevos." : undefined });
    } catch (e) {
      ui.toast("No se ha podido hacer fetch", "error", errorToast(e));
      await load();
    } finally {
      setBusy(null);
    }
  };

  const doPull = async (mode = pullMode) => {
    const before = last.current;
    setBusy(`Trayendo cambios de ${head?.upstream ?? remoteName}…`);
    try {
      const follow = await api.pull(path, mode);
      const undo = await readUndo();
      const news = await loadNews(before);
      ui.toast("Pull hecho", "success", { text: news ? `${news.text}.` : undefined, actions: undoAction(undo) });
      if (isFollow(follow)) noteSubmodules(follow);
    } catch (e) {
      ui.toast("No se ha podido hacer pull", "error", errorToast(e));
      await load();
    } finally {
      setBusy(null);
    }
  };

  const doPush = async (force: boolean) => {
    const ahead = head?.ahead ?? 0;
    const target = head?.upstream;
    setBusy(`Subiendo a ${target ?? remoteName}…`);
    try {
      await api.push(path, force);
      ui.toast("Push hecho", "success", { text: target && ahead > 0 ? `${plural(ahead, "commit subido", "commits subidos")} a ${target}.` : undefined });
    } catch (e) {
      const rejected = /\[rejected\]/.test(String(e));
      const canPull = rejected && !force && !!target;
      ui.toast(rejected ? "Push rechazado" : "No se ha podido hacer push", "error", {
        ...errorToast(e),
        actions: !canPull
          ? undefined
          : pullMode !== "ff"
            ? [{ label: "Hacer pull", primary: true, onClick: () => pullLater.current(pullMode) }]
            : // Both sides have commits: a fast-forward pull, the default, would only fail again.
              [
                { label: "Pull con merge", primary: true, onClick: () => pullLater.current("merge") },
                { label: "Pull con rebase", onClick: () => pullLater.current("rebase") },
              ],
      });
    } finally {
      setBusy(null);
      await load();
    }
  };
  // A toast can outlive the moment it was shown: by then something else may be
  // running, or this repository may not be the one on screen.
  const pullLater = useRef<(mode: PullMode) => void>(() => {});
  pullLater.current = (mode) => {
    if (!mounted.current) ui.toast("Vuelve a la pestaña del repositorio para hacer pull");
    else if (busyRef.current) ui.toast("Espera a que termine lo que está en marcha");
    else doPull(mode);
  };

  const wipFiles = status ? status.staged.length + status.unstaged.length + status.conflicted.length : 0;

  // A working-copy diff whose file no longer has changes there closes itself.
  useEffect(() => {
    if (!diff || diff.source === "commit" || !status) return;
    const list = diff.source === "staged" ? status.staged : [...status.unstaged, ...status.conflicted];
    if (!list.some((e) => e.path === diff.file)) setDiff(null);
  }, [status, diff]);

  // When an operation stops on conflicts, show where to resolve them.
  const conflictCount = status?.conflicted.length ?? 0;
  const lastConflicts = useRef(0);
  useEffect(() => {
    if (conflictCount > 0 && lastConflicts.current === 0) setSelected(WIP);
    lastConflicts.current = conflictCount;
  }, [conflictCount]);

  // --- Search --------------------------------------------------------------
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || !log) return null;
    return log.commits.filter(
      (c) =>
        c.summary.toLowerCase().includes(q) ||
        c.author.toLowerCase().includes(q) ||
        c.email.toLowerCase().includes(q) ||
        c.id.startsWith(q) ||
        c.refs.some((r) => r.name.toLowerCase().includes(q)),
    );
  }, [query, log]);
  const matchSet = useMemo(() => (matches ? new Set(matches.map((c) => c.id)) : null), [matches]);

  const pick = (id: string) => {
    if (id.startsWith("tag:")) {
      const tag = id.slice(4);
      const c = log?.commits.find((c) => c.refs.some((r) => r.kind === "tag" && r.name === tag));
      if (!c) return;
      id = c.id;
    }
    setSelected(id);
    setReveal({ id });
    if (diff?.source === "commit" && diff.commit !== id) setDiff(null);
  };

  const select = (id: string) => {
    setSelected(id);
    if (diff && (id === WIP ? diff.source === "commit" : diff.commit !== id)) setDiff(null);
  };

  const jumpMatch = (dir: 1 | -1) => {
    if (!matches?.length) return;
    const next = matchIndex < 0 && dir < 0 ? matches.length - 1 : (matchIndex + dir + matches.length) % matches.length;
    setMatchIndex(next);
    pick(matches[next].id);
  };

  useEffect(() => setMatchIndex(-1), [query]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
      // In a text field it undoes text, and a dialog on top has to be answered first.
      const typing = e.target instanceof HTMLElement && e.target.closest("input:not([type=checkbox]), textarea, [contenteditable]");
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z" && !typing && !document.querySelector(".overlay:not(.ghost)")) {
        e.preventDefault();
        if (undoInfo && !busy) undo(undoInfo);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // --- Actions -------------------------------------------------------------
  const newBranch = async (start: string | null, startLabel: string) => {
    const v = await ui.prompt({
      title: "Nueva rama",
      message: <>Desde <code>{startLabel}</code></>,
      fields: [
        { name: "name", label: "Nombre", placeholder: "feature/mi-cambio", mono: true, validate: badBranchName },
        { name: "switch", label: "Cambiar a la rama nueva", checkbox: true, value: "true" },
      ],
      confirm: "Crear rama",
    });
    if (!v?.name.trim()) return;
    run(() => api.createBranch(path, v.name.trim(), start, v.switch === "true"), `Rama ${v.name.trim()} creada`);
  };

  const newTag = async (sha: string) => {
    const v = await ui.prompt({
      title: "Nueva etiqueta",
      message: <>En <code>{sha.slice(0, 7)}</code></>,
      fields: [
        { name: "name", label: "Nombre", placeholder: "v1.0.0", mono: true },
        { name: "message", label: "Mensaje (opcional: crea una etiqueta anotada)", multiline: true },
      ],
      confirm: "Crear etiqueta",
    });
    if (!v?.name.trim()) return;
    run(() => api.createTag(path, v.name.trim(), sha, v.message || null), `Etiqueta ${v.name.trim()} creada`);
  };

  const checkout = (branch: string, remote: boolean) =>
    run(() => api.checkout(path, branch, remote), `Ahora estás en ${remote ? branch.split("/").slice(1).join("/") : branch}`, { label: "Cambiando de rama…" });

  const stash = async () => {
    if (!wipFiles) return ui.toast("No hay cambios que guardar");
    const v = await ui.prompt({
      title: "Guardar cambios en un stash",
      fields: [
        { name: "message", label: "Mensaje (opcional)" },
        { name: "untracked", label: "Incluir archivos nuevos sin seguimiento", checkbox: true, value: "true" },
      ],
      confirm: "Guardar stash",
    });
    if (v) run(() => api.stashSave(path, v.message || null, v.untracked === "true"), "Cambios guardados en un stash");
  };

  /** Throw away the unstaged changes of these entries, after asking. */
  const discard = async (entries: StatusEntry[]) => {
    if (entries.length === 0) return false;
    const subs = entries.filter((e) => e.submodule);
    const loose = submodules.filter((s) => s.looseCommits > 0 && subs.some((e) => e.path === s.path));
    const [only] = entries;
    const back = await api.canRestore(path, entries.map((e) => e.path)).catch(() => false);
    const ok = await ui.confirm({
      title: entries.length === 1 ? "¿Descartar los cambios?" : `¿Descartar los cambios de ${entries.length} archivos?`,
      message: (
        <>
          {entries.length > 1 ? (
            <>Se perderán los cambios sin preparar. Los archivos nuevos se borran. </>
          ) : only.submodule ? (
            <>El submódulo <code>{only.path}</code> volverá al commit <code>{only.submodule.from?.slice(0, 7)}</code>. Se pierden los cambios y los archivos nuevos que tenga dentro. </>
          ) : (
            <>Se perderán los cambios sin preparar de <code>{only.path}</code>. Los archivos nuevos se borran. </>
          )}
          {entries.length > 1 && subs.length > 0 && <>Los submódulos vuelven a su commit registrado y pierden lo que tengan dentro. </>}
          {loose.map((s) => (
            <span key={s.path}><strong>{s.path} tiene {plural(s.looseCommits, "commit", "commits")} sin rama</strong>: crea una rama dentro si quieres conservarlos. </span>
          ))}
          {back ? "Podrás deshacerlo mientras no cierres GitOpen." : <strong>No se puede deshacer.</strong>}
        </>
      ),
      confirm: "Descartar",
      danger: true,
    });
    return ok && run(() => api.discard(path, entries.map((e) => e.path)), "Cambios descartados");
  };

  // --- Submodules ----------------------------------------------------------
  const downloadSubmodules = (files: string[]) =>
    run(() => api.submoduleUpdate(path, files), files.length === 1 ? `Submódulo ${files[0]} descargado` : "Submódulos descargados", { label: "Descargando submódulos…" });

  const openSubmodule = (s: SubmoduleInfo) => {
    if (s.state === "missing") downloadSubmodules([s.path]);
    else if (info) onOpenRepo(`${info.path}/${s.path}`);
  };

  /** Ask before leaving commits that nothing else in the submodule points to. */
  const canLeave = async (s: SubmoduleInfo) =>
    s.looseCommits === 0 ||
    ui.confirm({
      title: "El submódulo tiene commits sin rama",
      message: <><code>{s.path}</code> tiene {plural(s.looseCommits, "commit que no está", "commits que no están")} en ninguna rama. Si lo mueves, será difícil recuperarlos. Para conservarlos, ábrelo y crea una rama.</>,
      confirm: "Mover igualmente",
      danger: true,
    });

  const addSubmodule = async () => {
    const v = await ui.prompt({
      title: "Añadir submódulo",
      message: "Otro repositorio dentro de este, fijado en un commit concreto.",
      fields: [
        { name: "url", label: "URL del repositorio", placeholder: "https://github.com/usuario/repo.git", mono: true },
        { name: "dest", label: "Carpeta (opcional: por defecto, el nombre del repositorio)", placeholder: "vendor/repo", mono: true },
        { name: "branch", label: "Rama que seguir (opcional)" },
      ],
      confirm: "Añadir",
    });
    if (!v?.url.trim()) return;
    const dest = v.dest.trim() || repoNameFromUrl(v.url);
    run(() => api.submoduleAdd(path, v.url.trim(), dest, v.branch.trim() || null), `Submódulo ${dest} añadido: haz un commit para guardarlo`, { label: "Descargando el submódulo…" });
  };

  const removeSubmodule = async (s: SubmoduleInfo) => {
    const ok = await ui.confirm({
      title: `¿Quitar el submódulo ${s.path}?`,
      message: (
        <>
          Se borra su carpeta y su entrada en <code>.gitmodules</code>. Queda preparado para tu próximo commit; su repositorio remoto no cambia.
          {s.dirty && <strong> Tiene cambios sin confirmar dentro, que se perderán.</strong>}
          {s.looseCommits > 0 && <strong> Tiene {plural(s.looseCommits, "commit", "commits")} sin rama.</strong>}
        </>
      ),
      confirm: "Quitar",
      danger: true,
    });
    // Forced only for what the message mentioned: git refuses if something else changed meanwhile.
    if (ok) run(() => api.submoduleRemove(path, s.path, s.dirty || s.state === "moved"), `Submódulo ${s.path} quitado: haz un commit para guardarlo`);
  };

  const submoduleMenu = (e: React.MouseEvent, s: SubmoduleInfo) => {
    const missing = submodules.filter((x) => x.state === "missing" && x.url);
    const changed = status?.unstaged.some((x) => x.path === s.path) ?? false;
    ui.menu(e, [
      s.state === "missing"
        ? { label: "Descargar", icon: "download", disabled: !s.url, onClick: () => downloadSubmodules([s.path]) }
        : { label: "Abrir en una pestaña", icon: "external-link", onClick: () => openSubmodule(s) },
      ...(missing.length > 1 ? [{ label: `Descargar los ${missing.length} que faltan`, onClick: () => downloadSubmodules(missing.map((x) => x.path)) }] : []),
      {
        label: "Ver cambios",
        disabled: !changed,
        onClick: () => {
          setSelected(WIP);
          setDiff({ source: "unstaged", file: s.path });
        },
      },
      "-",
      {
        label: "Volver al commit registrado",
        hint: s.recorded?.slice(0, 7),
        disabled: s.state !== "moved" || !s.url,
        onClick: async () => {
          if (await canLeave(s)) run(() => api.submoduleUpdate(path, [s.path]), `${s.path} vuelve a ${s.recorded?.slice(0, 7)}`, { label: "Actualizando submódulo…" });
        },
      },
      {
        label: "Actualizar a lo último de su remoto",
        disabled: !s.url || s.state === "conflicted",
        onClick: async () => {
          if (await canLeave(s)) run(() => api.submoduleLatest(path, s.path), `${s.path} está en lo último de su remoto`, { label: "Actualizando submódulo…" });
        },
      },
      "-",
      { label: "Mostrar en la carpeta", icon: "folder-open", onClick: () => revealFile(s.path) },
      { label: "Copiar ruta", icon: "copy", onClick: () => navigator.clipboard.writeText(s.path) },
      ...(s.url ? [{ label: "Copiar URL", onClick: () => navigator.clipboard.writeText(s.url!) }] : []),
      "-",
      { label: "Añadir otro submódulo…", icon: "plus", onClick: addSubmodule },
      { label: "Quitar…", icon: "trash-2", danger: true, disabled: s.state === "conflicted", onClick: () => removeSubmodule(s) },
    ]);
  };

  const deleteBranch = async (b: BranchInfo) => {
    const ok = await ui.confirm({ title: `¿Eliminar la rama ${b.name}?`, message: "Solo se borra la rama local.", confirm: "Eliminar", danger: true });
    if (!ok) return;
    try {
      await api.deleteBranch(path, b.name, false);
      ui.toast(`Rama ${b.name} eliminada`, "success", { actions: undoAction(await readUndo()) });
    } catch (e) {
      const msg = String(e);
      if (/not fully merged|no está fusionad/i.test(msg)) {
        const force = await ui.confirm({
          title: "La rama tiene commits sin fusionar",
          message: `${b.name} tiene commits que no están en ninguna otra rama. Podrás deshacerlo, y encontrarlos en Actividad si has estado en ella.`,
          confirm: "Eliminar igualmente",
          danger: true,
        });
        if (force) await run(() => api.deleteBranch(path, b.name, true), `Rama ${b.name} eliminada`);
        return;
      }
      ui.toast(`No se ha podido eliminar ${b.name}`, "error", errorToast(msg));
    }
    load();
  };

  const branchMenu = (e: React.MouseEvent, b: BranchInfo, remote: boolean): void => {
    const isHead = !remote && b.isHead;
    const items: MenuEntry[] = [
      { label: remote ? "Traer como rama local (checkout)" : "Checkout", icon: "square-check", hint: "doble clic", disabled: isHead, onClick: () => checkout(b.name, remote) },
      "-",
      { label: `Merge de ${b.name} en ${headName}`, icon: "git-merge", disabled: isHead || !info?.head, onClick: () => run(() => api.merge(path, b.name, false), "Merge hecho", { label: "Haciendo merge…" }) },
      { label: `Rebase de ${headName} sobre ${b.name}`, icon: "list", disabled: isHead || !info?.head, onClick: () => run(() => api.rebase(path, b.name), "Rebase hecho", { label: "Haciendo rebase…" }) },
      "-",
      { label: "Crear rama desde aquí…", icon: "git-branch", onClick: () => newBranch(b.name, b.name) },
    ];
    if (!remote) {
      items.push({
        label: "Renombrar…",
        onClick: async () => {
          const v = await ui.prompt({ title: "Renombrar rama", fields: [{ name: "name", label: "Nuevo nombre", value: b.name, mono: true, validate: badBranchName }], confirm: "Renombrar" });
          if (v?.name.trim() && v.name.trim() !== b.name) run(() => api.renameBranch(path, b.name, v.name.trim()), "Rama renombrada");
        },
      });
      if (isHead) items.push({ label: "Push", icon: "arrow-up-from-line", onClick: () => push(false) });
    }
    items.push("-", { label: "Copiar nombre", icon: "copy", onClick: () => navigator.clipboard.writeText(b.name) }, "-");
    if (remote) {
      items.push({
        label: "Eliminar del remoto…",
        icon: "trash-2",
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({ title: `¿Eliminar ${b.name} del remoto?`, message: "La rama se borrará en el servidor para todo el mundo.", confirm: "Eliminar", danger: true });
          if (ok) run(() => api.deleteRemoteBranch(path, b.name), `${b.name} eliminada del remoto`, { label: "Eliminando…" });
        },
      });
    } else {
      items.push({ label: "Eliminar…", icon: "trash-2", danger: true, disabled: isHead, onClick: () => deleteBranch(b) });
    }
    ui.menu(e, items);
  };

  const tagMenu = (e: React.MouseEvent, tag: string) => {
    const remote = info?.remotes.includes("origin") ? "origin" : info?.remotes[0];
    ui.menu(e, [
      { label: remote ? `Subir a ${remote}` : "Subir (no hay remotos)", disabled: !remote, onClick: () => remote && run(() => api.pushTag(path, remote, tag), `Etiqueta ${tag} subida`, { label: "Subiendo…" }) },
      { label: "Crear rama desde aquí…", icon: "git-branch", onClick: () => newBranch(`refs/tags/${tag}`, tag) },
      { label: "Copiar nombre", icon: "copy", onClick: () => navigator.clipboard.writeText(tag) },
      "-",
      {
        label: "Eliminar etiqueta…",
        icon: "trash-2",
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({ title: `¿Eliminar la etiqueta ${tag}?`, message: "Solo se borra en local.", confirm: "Eliminar", danger: true });
          if (ok) run(() => api.deleteTag(path, tag), `Etiqueta ${tag} eliminada`);
        },
      },
    ]);
  };

  const stashMenu = (e: React.MouseEvent, s: StashEntry) =>
    ui.menu(e, [
      { label: "Aplicar", icon: "archive-restore", onClick: () => run(() => api.stashAction(path, "apply", s.index), "Stash aplicado") },
      { label: "Aplicar y borrar (pop)", onClick: () => run(() => api.stashAction(path, "pop", s.index), "Stash aplicado y borrado") },
      "-",
      {
        label: "Borrar…",
        icon: "trash-2",
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({ title: "¿Borrar este stash?", message: s.message, confirm: "Borrar", danger: true });
          if (ok) run(() => api.stashAction(path, "drop", s.index), "Stash borrado");
        },
      },
    ]);

  const addRemote = async () => {
    const v = await ui.prompt({
      title: "Añadir remoto",
      fields: [
        { name: "name", label: "Nombre", value: info?.remotes.length ? "" : "origin" },
        { name: "url", label: "URL", placeholder: "https://github.com/usuario/repo.git", mono: true },
      ],
      confirm: "Añadir",
    });
    if (v?.name.trim() && v.url.trim()) run(() => api.addRemote(path, v.name.trim(), v.url.trim()), "Remoto añadido");
  };

  const remoteMenu = (e: React.MouseEvent, remote: string) =>
    ui.menu(e, [
      { label: "Fetch", icon: "rotate-cw", onClick: () => doFetch() },
      { label: "Añadir otro remoto…", icon: "plus", onClick: addRemote },
      "-",
      {
        label: `Quitar ${remote}…`,
        icon: "trash-2",
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({ title: `¿Quitar el remoto ${remote}?`, message: "Se quita de este repositorio; el servidor no cambia.", confirm: "Quitar", danger: true });
          if (ok) run(() => api.removeRemote(path, remote), "Remoto quitado");
        },
      },
    ]);

  const webUrl = (sha: string) => {
    if (!info) return null;
    const i = Math.max(0, info.remotes.indexOf("origin"));
    return info.remoteUrls[i] ? commitWebUrl(info.remoteUrls[i], sha) : null;
  };

  const commitMenu = (e: MenuPoint, c: { id: string; summary: string; parents?: string[] }) => {
    const short = c.id.slice(0, 7);
    const isHead = c.id === info?.headTarget;
    const parents = c.parents ?? log?.commits.find((x) => x.id === c.id)?.parents ?? [];
    const url = webUrl(c.id);
    const host = url ? new URL(url).hostname.replace(/^www\./, "") : "";
    ui.menu(e, [
      { label: "Checkout de este commit", icon: "square-check", hint: "HEAD separado", disabled: isHead, onClick: () => run(() => api.checkoutCommit(path, c.id), `HEAD en ${short}`, { label: "Cambiando…" }) },
      { label: "Crear rama aquí…", icon: "git-branch", onClick: () => newBranch(c.id, short) },
      { label: "Crear etiqueta aquí…", icon: "tag", onClick: () => newTag(c.id) },
      "-",
      ...(isHead
        ? [
            {
              label: "Deshacer este commit",
              icon: "undo-2" as const,
              hint: "conserva los cambios",
              disabled: parents.length !== 1,
              onClick: () => run(() => api.reset(path, "HEAD~1", "soft"), "Commit deshecho: sus cambios siguen preparados"),
            },
          ]
        : []),
      { label: `Cherry-pick en ${headName}`, icon: "git-commit", disabled: isHead, onClick: () => run(() => api.cherryPick(path, c.id), "Cherry-pick hecho", { label: "Haciendo cherry-pick…" }) },
      { label: "Revertir este commit", icon: "undo-2", onClick: () => run(() => api.revert(path, c.id), "Commit revertido", { label: "Revirtiendo…" }) },
      { label: "Rebase interactivo desde aquí…", icon: "list", hint: "reordena, edita, fusiona", disabled: isHead || !info?.head, onClick: () => setRebaseBase({ sha: c.id, label: short }) },
      "-",
      { heading: `Reset de ${headName} aquí` },
      { label: "Soft", hint: "conserva los cambios preparados", disabled: isHead, onClick: () => run(() => api.reset(path, c.id, "soft"), `Reset a ${short}`) },
      { label: "Mixed", hint: "conserva los cambios sin preparar", disabled: isHead, onClick: () => run(() => api.reset(path, c.id, "mixed"), `Reset a ${short}`) },
      {
        label: "Hard…",
        hint: "descarta los cambios",
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({
            title: "¿Reset hard?",
            message: `${headName} apuntará a ${short} y se perderán los cambios sin confirmar. Los commits posteriores quedarán fuera de la rama.`,
            confirm: "Hacer reset hard",
            danger: true,
          });
          if (ok) run(() => api.reset(path, c.id, "hard"), `Reset a ${short}`);
        },
      },
      "-",
      ...(url ? [{ label: `Abrir en ${host}`, icon: "external-link" as const, onClick: () => openUrl(url) }] : []),
      { label: "Copiar SHA", icon: "copy", onClick: () => navigator.clipboard.writeText(c.id) },
      { label: "Copiar mensaje", onClick: () => navigator.clipboard.writeText(c.summary) },
    ]);
  };

  const fileMenu = (e: React.MouseEvent, file: string, submodule: boolean, extra: MenuEntry[] = []) =>
    ui.menu(e, [
      ...extra,
      { label: "Historial del archivo", onClick: () => openFileView(file, "history") },
      { label: "Blame", hint: "quién cambió cada línea", disabled: submodule, onClick: () => openFileView(file, "blame") },
      { label: "Mostrar en la carpeta", icon: "folder-open", onClick: () => revealFile(file) },
      { label: "Copiar ruta", icon: "copy", onClick: () => navigator.clipboard.writeText(file) },
    ]);

  const openFileView = (file: string, tab: FileTab) => {
    setDiff(null);
    setActivity(false);
    setFileView({ file, tab });
  };

  const revealFile = (file: string) => {
    if (!info) return;
    revealItemInDir(`${info.path}/${file}`).catch((e) => ui.toast("No se ha podido abrir la carpeta", "error", errorToast(e)));
  };

  const refMenu = (e: React.MouseEvent, r: RefLabel) => {
    if (r.kind === "tag") return tagMenu(e, r.name);
    const list = r.kind === "remote" ? info?.remoteBranches : info?.localBranches;
    const b = list?.find((x) => x.name === r.name);
    if (b) branchMenu(e, b, r.kind === "remote");
  };

  const wipMenu = (e: React.MouseEvent) =>
    ui.menu(e, [
      { label: "Preparar todo", icon: "plus", onClick: () => run(() => api.stageAll(path)) },
      { label: "Guardar en un stash…", icon: "archive", onClick: stash },
      "-",
      {
        label: "Descartar todos los cambios…",
        icon: "undo-2",
        danger: true,
        onClick: () => discard(status?.unstaged.filter((x) => !x.submodule?.foreign) ?? []),
      },
    ]);

  const activate = (c: CommitRow) => {
    const local = c.refs.find((r) => r.kind === "local");
    const remote = c.refs.find((r) => r.kind === "remote");
    if (local) checkout(local.name, false);
    else if (remote && !c.refs.some((r) => r.kind === "head")) checkout(remote.name, true);
  };

  const push = async (force: boolean) => {
    if (force) {
      const ok = await ui.confirm({
        title: "¿Push forzado?",
        message: "Se reescribirá la rama remota con la tuya. Usa --force-with-lease: falla si alguien subió cambios que no tienes.",
        confirm: "Push forzado",
        danger: true,
      });
      if (!ok) return;
    }
    doPush(force);
  };

  const lanes = useMemo(() => new Map(log?.commits.map((c) => [c.id, c.graph.color])), [log]);
  const ready = info !== null && log !== null && status !== null;

  const toolbar = (
    <Toolbar
      ready={ready}
      busy={busy}
      head={head}
      hasRemote={hasRemotes}
      onBranch={!!info?.head}
      unborn={status?.unborn ?? false}
      changes={wipFiles}
      stashes={stashes.length}
      pullMode={pullMode}
      onPullMode={setPullMode}
      onFetch={doFetch}
      onPull={() => doPull()}
      onPush={push}
      onNewBranch={() => newBranch(null, headName)}
      onStash={stash}
      onPop={() => run(() => api.stashAction(path, "pop", 0), "Stash aplicado")}
      undo={undoInfo}
      onUndo={() => undoInfo && undo(undoInfo)}
      onActivity={() => {
        setDiff(null);
        setFileView(null);
        setActivity(true);
      }}
      onRefresh={() => run(async () => {}, undefined, { label: "Actualizando…" })}
      searchRef={searchRef}
      query={query}
      onQuery={setQuery}
      matches={matches && matches.length}
      matchIndex={matchIndex}
      onJump={jumpMatch}
    />
  );

  // --- Render --------------------------------------------------------------
  const layout = { "--side": `${sideWidth}px`, "--panel": `${panelWidth}px` } as CSSProperties;
  const columns = (
    <div className="history-head">
      <span className="col-graph">Mensaje</span>
      <span className="col-author">Autor</span>
      <span className="col-time">Fecha</span>
      <span className="col-sha">SHA</span>
    </div>
  );

  if (!ready) {
    const failed = error !== null;
    return (
      <div className="repo-wrap">
        {toolbar}
        {failed ? (
          <ErrorState title="No se ha podido abrir el repositorio" message={error} onRetry={() => load()} />
        ) : (
          <div className="repo-view" style={layout} role="status" aria-label="Leyendo el repositorio…">
            <SidebarSkeleton />
            <span />
            <main className="history">
              {columns}
              <div className="skeleton-rows">
                {Array.from({ length: 24 }, (_, i) => (
                  <div key={i} className="skeleton-row">
                    <Skeleton width={12} round style={{ marginLeft: i % 5 === 2 ? 22 : 0 }} />
                    <Skeleton width={[240, 300, 200, 340, 260, 220][i % 6]} height={11} />
                    <span className="spacer" />
                    <span className="col-author"><Skeleton width={110} height={11} /></span>
                    <span className="col-time"><Skeleton width={70} height={11} /></span>
                    <span className="col-sha"><Skeleton width={52} height={11} /></span>
                  </div>
                ))}
              </div>
            </main>
            <span />
            <aside className="panel"><PanelSkeleton /></aside>
          </div>
        )}
      </div>
    );
  }

  const empty = log.commits.length === 0;
  const canOpen = (file: string) =>
    submodules.some((s) => s.path === file && s.state !== "missing") || status.unstaged.some((e) => e.path === file && e.submodule?.foreign);

  return (
    <div className="repo-wrap">
      {toolbar}

      {status.state !== "clean" && (
        <div className="state-banner" role="status">
          <Icon name="triangle-alert" />
          <strong>{STATE_TEXT[status.state] ?? status.state}</strong>
          <span>
            {status.conflicted.length > 0
              ? `${plural(status.conflicted.length, "archivo", "archivos")} en conflicto. Resuélvelos en Cambios sin confirmar.`
              : "Sin conflictos: puedes continuar."}
          </span>
          <span className="spacer" />
          {(status.state === "rebase" || status.state === "cherry-pick") && (
            <Button small onClick={() => run(() => api.sequence(path, "skip"), "Commit saltado")}>Saltar commit</Button>
          )}
          <Button small onClick={() => run(() => api.sequence(path, "abort"), "Operación cancelada")}>Abortar</Button>
          <Button small variant="primary" disabled={status.conflicted.length > 0} onClick={() => run(() => api.sequence(path, "continue"), "Operación completada")}>
            Continuar
          </Button>
        </div>
      )}

      <div className="repo-view" style={layout}>
        <Sidebar
          info={info}
          stashes={stashes}
          submodules={submodules}
          conflicts={status.conflicted.length}
          laneOf={(id) => lanes.get(id)}
          onPick={pick}
          onCheckout={checkout}
          onBranchMenu={branchMenu}
          onTagMenu={tagMenu}
          onStashMenu={stashMenu}
          onRemoteMenu={remoteMenu}
          onNewBranch={() => newBranch(null, headName)}
          onAddRemote={addRemote}
          onStash={stash}
          onSubmoduleOpen={openSubmodule}
          onSubmoduleMenu={submoduleMenu}
          onAddSubmodule={addSubmodule}
        />
        <Resizer value={sideWidth} onChange={setSideWidth} min={180} max={420} />
        <main className="history">
          {diff ? (
            <DiffView
              repo={info.path}
              target={diff}
              state={status.state}
              version={version}
              onClose={() => setDiff(null)}
              onApply={async (picks, action, lines) => {
                const what = lines === null ? "este bloque" : lines === 1 ? "esta línea" : `estas ${lines} líneas`;
                const discarding = action === "discard";
                if (discarding && !(await ui.confirm({ title: `¿Descartar ${what}?`, message: (await api.canRestore(path, [diff.file]).catch(() => false)) ? "Podrás deshacerlo mientras no cierres GitOpen." : <strong>No se puede deshacer.</strong>, confirm: "Descartar", danger: true }))) return;
                run(() => api.applyLines(path, diff.file, picks, action), discarding ? "Cambios descartados" : undefined);
              }}
              onFileView={(tab) => openFileView(diff.file, tab)}
              onReveal={() => revealFile(diff.file)}
              onOpenSubmodule={canOpen(diff.file) ? () => onOpenRepo(`${info.path}/${diff.file}`) : undefined}
              onFileAction={(action) => {
                if (action === "ours" || action === "theirs") run(() => api.resolve(path, diff.file, action), "Conflicto resuelto").then(() => setDiff(null));
                if (action === "stage") run(() => api.stage(path, [diff.file])).then(() => setDiff({ ...diff, source: "staged" }));
                if (action === "unstage") run(() => api.unstage(path, [diff.file])).then(() => setDiff({ ...diff, source: "unstaged" }));
                if (action === "discard") discard(status.unstaged.filter((e) => e.path === diff.file)).then((done) => done && setDiff(null));
              }}
            />
          ) : fileView ? (
            <FileView
              repo={info.path}
              file={fileView.file}
              tab={fileView.tab}
              version={version}
              onTab={(tab) => setFileView({ ...fileView, tab })}
              onClose={() => setFileView(null)}
              onOpenCommit={(c) => {
                setSelected(c.id);
                setDiff({ source: "commit", file: fileView.file, commit: c.id });
              }}
              onPickCommit={(id) => {
                setFileView(null);
                pick(id);
              }}
            />
          ) : activity ? (
            <ActivityView
              repo={info.path}
              version={version}
              onClose={() => setActivity(false)}
              onPick={(id) => {
                setActivity(false);
                pick(id);
              }}
              onBranchHere={(e) => newBranch(e.id, e.shortId)}
              onReturn={async (e) => {
                const ok = await ui.confirm({
                  title: `¿Volver a ${e.shortId}?`,
                  message: <>{headName} apuntará a <code>{e.summary}</code>. Tus cambios sin confirmar se conservan; si chocan, no se toca nada. Podrás deshacerlo.</>,
                  confirm: "Volver a este punto",
                });
                if (ok) run(() => api.reset(path, e.id, "keep"), `${headName} vuelve a ${e.shortId}`);
              }}
            />
          ) : empty && wipFiles === 0 ? (
            <EmptyState
              title="Todavía no hay commits"
              art={
                <svg width="220" height="70" viewBox="0 0 220 70" fill="none" strokeLinecap="round" aria-hidden="true">
                  <path d="M20 35H200" stroke="var(--line2)" strokeWidth="5" strokeDasharray="2 12" />
                  <circle cx="110" cy="35" r="15" fill="var(--bg)" stroke="var(--acc)" strokeWidth="5" />
                  <path d="M110 28v14M103 35h14" stroke="var(--acc)" strokeWidth="2.6" />
                </svg>
              }
            >
              Crea o copia archivos en la carpeta del repositorio. Aparecerán en Cambios sin confirmar y podrás hacer el primer commit.
            </EmptyState>
          ) : (
            <>
              {columns}
              <CommitGraph
                commits={log.commits}
                headTarget={info.headTarget}
                headName={info.head}
                fresh={fresh}
                wip={wipFiles > 0 ? { files: wipFiles, conflicts: status.conflicted.length } : null}
                selected={selected}
                onSelect={select}
                reveal={reveal}
                matches={matchSet}
                onCommitMenu={commitMenu}
                onRefMenu={(e, r) => refMenu(e, r)}
                onWipMenu={wipMenu}
                onActivate={activate}
                key={path}
              />
              {log.truncated && <div className="history-foot">Se muestran los {log.commits.length.toLocaleString("es")} commits más recientes.</div>}
            </>
          )}
        </main>
        <Resizer value={panelWidth} onChange={setPanelWidth} min={280} max={640} invert />
        {(selected === WIP && wipFiles > 0) || empty ? (
          <WorkingPanel repo={info.path} status={status} submodules={submodules} openDiff={diff} onOpenFile={setDiff} run={run} onFileView={openFileView} onDiscard={discard} />
        ) : selected && selected !== WIP ? (
          <CommitPanel
            repo={info.path}
            id={selected}
            onPick={pick}
            activeFile={diff?.source === "commit" ? diff.file : null}
            onOpenFile={(file) => setDiff({ source: "commit", file, commit: selected })}
            onFileMenu={(e, f) => fileMenu(e, f.path, f.submodule, [{ label: "Ver cambios", onClick: () => setDiff({ source: "commit", file: f.path, commit: selected }) }, "-"])}
            onMenu={(e) => {
              const c = log.commits.find((x) => x.id === selected);
              commitMenu(below(e.currentTarget, "right"), c ?? { id: selected, summary: "" });
            }}
          />
        ) : (
          <aside className="panel">
            <EmptyState
              art={
                <svg width="120" height="44" viewBox="0 0 120 44" fill="var(--bg2)" strokeWidth="4" strokeLinecap="round" aria-hidden="true">
                  <path d="M10 22H110" stroke="var(--line2)" />
                  <circle cx="34" cy="22" r="8" stroke="var(--line2)" />
                  <circle cx="86" cy="22" r="8" stroke="var(--acc)" />
                </svg>
              }
              action={wipFiles > 0 && <Button variant="primary" onClick={() => select(WIP)}>Ver cambios y hacer commit</Button>}
            >
              {wipFiles > 0 ? `Tienes ${plural(wipFiles, "archivo cambiado", "archivos cambiados")}.` : "Elige un commit para ver sus cambios."}
            </EmptyState>
          </aside>
        )}
      </div>
      {rebaseBase && (
        <RebaseDialog
          repo={info.path}
          base={rebaseBase.sha}
          baseLabel={rebaseBase.label}
          onClose={() => setRebaseBase(null)}
          onDone={(ok, message, follow) => {
            setRebaseBase(null);
            if (ok) ui.toast(message, "success");
            else ui.toast("El rebase no ha terminado", "error", errorToast(message));
            if (follow) noteSubmodules(follow);
            load();
          }}
        />
      )}
    </div>
  );
}
