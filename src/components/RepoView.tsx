import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { api, BranchInfo, commitWebUrl, CommitLog, CommitRow, PullMode, RefLabel, RepoInfo, StashEntry, StatusEntry, SubmoduleFollow, SubmoduleInfo, WorkingStatus } from "../api";
import { isReading, readRepo } from "../readRepo";
import { CommitGraph, WIP } from "./CommitGraph";
import { repoNameFromUrl } from "./CloneDialog";
import { CommitPanel } from "./CommitPanel";
import { DiffTarget, DiffView } from "./DiffView";
import { FileTab, FileView } from "./FileView";
import { RebaseDialog } from "./RebaseDialog";
import { Sidebar } from "./Sidebar";
import { MenuEntry, Resizer, Spinner, useStored, useUI } from "./ui";
import { WorkingPanel } from "./WorkingPanel";

const STATE_TEXT: Record<string, string> = {
  merge: "Merge en curso",
  rebase: "Rebase en curso",
  "cherry-pick": "Cherry-pick en curso",
  revert: "Revert en curso",
  bisect: "Bisect en curso",
  apply: "Aplicando parches",
};

const PULL_LABEL: Record<PullMode, string> = {
  ff: "Solo avance rápido (fast-forward)",
  merge: "Con merge",
  rebase: "Con rebase",
};

const isFollow = (v: unknown): v is SubmoduleFollow => typeof v === "object" && v !== null && "warnings" in v && "updated" in v;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

interface Props {
  path: string;
  onLoaded: (info: RepoInfo) => void;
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
  const [rebaseBase, setRebaseBase] = useState<{ sha: string; label: string } | null>(null);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const [pullMode, setPullMode] = useStored<PullMode>("gitopen.pullMode", "ff");
  const [sideWidth, setSideWidth] = useStored("gitopen.sideWidth", 240);
  const [panelWidth, setPanelWidth] = useStored("gitopen.panelWidth", 360);
  const searchRef = useRef<HTMLInputElement>(null);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const statusKey = useRef("");

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async (fresh = true) => {
    try {
      const [i, l, s, st, subs] = await readRepo(path, fresh);
      // The tab was closed while reading: don't bring it back.
      if (!mounted.current) return;
      setInfo(i);
      setLog(l);
      setStatus(s);
      statusKey.current = JSON.stringify(s);
      setStashes(st);
      setSubmodules(subs);
      setError(null);
      setVersion((v) => v + 1);
      onLoadedRef.current(i);
    } catch (e) {
      if (mounted.current) setError(String(e));
    }
  }, [path]);

  useEffect(() => {
    load(false);
  }, [load]);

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
      try {
        await api.fetch(path);
        load();
      } catch {
        /* try again next time */
      }
    }, 30_000);
    return () => clearInterval(timer);
  }, [hasRemotes, path, load]);

  /** Say which submodules moved with the repository, and which could not. */
  const noteSubmodules = useCallback(
    ({ updated, warnings }: SubmoduleFollow) => {
      if (updated.length === 1) ui.toast(`Submódulo ${updated[0]} actualizado`);
      if (updated.length > 1) ui.toast(`${updated.length} submódulos actualizados`);
      if (warnings.length > 0) ui.toast(warnings.join("\n\n"), "warn");
    },
    [ui],
  );

  /** Run a Git action: busy state, a toast on failure (or success), then reload. */
  const run = useCallback(
    async (fn: () => Promise<unknown>, success?: string, label = "Trabajando…") => {
      setBusy(label);
      try {
        const result = await fn();
        if (success) ui.toast(success, "success");
        if (isFollow(result)) noteSubmodules(result);
        return true;
      } catch (e) {
        ui.toast(String(e), "error");
        return false;
      } finally {
        setBusy(null);
        await load();
      }
    },
    [ui, load, noteSubmodules],
  );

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
  const head = info?.localBranches.find((b) => b.isHead) ?? null;
  const headName = info?.head ?? "HEAD";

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
    const next = (matchIndex + dir + matches.length) % matches.length;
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
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // --- Actions -------------------------------------------------------------
  const newBranch = async (start: string | null, startLabel: string) => {
    const v = await ui.prompt({
      title: "Nueva rama",
      message: <>Desde <code>{startLabel}</code></>,
      fields: [
        { name: "name", label: "Nombre", placeholder: "feature/mi-cambio" },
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
        { name: "name", label: "Nombre", placeholder: "v1.0.0" },
        { name: "message", label: "Mensaje (opcional: crea una etiqueta anotada)", multiline: true },
      ],
      confirm: "Crear etiqueta",
    });
    if (!v?.name.trim()) return;
    run(() => api.createTag(path, v.name.trim(), sha, v.message || null), `Etiqueta ${v.name.trim()} creada`);
  };

  const checkout = (branch: string, remote: boolean) =>
    run(() => api.checkout(path, branch, remote), `Ahora estás en ${remote ? branch.split("/").slice(1).join("/") : branch}`, "Cambiando de rama…");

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
          No se puede deshacer.
        </>
      ),
      confirm: "Descartar",
      danger: true,
    });
    return ok && run(() => api.discard(path, entries.map((e) => e.path)), "Cambios descartados");
  };

  // --- Submodules ----------------------------------------------------------
  const downloadSubmodules = (files: string[]) =>
    run(() => api.submoduleUpdate(path, files), files.length === 1 ? `Submódulo ${files[0]} descargado` : "Submódulos descargados", "Descargando submódulos…");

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
        { name: "url", label: "URL del repositorio", placeholder: "https://github.com/usuario/repo.git" },
        { name: "dest", label: "Carpeta (opcional: por defecto, el nombre del repositorio)", placeholder: "vendor/repo" },
        { name: "branch", label: "Rama que seguir (opcional)" },
      ],
      confirm: "Añadir",
    });
    if (!v?.url.trim()) return;
    const dest = v.dest.trim() || repoNameFromUrl(v.url);
    run(() => api.submoduleAdd(path, v.url.trim(), dest, v.branch.trim() || null), `Submódulo ${dest} añadido: haz un commit para guardarlo`, "Descargando el submódulo…");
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
        ? { label: "Descargar", disabled: !s.url, onClick: () => downloadSubmodules([s.path]) }
        : { label: "Abrir en una pestaña", onClick: () => openSubmodule(s) },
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
          if (await canLeave(s)) run(() => api.submoduleUpdate(path, [s.path]), `${s.path} vuelve a ${s.recorded?.slice(0, 7)}`, "Actualizando submódulo…");
        },
      },
      {
        label: "Actualizar a lo último de su remoto",
        disabled: !s.url || s.state === "conflicted",
        onClick: async () => {
          if (await canLeave(s)) run(() => api.submoduleLatest(path, s.path), `${s.path} está en lo último de su remoto`, "Actualizando submódulo…");
        },
      },
      "-",
      { label: "Mostrar en la carpeta", onClick: () => revealFile(s.path) },
      { label: "Copiar ruta", onClick: () => navigator.clipboard.writeText(s.path) },
      ...(s.url ? [{ label: "Copiar URL", onClick: () => navigator.clipboard.writeText(s.url!) }] : []),
      "-",
      { label: "Añadir otro submódulo…", onClick: addSubmodule },
      { label: "Quitar…", danger: true, disabled: s.state === "conflicted", onClick: () => removeSubmodule(s) },
    ]);
  };

  const deleteBranch = async (b: BranchInfo) => {
    const ok = await ui.confirm({ title: `¿Eliminar la rama ${b.name}?`, message: "Solo se borra la rama local.", confirm: "Eliminar", danger: true });
    if (!ok) return;
    try {
      await api.deleteBranch(path, b.name, false);
      ui.toast(`Rama ${b.name} eliminada`, "success");
    } catch (e) {
      const msg = String(e);
      if (/not fully merged|no está fusionad/i.test(msg)) {
        const force = await ui.confirm({
          title: "La rama tiene commits sin fusionar",
          message: `Si eliminas ${b.name}, sus commits que no están en otra rama se perderán.`,
          confirm: "Eliminar igualmente",
          danger: true,
        });
        if (force) await run(() => api.deleteBranch(path, b.name, true), `Rama ${b.name} eliminada`);
        return;
      }
      ui.toast(msg, "error");
    }
    load();
  };

  const branchMenu = (e: React.MouseEvent, b: BranchInfo, remote: boolean): void => {
    const isHead = !remote && b.isHead;
    const items: MenuEntry[] = [
      { label: remote ? "Traer como rama local (checkout)" : "Checkout", disabled: isHead, onClick: () => checkout(b.name, remote) },
      "-",
      { label: `Merge de ${b.name} en ${headName}`, disabled: isHead || !info?.head, onClick: () => run(() => api.merge(path, b.name, false), "Merge hecho", "Haciendo merge…") },
      { label: `Rebase de ${headName} sobre ${b.name}`, disabled: isHead || !info?.head, onClick: () => run(() => api.rebase(path, b.name), "Rebase hecho", "Haciendo rebase…") },
      "-",
      { label: "Crear rama desde aquí…", onClick: () => newBranch(b.name, b.name) },
    ];
    if (!remote) {
      items.push({
        label: "Renombrar…",
        onClick: async () => {
          const v = await ui.prompt({ title: "Renombrar rama", fields: [{ name: "name", label: "Nuevo nombre", value: b.name }], confirm: "Renombrar" });
          if (v?.name.trim() && v.name.trim() !== b.name) run(() => api.renameBranch(path, b.name, v.name.trim()), "Rama renombrada");
        },
      });
      if (isHead) items.push({ label: "Push", onClick: () => push(false) });
    }
    items.push("-", { label: "Copiar nombre", onClick: () => navigator.clipboard.writeText(b.name) }, "-");
    if (remote) {
      items.push({
        label: "Eliminar del remoto…",
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({ title: `¿Eliminar ${b.name} del remoto?`, message: "La rama se borrará en el servidor para todo el mundo.", confirm: "Eliminar", danger: true });
          if (ok) run(() => api.deleteRemoteBranch(path, b.name), `${b.name} eliminada del remoto`, "Eliminando…");
        },
      });
    } else {
      items.push({ label: "Eliminar…", danger: true, disabled: isHead, onClick: () => deleteBranch(b) });
    }
    ui.menu(e, items);
  };

  const tagMenu = (e: React.MouseEvent, tag: string) => {
    const remote = info?.remotes.includes("origin") ? "origin" : info?.remotes[0];
    ui.menu(e, [
      { label: remote ? `Subir a ${remote}` : "Subir (no hay remotos)", disabled: !remote, onClick: () => remote && run(() => api.pushTag(path, remote, tag), `Etiqueta ${tag} subida`, "Subiendo…") },
      { label: "Crear rama desde aquí…", onClick: () => newBranch(`refs/tags/${tag}`, tag) },
      { label: "Copiar nombre", onClick: () => navigator.clipboard.writeText(tag) },
      "-",
      {
        label: "Eliminar etiqueta…",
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
      { label: "Aplicar", onClick: () => run(() => api.stashAction(path, "apply", s.index), "Stash aplicado") },
      { label: "Aplicar y borrar (pop)", onClick: () => run(() => api.stashAction(path, "pop", s.index), "Stash aplicado y borrado") },
      "-",
      {
        label: "Borrar…",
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
        { name: "url", label: "URL", placeholder: "https://github.com/usuario/repo.git" },
      ],
      confirm: "Añadir",
    });
    if (v?.name.trim() && v.url.trim()) run(() => api.addRemote(path, v.name.trim(), v.url.trim()), "Remoto añadido");
  };

  const remoteMenu = (e: React.MouseEvent, remote: string) =>
    ui.menu(e, [
      { label: "Fetch", onClick: () => run(() => api.fetch(path), "Fetch hecho", "Haciendo fetch…") },
      { label: "Añadir otro remoto…", onClick: addRemote },
      "-",
      {
        label: `Quitar ${remote}…`,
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

  const commitMenu = (e: React.MouseEvent | { clientX: number; clientY: number }, c: { id: string; summary: string; parents?: string[] }) => {
    const short = c.id.slice(0, 7);
    const isHead = c.id === info?.headTarget;
    const parents = c.parents ?? log?.commits.find((x) => x.id === c.id)?.parents ?? [];
    const url = webUrl(c.id);
    const host = url ? new URL(url).hostname.replace(/^www\./, "") : "";
    ui.menu(e as React.MouseEvent, [
      { label: "Checkout de este commit", hint: "HEAD separado", disabled: isHead, onClick: () => run(() => api.checkoutCommit(path, c.id), `HEAD en ${short}`, "Cambiando…") },
      { label: "Crear rama aquí…", onClick: () => newBranch(c.id, short) },
      { label: "Crear etiqueta aquí…", onClick: () => newTag(c.id) },
      "-",
      ...(isHead
        ? [
            {
              label: "Deshacer este commit",
              hint: "conserva los cambios",
              disabled: parents.length !== 1,
              onClick: () => run(() => api.reset(path, "HEAD~1", "soft"), "Commit deshecho: sus cambios siguen preparados"),
            },
          ]
        : []),
      { label: `Cherry-pick en ${headName}`, disabled: isHead, onClick: () => run(() => api.cherryPick(path, c.id), "Cherry-pick hecho", "Haciendo cherry-pick…") },
      { label: "Revertir este commit", onClick: () => run(() => api.revert(path, c.id), "Commit revertido", "Revirtiendo…") },
      { label: "Rebase interactivo desde aquí…", hint: "reordena, edita, fusiona", disabled: isHead || !info?.head, onClick: () => setRebaseBase({ sha: c.id, label: short }) },
      "-",
      { label: `Reset de ${headName} aquí: soft`, hint: "conserva todo preparado", disabled: isHead, onClick: () => run(() => api.reset(path, c.id, "soft"), `Reset a ${short}`) },
      { label: `Reset de ${headName} aquí: mixed`, hint: "conserva los cambios", disabled: isHead, onClick: () => run(() => api.reset(path, c.id, "mixed"), `Reset a ${short}`) },
      {
        label: `Reset de ${headName} aquí: hard…`,
        hint: "borra los cambios",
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
      ...(url ? [{ label: `Abrir en ${host}`, onClick: () => openUrl(url) }] : []),
      { label: "Copiar SHA", onClick: () => navigator.clipboard.writeText(c.id) },
      { label: "Copiar mensaje", onClick: () => navigator.clipboard.writeText(c.summary) },
    ]);
  };

  const fileMenu = (e: React.MouseEvent, file: string, submodule: boolean, extra: MenuEntry[] = []) =>
    ui.menu(e, [
      ...extra,
      { label: "Historial del archivo", onClick: () => openFileView(file, "history") },
      { label: "Blame", hint: "quién cambió cada línea", disabled: submodule, onClick: () => openFileView(file, "blame") },
      { label: "Mostrar en la carpeta", onClick: () => revealFile(file) },
      { label: "Copiar ruta", onClick: () => navigator.clipboard.writeText(file) },
    ]);

  const openFileView = (file: string, tab: FileTab) => {
    setDiff(null);
    setFileView({ file, tab });
  };

  const revealFile = (file: string) => {
    if (!info) return;
    revealItemInDir(`${info.path}/${file}`).catch((e) => ui.toast(String(e), "error"));
  };

  const refMenu = (e: React.MouseEvent, r: RefLabel) => {
    if (r.kind === "tag") return tagMenu(e, r.name);
    const list = r.kind === "remote" ? info?.remoteBranches : info?.localBranches;
    const b = list?.find((x) => x.name === r.name);
    if (b) branchMenu(e, b, r.kind === "remote");
  };

  const wipMenu = (e: React.MouseEvent) =>
    ui.menu(e, [
      { label: "Preparar todo", onClick: () => run(() => api.stageAll(path)) },
      { label: "Guardar en un stash…", onClick: stash },
      "-",
      {
        label: "Descartar todos los cambios…",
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
    run(() => api.push(path, force), "Push hecho", "Haciendo push…");
  };

  // --- Render --------------------------------------------------------------
  if (error && !info) {
    return (
      <div className="center">
        <div className="error">{error}</div>
        <button className="btn" onClick={() => load()}>Reintentar</button>
      </div>
    );
  }
  if (!info || !log || !status) return <div className="center muted"><Spinner /> Leyendo el repositorio…</div>;

  const hasRemote = info.remotes.length > 0;
  const canOpen = (file: string) =>
    submodules.some((s) => s.path === file && s.state !== "missing") || status.unstaged.some((e) => e.path === file && e.submodule?.foreign);

  return (
    <div className="repo-wrap">
      <div className="toolbar">
        <div className="tool-group">
          <button className="tool" onClick={() => run(() => api.fetch(path), "Fetch hecho", "Haciendo fetch…")} disabled={!!busy || !hasRemote} title="Traer cambios de todos los remotos">
            <span className="tool-icon">⟳</span>Fetch
          </button>
          <div className="split">
            <button className="tool" onClick={() => run(() => api.pull(path, pullMode), "Pull hecho", "Haciendo pull…")} disabled={!!busy || !head?.upstream} title={head?.upstream ? `Pull (${PULL_LABEL[pullMode].toLowerCase()})` : "La rama no sigue a ninguna rama remota"}>
              <span className="tool-icon">↓</span>Pull{head && head.behind > 0 && <span className="tool-badge">{head.behind}</span>}
            </button>
            <button
              className="tool caret"
              disabled={!!busy}
              aria-label="Opciones de pull"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                ui.menu({ clientX: r.left, clientY: r.bottom + 4 }, (Object.keys(PULL_LABEL) as PullMode[]).map((m) => ({ label: `${m === pullMode ? "✓ " : "   "}${PULL_LABEL[m]}`, onClick: () => setPullMode(m) })));
              }}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
          </div>
          <div className="split">
            <button className="tool" onClick={() => push(false)} disabled={!!busy || !hasRemote || !info.head} title={head?.upstream ? `Push a ${head.upstream}` : "Push (crea la rama en el remoto)"}>
              <span className="tool-icon">↑</span>Push{head && head.ahead > 0 && <span className="tool-badge">{head.ahead}</span>}
            </button>
            <button
              className="tool caret"
              disabled={!!busy || !hasRemote || !info.head}
              aria-label="Opciones de push"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                ui.menu({ clientX: r.left, clientY: r.bottom + 4 }, [
                  { label: "Push", onClick: () => push(false) },
                  { label: "Push forzado (with lease)…", danger: true, onClick: () => push(true) },
                ]);
              }}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
          </div>
        </div>
        <div className="tool-group">
          <button className="tool" onClick={() => newBranch(null, headName)} disabled={!!busy || status.unborn} title="Nueva rama desde HEAD">
            <span className="tool-icon">⎇</span>Rama
          </button>
          <button className="tool" onClick={stash} disabled={!!busy || wipFiles === 0} title="Guardar los cambios en un stash">
            <span className="tool-icon">▤</span>Stash
          </button>
          <button className="tool" onClick={() => run(() => api.stashAction(path, "pop", 0), "Stash aplicado")} disabled={!!busy || stashes.length === 0} title="Aplicar y borrar el último stash">
            <span className="tool-icon">▥</span>Pop
          </button>
        </div>
        {busy && (
          <span className="tool-busy">
            <Spinner /> {busy}
          </span>
        )}
        <span className="spacer" />
        <div className="search">
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") jumpMatch(e.shiftKey ? -1 : 1);
              if (e.key === "Escape") setQuery("");
            }}
            placeholder="Buscar commits  ⌘F"
            spellCheck={false}
          />
          {matches && (
            <span className="search-count">
              {matches.length ? `${Math.max(matchIndex, 0) + (matchIndex >= 0 ? 1 : 0)}/${matches.length}` : "0"}
            </span>
          )}
        </div>
        <button className="tool icon-only" onClick={() => run(async () => {}, undefined, "Actualizando…")} disabled={!!busy} title="Volver a leer el repositorio" aria-label="Actualizar">
          ↻
        </button>
      </div>

      {status.state !== "clean" && (
        <div className="state-banner">
          <strong>{STATE_TEXT[status.state] ?? status.state}</strong>
          <span>
            {status.conflicted.length > 0
              ? `${status.conflicted.length} ${status.conflicted.length === 1 ? "archivo" : "archivos"} en conflicto. Resuélvelos en Cambios sin confirmar.`
              : "Sin conflictos: puedes continuar."}
          </span>
          <span className="spacer" />
          {(status.state === "rebase" || status.state === "cherry-pick") && (
            <button className="btn small" onClick={() => run(() => api.sequence(path, "skip"), "Commit saltado")}>Saltar commit</button>
          )}
          <button className="btn small" onClick={() => run(() => api.sequence(path, "abort"), "Operación cancelada")}>Abortar</button>
          <button className="btn small primary" disabled={status.conflicted.length > 0} onClick={() => run(() => api.sequence(path, "continue"), "Operación completada")}>
            Continuar
          </button>
        </div>
      )}

      <div className="repo-view" style={{ gridTemplateColumns: `${sideWidth}px auto minmax(0, 1fr) auto ${panelWidth}px` }}>
        <Sidebar
          info={info}
          stashes={stashes}
          submodules={submodules}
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
              onHunk={(i, action) => {
                if (action === "discard") {
                  ui.confirm({ title: "¿Descartar este bloque?", message: "Los cambios de este bloque se perderán. No se puede deshacer.", confirm: "Descartar", danger: true }).then(
                    (ok) => {
                      if (ok) run(() => api.applyHunk(path, diff.file, i, action));
                    },
                  );
                } else run(() => api.applyHunk(path, diff.file, i, action));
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
          ) : log.commits.length === 0 && wipFiles === 0 ? (
            <div className="center muted">Este repositorio todavía no tiene commits. Crea archivos y haz el primero.</div>
          ) : (
            <>
              <div className="history-head">
                <span className="col-graph">Rama / Mensaje</span>
                <span className="col-author">Autor</span>
                <span className="col-time">Fecha</span>
                <span className="col-sha">SHA</span>
              </div>
              <CommitGraph
                commits={log.commits}
                headTarget={info.headTarget}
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
              {log.truncated && <div className="history-foot muted small">Se muestran los {log.commits.length.toLocaleString("es")} commits más recientes.</div>}
            </>
          )}
        </main>
        <Resizer value={panelWidth} onChange={setPanelWidth} min={280} max={640} invert />
        {selected === WIP && wipFiles > 0 ? (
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
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              commitMenu({ clientX: r.right - 300, clientY: r.bottom + 4 }, c ?? { id: selected, summary: "" });
            }}
          />
        ) : (
          <aside className="panel">
            <div className="empty-panel">
              {wipFiles > 0 ? (
                <>
                  <p>Tienes {wipFiles} {wipFiles === 1 ? "archivo cambiado" : "archivos cambiados"}.</p>
                  <button className="btn primary" onClick={() => select(WIP)}>Ver cambios y hacer commit</button>
                </>
              ) : (
                <p className="muted">Elige un commit para ver sus cambios.</p>
              )}
            </div>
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
            ui.toast(message, ok ? "success" : "error");
            if (follow) noteSubmodules(follow);
            load();
          }}
        />
      )}
    </div>
  );
}
