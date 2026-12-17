import { useRef, useState } from "react";
import type { CompareTarget } from "../compare";
import type { GraphView } from "../components/CommitGraph";
import type { DiffTarget } from "../components/DiffView";
import type { FileTab } from "../components/FileView";

/** What the repository view shows: the commit that is chosen, and what is open in the middle. */
export function useView() {
  const [selected, setSelected] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ id: string } | null>(null);
  const [diff, setDiff] = useState<DiffTarget | null>(null);
  const [fileView, setFileView] = useState<{ file: string; tab: FileTab } | null>(null);
  const [activity, setActivity] = useState(false);
  const [comparing, setComparing] = useState<CompareTarget | null>(null);
  /** The conflicted file where whole versions are chosen, instead of going conflict by conflict. */
  const [wholeFile, setWholeFile] = useState<string | null>(null);
  const [rebaseBase, setRebaseBase] = useState<{ sha: string; label: string } | null>(null);
  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const graphView = useRef<GraphView>({ row: 0, id: null, shift: 0, revealed: null });
  const [searching, setSearching] = useState(false);
  /** The next commit corrects the last one. */
  const [amend, setAmend] = useState(false);
  return {
    selected, setSelected, reveal, setReveal, diff, setDiff, fileView, setFileView, activity, setActivity, comparing, setComparing,
    wholeFile, setWholeFile, rebaseBase, setRebaseBase, query, setQuery, matchIndex, setMatchIndex, graphView, searching, setSearching, amend, setAmend,
  };
}

export type View = ReturnType<typeof useView>;
