import { CSSProperties, useEffect, useState } from "react";
import { laneColor } from "../lanes";
import { Icon, IconName } from "./icons";
import { Logo } from "./Logo";
import { IconButton, shortcut } from "./ui";

export interface RecentRepo {
  path: string;
  name: string;
  /** Graph lane of the branch it was on, for its color. */
  lane?: number;
}

interface Props {
  recent: RecentRepo[];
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

  const stations: { icon: IconName; title: string; text: string; onClick: () => void }[] = [
    { icon: "folder-open", title: "Abrir", text: `Un repositorio de tu equipo · ${shortcut("O")}`, onClick: onOpen },
    { icon: "download", title: "Clonar", text: "Desde GitHub, GitLab o cualquier URL", onClick: onClone },
    { icon: "folder-plus", title: "Iniciar", text: "Un repositorio nuevo en una carpeta", onClick: onInit },
  ];

  return (
    <main className={intro ? "welcome intro" : "welcome"}>
      <h1><Logo height={48} /></h1>
      <p className="welcome-lead">Tu historial de Git, dibujado como un mapa.</p>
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
          <h2>Recientes</h2>
          {recent.map((r) => (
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
                <span className="recent-name">{r.name}</span>
                <span className="recent-path">{r.path}</span>
              </span>
              <IconButton
                icon="x"
                iconSize={14}
                label={`Quitar ${r.name} de recientes`}
                title="Quitar de recientes"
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
            GitOpen usa el <strong>git</strong> de tu equipo: tus credenciales, claves SSH y hooks funcionan como en la terminal. Los repositorios que abras aparecerán aquí.
          </span>
        </div>
      )}
    </main>
  );
}
