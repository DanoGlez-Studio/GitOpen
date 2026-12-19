import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { BranchInfo, PullRequest, Worktree } from "../api";
import type { ChangedFile, Entry } from "../commands/find";
import { isMac, isTyping, pressed, writes } from "../commands/keys";
import { currentChoices, useOffer } from "../commands/offers";
import { actionOf, allActions, hover, trigger, useActionChanges, useProvide } from "../commands/registry";
import { actionsFor, onShortcuts, useShortcuts } from "../commands/shortcuts";
import { readUsed, saveUsed, use, Used } from "../commands/used";
import { useLanguage } from "../i18n";
import { layersOpen, onLayers } from "../layers";
import type { RepoTab } from "../worktrees";
import { showMenu } from "../commands/nativeMenu";
import { Icon } from "./icons";
import { Palette } from "./Palette";
import { ShortcutsDialog } from "./ShortcutsDialog";
import { useUI } from "./ui";

interface Props {
  recent: RepoTab[];
  current: string | null;
  onOpen: (path: string) => void;
  /** Go to a tab by its place, from 0; the last one with -1. */
  onTab: (at: number) => void;
}

const REPO_KINDS = ["branch", "remote", "tag", "commit", "file", "worktree", "pull"];

/** Draws itself again when the palette is there to open, which is after the first time. */
export function PaletteButton() {
  useActionChanges();
  useShortcuts();
  const palette = actionOf("palette");
  return <button className="bar-btn" onClick={palette.run} title={hover(palette)} aria-label={palette.text}><Icon name="command" /></button>;
}

/** The palette, the shortcuts and the menu bar: what runs actions without their button. */
export function Commands({ recent, current, onOpen, onTab }: Props) {
  const ui = useUI();
  const lang = useLanguage();
  const [open, setOpen] = useState<"palette" | "shortcuts" | null>(null);
  const offer = useOffer();
  const [used, setUsed] = useState<Used[]>([]);

  const run = (id: Parameters<typeof trigger>[0], from: Parameters<typeof trigger>[1]) => {
    const why = trigger(id, from);
    if (why) ui.toast(why);
  };
  const latest = useRef({ open, run, onTab });
  latest.current = { open, run, onTab };

  useProvide("commands", {
    palette: {
      run: () => {
        setUsed(readUsed());
        setOpen("palette");
      },
    },
    shortcuts: { run: () => setOpen("shortcuts") },
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const combo = pressed(e);
      if (!combo || (isTyping(e.target) && writes(combo))) return;
      const { open, run, onTab } = latest.current;
      const tab = /^mod\+([1-9])$/.exec(combo)?.[1];
      // F5 would load the whole interface again.
      const id = combo === "F5" ? "refresh" : actionsFor(combo)[0];
      if (!tab && !id) return;
      e.preventDefault();
      if (e.repeat) return;
      if (id === "palette" && open === "palette") setOpen(null);
      else if (id) run(id, "keys");
      else if (tab && layersOpen() === 0) onTab(tab === "9" ? -1 : Number(tab) - 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const changes = useActionChanges();
  const shortcuts = useShortcuts();
  useEffect(() => {
    if (!isMac) return;
    const sync = () => showMenu(allActions(), layersOpen() > 0, (id) => {
      latest.current.run(id, "menu");
      sync();
    });
    sync();
    const offs = [onLayers(sync), onShortcuts(sync)];
    return () => offs.forEach((off) => off());
  }, [changes, shortcuts, lang]);

  const close = () => setOpen(null);

  const choose = (e: Entry, show: boolean) => {
    const next = use(readUsed(), { kind: e.kind, id: e.id, repo: REPO_KINDS.includes(e.kind) ? offer?.info.common ?? null : null }, Date.now());
    saveUsed(next);
    // First the palette goes and the focus is back where it was: some actions are about what has it.
    flushSync(close);
    const choices = currentChoices();
    const branch = e.of as BranchInfo;
    if (e.kind === "action") run(e.id as Parameters<typeof trigger>[0], "palette");
    else if (e.kind === "repo") onOpen(e.id);
    else if (e.kind === "branch" || e.kind === "remote") show || branch.isHead ? choices?.show(branch.target) : choices?.switchTo(branch, e.kind === "remote");
    else if (e.kind === "tag") choices?.show(`tag:${e.id}`);
    else if (e.kind === "commit") choices?.show(e.id);
    else if (e.kind === "file") choices?.openFile(e.of as ChangedFile);
    else if (e.kind === "worktree") choices?.openTree(e.of as Worktree);
    else choices?.openPull(e.of as PullRequest);
  };

  return (
    <>
      {open === "palette" && <Palette offer={offer} recent={recent} current={current} used={used} onClose={close} onChoose={choose} />}
      {open === "shortcuts" && <ShortcutsDialog onClose={close} />}
    </>
  );
}
