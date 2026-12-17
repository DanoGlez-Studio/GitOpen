import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from "react";
import type { Worktree } from "../api";
import { Entry, entriesOf, find, Found, hold, keyOf, Kind, NOTHING, Offer, placeOf, Selection, SHOWN, weights } from "../commands/find";
import { marks, words } from "../commands/fuzzy";
import { isComposing, isMac } from "../commands/keys";
import { Action, allActions, useActionChanges } from "../commands/registry";
import { keysText } from "../commands/shortcuts";
import type { Used } from "../commands/used";
import { Key, t } from "../i18n";
import type { RepoTab } from "../worktrees";
import { Icon, IconName } from "./icons";
import { useDialogFocus, useExit } from "./ui";

const KIND: Record<Kind, { name: Key; icon: IconName; does: Key }> = {
  action: { name: "commands.kindAction", icon: "command", does: "commands.doRun" },
  branch: { name: "commands.kindBranch", icon: "git-branch", does: "commands.doSwitch" },
  remote: { name: "commands.kindRemote", icon: "cloud", does: "commands.doTrack" },
  tag: { name: "commands.kindTag", icon: "tag", does: "commands.doShow" },
  commit: { name: "commands.kindCommit", icon: "git-commit", does: "commands.doShow" },
  file: { name: "commands.kindFile", icon: "list", does: "commands.doDiff" },
  repo: { name: "commands.kindRepo", icon: "folder-open", does: "commands.doOpen" },
  worktree: { name: "commands.kindWorktree", icon: "folder-tree", does: "commands.doOpen" },
  pull: { name: "commands.kindPull", icon: "git-pull-request", does: "commands.doOpen" },
};

const isBranch = (e: Entry) => e.kind === "branch" || e.kind === "remote";
export const offReason = (e: Entry): string | null => (e.kind === "action" ? (e.of as Action).off : e.kind === "worktree" && (e.of as Worktree).missing ? t("worktrees.missing") : null);

interface Props {
  offer: Offer | null;
  recent: RepoTab[];
  current: string | null;
  used: Used[];
  onClose: () => void;
  /** `show`: see a branch in the graph instead of switching to it. */
  onChoose: (e: Entry, show: boolean) => void;
}

export function Palette({ offer, recent, current, used, onClose, onChoose }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  useExit(root);
  useDialogFocus(root, onClose);
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<Selection>(NOTHING);

  const changes = useActionChanges();
  const { info, log, status, trees, pulls } = offer ?? {};
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const entries = useMemo(() => entriesOf(offer, allActions(), recent, current), [info, log, status, trees, pulls, recent, current, changes]);
  const [now] = useState(() => Date.now());
  const weighted = useMemo(() => weights(used, info?.common ?? null, now), [used, info?.common, now]);
  // The box keeps up with the keyboard, even if the search doesn't.
  const typed = useDeferredValue(query);
  const found = useMemo(() => find(entries, typed, weighted), [entries, typed, weighted]);
  const marked = useMemo(() => words(typed), [typed]);
  // What is chosen is a thing, not a place: the list may change while it is open.
  const held = hold(selection, typed, found);
  if (held !== selection) setSelection(held);
  const chosen = placeOf(held, found);
  const setAt = (i: number) => found[i] && setSelection({ query: typed, key: keyOf(found[i].entry) });

  useEffect(() => {
    list.current?.children[chosen]?.scrollIntoView({ block: "nearest" });
  }, [chosen, found]);

  const choose = ({ entry }: Found, show: boolean) => {
    if (offReason(entry) === null) onChoose(entry, show);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isComposing(e)) return;
    const last = found.length - 1;
    const to = { ArrowDown: chosen < last ? chosen + 1 : 0, ArrowUp: chosen > 0 ? chosen - 1 : last, PageDown: Math.min(last, chosen + 8), PageUp: Math.max(0, chosen - 8) }[e.key];
    if (to !== undefined) {
      e.preventDefault();
      setAt(Math.max(0, to));
    } else if (e.key === "Enter") {
      e.preventDefault();
      // What is on screen may still be the answer to what was typed before.
      const now = typed === query ? found : find(entries, query, weighted);
      const it = typed === query ? now[chosen] : now[0];
      if (it && !e.repeat) choose(it, e.metaKey || e.ctrlKey);
    }
  };

  const selected = found[chosen]?.entry;
  return (
    <div className="overlay" ref={root} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal palette" role="dialog" aria-modal="true" aria-label={t("commands.palette")} tabIndex={-1}>
        <div className="palette-box">
          <Icon name="search" />
          <input
            data-autofocus=""
            role="combobox"
            aria-expanded="true"
            aria-controls={`${id}-list`}
            aria-activedescendant={selected ? `${id}-${chosen}` : undefined}
            aria-autocomplete="list"
            aria-label={t("commands.palette")}
            placeholder={t("commands.paletteHint")}
            value={query}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              setQuery(e.target.value);
            }}
            onKeyDown={onKeyDown}
          />
        </div>
        <div className="palette-list" id={`${id}-list`} role="listbox" aria-label={t("commands.results")} ref={list}>
          {found.map(({ entry: e }, i) => {
            const kind = KIND[e.kind];
            const off = offReason(e);
            const action = e.kind === "action" ? (e.of as Action) : null;
            const keys = action && keysText(action.id);
            const detail = off ?? e.detail;
            return (
              <div
                key={keyOf(e)}
                id={`${id}-${i}`}
                role="option"
                aria-selected={i === chosen}
                aria-disabled={off !== null || undefined}
                className={`palette-item${off !== null ? " off" : ""}${action?.danger ? " danger" : ""}`}
                title={[e.text, detail].filter(Boolean).join("\n")}
                onMouseMove={() => i !== chosen && setAt(i)}
                // The focus stays where one types.
                onMouseDown={(ev) => ev.preventDefault()}
                onClick={(ev) => choose(found[i], isMac ? ev.metaKey : ev.ctrlKey)}
              >
                <Icon name={action?.icon ?? kind.icon} size={15} />
                <span className="palette-text">
                  {marks(marked, e.text).map((part, n) => (n % 2 ? <mark key={n}>{part}</mark> : part))}
                </span>
                {detail && <span className="palette-detail">{detail}</span>}
                <span className="spacer" />
                {keys ? <kbd>{keys}</kbd> : !action && <span className="palette-kind">{t(e.kind === "file" && e.id.startsWith("staged") ? "commands.kindStaged" : kind.name)}</span>}
              </div>
            );
          })}
        </div>
        {found.length === 0 && <p className="palette-none">{t("commands.nothing", { query: typed.trim() })}</p>}
        <div className="palette-foot" aria-hidden="true">
          <span><kbd>↑</kbd><kbd>↓</kbd> {t("commands.move")}</span>
          {selected && offReason(selected) === null && <span><kbd>↵</kbd> {t(selected.kind === "branch" && selected.of && (selected.of as { isHead: boolean }).isHead ? "commands.doShow" : KIND[selected.kind].does)}</span>}
          {selected && isBranch(selected) && <span><kbd>{isMac ? "⌘↵" : "Ctrl+↵"}</kbd> {t("commands.doShow")}</span>}
          <span><kbd>Esc</kbd> {t("commands.close")}</span>
        </div>
        <span className="sr-only" role="status">{found.length === SHOWN ? t("commands.foundMany", { count: SHOWN }) : t("commands.found", { n: found.length })}</span>
      </div>
    </div>
  );
}
