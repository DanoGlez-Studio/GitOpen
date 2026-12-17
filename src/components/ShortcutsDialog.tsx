import { show } from "../commands/keys";
import { ACTIONS, Group, GROUPS, inGroup } from "../commands/list";
import { keysText, useShortcuts } from "../commands/shortcuts";
import { Key, t } from "../i18n";
import { Button, Modal } from "./ui";

/** The ones that can't be changed. */
const FIXED: [text: Key, keys: string[]][] = [
  ["commands.goToTab", ["mod+1", "mod+9"]],
  ["commands.refreshToo", ["F5"]],
  ["commands.nextChange", ["F7", "shift+F7"]],
  ["commands.pickLines", ["Space"]],
  ["commands.contextMenu", ["shift+F10"]],
];

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  useShortcuts();
  const groups = (Object.keys(GROUPS) as Group[]).map((group) => ({
    title: t(GROUPS[group]),
    rows: inGroup(group).flatMap((id) => {
      const keys = keysText(id);
      return keys ? [{ text: t(ACTIONS[id].text), keys: [keys] }] : [];
    }),
  }));
  groups.push({ title: t("commands.groupFixed"), rows: FIXED.map(([text, keys]) => ({ text: t(text), keys: [keys.map((k) => (k === "Space" ? t("commands.space") : show(k))).join(keys[0] === "mod+1" ? " … " : "  ")] })) });

  return (
    <Modal title={t("commands.shortcuts")} subtitle={t("commands.shortcutsHint")} onClose={onClose} width={720}>
      <div className="modal-body">
        <div className="keys-groups">
          {groups.filter((g) => g.rows.length > 0).map((g) => (
            <section key={g.title} aria-label={g.title}>
              <h4>{g.title}</h4>
              <dl>
                {g.rows.map((r) => (
                  <div key={r.text}>
                    <dt>{r.text}</dt>
                    <dd>{r.keys.map((k) => <kbd key={k}>{k}</kbd>)}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
      <div className="modal-actions">
        <Button variant="primary" onClick={onClose}>{t("app.close")}</Button>
      </div>
    </Modal>
  );
}
