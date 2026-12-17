import { CSSProperties, useEffect, useMemo, useState } from "react";
import { ImageSides, ImageVersion } from "../api";
import { t } from "../i18n";
import { fileSize, Size, svgSize, zoom } from "../image";
import { Segmented, SkeletonLines, useStored } from "./ui";

interface Picture extends Size {
  src: string;
  /** False when the WebView made the size up. */
  sized: boolean;
}

/**
 * An image ready to show. Null while it is being read, and "broken" if the WebView
 * can't. Only ever through `<img>`, where the scripts an SVG may have don't run.
 */
function usePicture(version: ImageVersion | null): Picture | "broken" | null {
  const src = version?.mime ? `data:${version.mime};base64,${version.data}` : null;
  const [read, setRead] = useState<{ src: string; picture: Picture | "broken" } | null>(null);
  useEffect(() => {
    if (!src) return;
    let live = true;
    const done = (picture: Picture | "broken") => live && setRead({ src, picture });
    const img = new Image();
    img.onerror = () => done("broken");
    img.onload = () => {
      const own = version?.mime === "image/svg+xml" ? svgSize(atob(version.data.slice(0, 64 * 1024))) : { width: img.naturalWidth, height: img.naturalHeight };
      done({ src, sized: !!own, ...(own ?? { width: 300, height: 150 }) });
    };
    img.src = src;
    return () => {
      live = false;
    };
    // `src` has everything in `version`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);
  return read?.src === src ? read?.picture ?? null : null;
}

function Caption({ label, tone, version, picture }: { label: string; tone: "old" | "new"; version: ImageVersion; picture: Picture | "broken" | null }) {
  return (
    <span className="img-caption">
      <strong className={`img-label ${tone}`}>{label}</strong>
      {picture && picture !== "broken" && picture.sized && <span>{t("inspect.dimensions", { width: picture.width, height: picture.height })}</span>}
      <span>{fileSize(version.size)}</span>
    </span>
  );
}

interface SideProps {
  version: ImageVersion;
  picture: Picture | "broken" | null;
  label: string;
  tone: "old" | "new";
  scale: number;
}

function Side({ version, picture, label, tone, scale }: SideProps) {
  return (
    <figure className="img-side">
      <figcaption><Caption label={label} tone={tone} version={version} picture={picture} /></figcaption>
      {!version.mime || picture === "broken" ? (
        <p className="muted">{version.mime ? t("inspect.imageBroken") : version.missing ? t("lfs.notDownloaded") : t("inspect.notAnImage")}</p>
      ) : picture ? (
        <img className="img-board" src={picture.src} alt={label} style={{ width: picture.width * scale }} />
      ) : (
        <SkeletonLines widths={["60%"]} />
      )}
    </figure>
  );
}

/** Both images on top of each other, at the same scale: on the left of the divider the old one, on the right the new one. */
function Overlay({ before, after, scale }: { before: Picture; after: Picture; scale: number }) {
  const [at, setAt] = useState(50);
  const width = Math.max(before.width, after.width);
  const height = Math.max(before.height, after.height);
  const size = { "--w": `${width * scale}px`, "--ratio": width / height, "--at": `${at}%` } as CSSProperties;
  const part = (p: Picture) => ({ width: `${(p.width / width) * 100}%`, height: `${(p.height / height) * 100}%` });
  return (
    <div className="img-overlay img-board" style={size}>
      <div className="img-layer before"><img src={before.src} alt={t("inspect.before")} style={part(before)} /></div>
      <div className="img-layer after"><img src={after.src} alt={t("inspect.after")} style={part(after)} /></div>
      <input type="range" min={0} max={100} value={at} onChange={(e) => setAt(Number(e.target.value))} aria-label={t("inspect.divider")} />
      <span className="img-divider" />
    </div>
  );
}

/** The two versions of an image; only one if it is new or was deleted. */
export function ImageDiff({ images }: { images: ImageSides }) {
  const [mode, setMode] = useStored<"side" | "over">("gitopen.imageMode", "side");
  const before = usePicture(images.old);
  const after = usePicture(images.new);
  const ready = (p: typeof before): p is Picture => p !== null && p !== "broken";
  const both = ready(before) && ready(after);
  // The same for both, so that one that grows is seen bigger.
  const scale = useMemo(() => zoom(Math.max(0, ...[before, after].filter(ready).flatMap((p) => [p.width, p.height]))), [before, after]);
  const over = both && mode === "over";
  return (
    <div className="img-diff">
      {both && (
        <Segmented label={t("inspect.imageMode")} value={mode} options={[["side", t("inspect.sideBySide")], ["over", t("inspect.overlaid")]]} onChange={setMode} />
      )}
      {over ? (
        <>
          <div className="img-captions">
            <Caption label={t("inspect.before")} tone="old" version={images.old!} picture={before} />
            <Caption label={t("inspect.after")} tone="new" version={images.new!} picture={after} />
          </div>
          <Overlay before={before} after={after} scale={scale} />
        </>
      ) : (
        <div className="img-sides">
          {images.old && <Side version={images.old} picture={before} label={images.new ? t("inspect.before") : t("inspect.deleted")} tone="old" scale={scale} />}
          {images.new && <Side version={images.new} picture={after} label={images.old ? t("inspect.after") : t("inspect.added")} tone="new" scale={scale} />}
        </div>
      )}
    </div>
  );
}
