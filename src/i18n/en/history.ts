import type { Same } from "..";
import type { history as spanish } from "../es/history";

export const history: Same<typeof spanish> = {
  // Graph
  loading: "Looking for the commit in the history…",
  loadFailed: "Couldn't read more history",
  retry: "Try again",
  jumpFailed: "Couldn't go to the commit",
  notShown: "That commit is not in the branches on view",

  // Filter by branch
  hide: "Hide from the graph",
  show: "Show in the graph",
  onlyThis: "Show only this branch",
  showAndGo: "Show all and go",
  showAll: "Show all",
  onlyShown: { one: "Showing only the branch {names}", other: "Showing only the branches {names}" },
  hiddenNow: { one: "Hidden branch: {names}", other: "Hidden branches: {names}" },

  // Search
  searchAll: "Search the whole history",
  loadedOnly: "Among the {count} commits loaded. To search all of them, use the filter button.",
  message: "Message",
  author: "Author",
  authorHint: "Name or email",
  since: "From",
  until: "To",
  file: "File or folder",
  fileHint: "src/app.ts or *.css",
  text: "Text added or removed",
  regex: "Regular expression",
  search: "Search",
  cancel: "Cancel",
  clear: "Clear",
  start: "Search every commit",
  startHint: "Fill in one or more fields: you get the commits that match all of them.",
  searching: "Searching…",
  found: { one: "{n} commit", other: "{n} commits" },
  foundSoFar: { one: "{n} commit so far…", other: "{n} commits so far…" },
  stopped: { one: "Search cancelled with {n} commit", other: "Search cancelled with {n} commits" },
  nothing: "No commit matches",
  nothingHint: "Try fewer fields or a shorter text.",
  failed: "Couldn't search",
  results: "Search results",
  openHint: "Double-click or Enter to see it in the graph",
};
