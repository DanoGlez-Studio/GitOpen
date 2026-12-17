import { CSSProperties, useEffect, useState } from "react";
import { laneColor } from "../lanes";
import { t, tx } from "../i18n";
import { RepoTab, tabLabel } from "../worktrees";
import { keysText } from "../commands/shortcuts";
import { Icon, IconName } from "./icons";
import { Logo } from "./Logo";
import { IconButton } from "./ui";

interface Props {
  recent: RepoTab[];
  onOpen: () => void;
  onClone: () => void;
  onInit: () => void;
  onOpenRecent: (path: string) => void;
  onForget: (path: string) => void;
}

// The line draws itself only the first time it is seen in a session.
let introSeen = false;

export function Welcome({ recent, onOpen, onClone, onInit, onOpenRecent, onForget }: Props) {
  const [intro] = useState(!introSeen);
  useEffect(() => {
    introSeen = true;
  }, []);

  const openKeys = keysText("openRepo");
  const stations: { icon: IconName; title: string; text: string; onClick: () => void }[] = [
    { icon: "folder-open", title: t("app.open"), text: openKeys ? t("app.openTextKeys", { keys: openKeys }) : t("app.openText"), onClick: onOpen },
    { icon: "download", title: t("app.clone"), text: t("app.cloneText"), onClick: onClone },
    { icon: "folder-plus", title: t("app.init"), text: t("app.initText"), onClick: onInit },
  ];

  return (
    <main className={intro ? "welcome intro" : "welcome"}>
      <h1><Logo height={48} /></h1>
      <p className="welcome-lead">{t("app.lead")}</p>
      <div className="metro">
        <span className="metro-line" />
        {stations.map((s, i) => (
          <button key={s.title} className="station" style={{ "--lane": laneColor(i), "--delay": `${250 + i * 150}ms` } as CSSProperties} onClick={s.onClick}>
            <span className="station-dot"><Icon name={s.icon} size={24} /></span>
            <strong>{s.title}</strong>
            <span className="station-text">{s.text}</span>
          </button>
        ))}
      </div>
      {recent.length > 0 ? (
        <section className="recent">
          <h2>{t("app.recent")}</h2>
          {recent.map((r) => [r, tabLabel(r, recent)] as const).map(([r, label]) => (
            <div
              key={r.path}
              className="recent-item"
              role="button"
              tabIndex={0}
              style={{ "--lane": laneColor(r.lane) } as CSSProperties}
              onClick={() => onOpenRecent(r.path)}
              onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && onOpenRecent(r.path)}
            >
              <span className="recent-dot" />
              <span className="recent-text">
                <span className="recent-name">{label.name}{label.branch && <span className="tab-branch"> · {label.branch}</span>}</span>
                <span className="recent-path">{r.path}</span>
              </span>
              <IconButton
                icon="x"
                iconSize={14}
                label={t("app.forgetNamed", { name: [label.name, label.branch].filter(Boolean).join(" · ") })}
                title={t("app.forget")}
                onClick={(e) => {
                  e.stopPropagation();
                  onForget(r.path);
                }}
              />
            </div>
          ))}
        </section>
      ) : (
        <div className="first-use">
          <Icon name="info" size={20} />
          <span>
            {tx("app.firstUse", { git: <strong>git</strong> })}
          </span>
        </div>
      )}
    </main>
  );
}
