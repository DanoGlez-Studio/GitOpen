import { RefFilter } from "../api";
import { isFiltering } from "../history";
import { t, listed } from "../i18n";
import { Icon } from "./icons";
import { Button } from "./ui";

/** Says that the graph doesn't show everything, for as long as it doesn't. */
export function GraphFilter({ filter, onShowAll }: { filter: RefFilter; onShowAll: () => void }) {
  if (!isFiltering(filter)) return null;
  const refs = filter.only.length > 0 ? filter.only : filter.hidden;
  const names = listed(refs.map((r) => r.replace(/^refs\/(heads|remotes)\//, "")));
  return (
    <div className="graph-filter" role="status">
      <Icon name="filter" size={14} />
      <span title={names}>{t(filter.only.length > 0 ? "history.onlyShown" : "history.hiddenNow", { n: refs.length, names })}</span>
      <Button small onClick={onShowAll}>{t("history.showAll")}</Button>
    </div>
  );
}
