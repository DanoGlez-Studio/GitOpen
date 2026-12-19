import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { CompareTarget, headRef } from "../compare";
import { WIP } from "../components/CommitGraph";
import { useComparison } from "../components/CompareView";
import { inHistory } from "../components/DiffView";
import type { FileTab } from "../components/FileView";
import { ALL_BRANCHES, commitOf, isFiltering } from "../history";
import { t } from "../i18n";
import { errorToast, Repo } from "./useRepoData";
import type { View } from "./useView";

/** Going from one commit, file or comparison to another, and the quick search. */
export function useNavigation(repo: Repo, view: View) {
  const { path, ui, info, status, stashes, log, reader, data, mounted, filter, refFilter, setRefFilter, load } = repo;
  const { selected, setSelected, setReveal, diff, setDiff, setFileView, setActivity, comparing, setComparing, query, matchIndex, setMatchIndex } = view;
  const comparison = useComparison(path, comparing, info);

  // Another filter is another graph. `afterFilter` goes to the commit that the one before was hiding.
  const afterFilter = useRef<string | null>(null);
  useEffect(() => {
    if (!data.current) return;
    load().then(() => {
      if (afterFilter.current && mounted.current) pickRef.current(afterFilter.current);
      afterFilter.current = null;
    });
  }, [refFilter, load]);

  // A working-copy diff whose file no longer has changes there closes itself.
  useEffect(() => {
    if (!diff || inHistory(diff.source) || !status) return;
    const list = diff.source === "staged" ? status.staged : [...status.unstaged, ...status.conflicted];
    if (!list.some((e) => e.path === diff.file)) setDiff(null);
  }, [status, diff]);

  // When an operation stops on conflicts, show where to resolve them.
  const conflictCount = status?.conflicted.length ?? 0;
  const lastConflicts = useRef(0);
  useEffect(() => {
    if (conflictCount > 0 && lastConflicts.current === 0) {
      setSelected(WIP);
      setComparing(null);
    }
    lastConflicts.current = conflictCount;
  }, [conflictCount]);

  // A stash that is gone (popped, dropped) takes its panel and its diff with it.
  const stashOnShow = !comparing && stashes.some((s) => s.id === selected) ? selected : null;
  const lastStash = useRef<string | null>(null);
  useEffect(() => {
    const id = lastStash.current;
    lastStash.current = stashOnShow;
    if (!id || id !== selected || stashes.some((s) => s.id === id)) return;
    setSelected(null);
    setDiff((d) => (d?.source === "commit" ? null : d));
  }, [stashes, stashOnShow, selected]);

  // A branch moved while one of its files is open: show what it is now.
  useEffect(() => {
    const now = comparison.data;
    if (!now) return;
    setDiff((d) => (d?.source === "compare" && (d.base !== now.base || d.commit !== now.to.id) ? { ...d, base: now.base, commit: now.to.id } : d));
  }, [comparison.data]);

  // --- Search --------------------------------------------------------------
  const typed = useDeferredValue(query);
  const matches = useMemo(() => {
    const q = typed.trim().toLowerCase();
    if (!q || !log) return null;
    return log.commits.filter(
      (c) =>
        c.summary.toLowerCase().includes(q) ||
        c.author.toLowerCase().includes(q) ||
        c.email.toLowerCase().includes(q) ||
        c.id.startsWith(q) ||
        c.refs.some((r) => r.name.toLowerCase().includes(q)),
    );
  }, [typed, log]);
  const matchSet = useMemo(() => (matches ? new Set(matches.map((c) => c.id)) : null), [matches]);

  const picks = useRef(0);
  const [reaching, setReaching] = useState(false);
  /** Select a commit, or a tag as `tag:name`, and go to it in the graph. What isn't loaded yet is loaded up to there. */
  const pick = async (target: string) => {
    const turn = ++picks.current;
    const latest = () => turn === picks.current && mounted.current;
    const tag = target.startsWith("tag:") ? `refs/tags/${target.slice(4)}` : null;
    const choose = (id: string) => {
      setSelected(id);
      setComparing(null);
      if (diff && inHistory(diff.source) && diff.commit !== id) setDiff(null);
    };
    if (!tag) choose(target);
    setReaching(false);
    if (commitOf(reader.current, target)) return setReveal({ id: target });
    const slow = setTimeout(() => latest() && setReaching(true), 150);
    try {
      const place = await reader.reach(tag ?? target);
      if (!place || !latest()) return;
      if (tag) choose(place.id);
      if (place.shown) setReveal({ id: place.id });
      else if (isFiltering(filter) && !stashes.some((s) => s.id === place.id))
        ui.toast(t("history.notShown"), "info", {
          actions: [{
            label: t("history.showAndGo"),
            onClick: () => {
              afterFilter.current = place.id;
              setRefFilter(ALL_BRANCHES);
            },
          }],
        });
    } catch (e) {
      if (latest()) ui.toast(t("history.jumpFailed"), "error", errorToast(e));
    } finally {
      clearTimeout(slow);
      if (latest()) setReaching(false);
    }
  };
  const pickRef = useRef(pick);
  pickRef.current = pick;

  const select = (id: string) => {
    picks.current++;
    setReaching(false);
    setSelected(id);
    if (diff && (id === WIP ? inHistory(diff.source) : diff.commit !== id)) setDiff(null);
  };

  // --- Comparing -----------------------------------------------------------
  const compareHead = info && headRef(info);
  const compare = (from: string, to: string, mode: CompareTarget["mode"]) => {
    setDiff(null);
    setFileView(null);
    setActivity(false);
    setComparing({ from, to, mode });
  };

  /** Two commits, with the oldest first; the current one goes by the name of its branch. */
  const compareCommits = async (a: string, b: string) => {
    const turn = ++picks.current;
    setReaching(false);
    const name = (id: string) => (id === info?.headTarget && compareHead ? compareHead : id);
    try {
      const [from, to] = await api.olderFirst(path, a, b);
      if (turn === picks.current && mounted.current) compare(name(from), name(to), "direct");
    } catch (e) {
      if (mounted.current) ui.toast(t("repo.failed"), "error", errorToast(e));
    }
  };

  const compareClick = (id: string) => {
    if (selected && selected !== id && log?.commits.some((c) => c.id === selected)) compareCommits(selected, id);
    else select(id);
  };

  const jumpMatch = (dir: 1 | -1) => {
    if (!matches?.length) return;
    const next = matchIndex < 0 && dir < 0 ? matches.length - 1 : (matchIndex + dir + matches.length) % matches.length;
    setMatchIndex(next);
    pick(matches[next].id);
  };

  useEffect(() => setMatchIndex(-1), [query]);

  const openFileView = (file: string, tab: FileTab) => {
    setDiff(null);
    setActivity(false);
    setFileView({ file, tab });
  };


  return { comparison, stashOnShow, matches, matchSet, reaching, compareHead, pick, select, compare, compareCommits, compareClick, jumpMatch, openFileView };
}

export type Navigation = ReturnType<typeof useNavigation>;
