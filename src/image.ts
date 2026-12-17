import { FileDiff } from "./api";
import { t } from "./i18n";

const NAME = /\.(png|jpe?g|jfif|gif|webp|svg|ico|bmp|avif)$/i;

/** Whether it is worth asking for the images of a diff. What they are is only known from their bytes. */
export const mayBeImage = (d: Pick<FileDiff, "path" | "binary" | "conflict" | "submodule">) => !d.conflict && !d.submodule && (d.binary || NAME.test(d.path));

export function fileSize(bytes: number): string {
  if (bytes < 1000) return t("inspect.bytes", { n: bytes });
  const [key, size] = bytes < 999_950 ? (["inspect.kilobytes", bytes / 1e3] as const) : (["inspect.megabytes", bytes / 1e6] as const);
  return t(key, { size: Math.round(size * 10) / 10 });
}

export interface Size {
  width: number;
  height: number;
}

/**
 * The size an SVG gives itself, in pixels or through its `viewBox`. Without any of
 * them the WebView makes one up, which is not worth showing.
 */
export function svgSize(text: string): Size | null {
  const tag = text.replace(/<!--[^]*?-->/g, "").match(/<svg\b(?:"[^"]*"|'[^']*'|[^"'>])*>/)?.[0];
  const attribute = (name: string) => tag?.match(new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`))?.[1].trim();
  const pixels = (value = "") => (/^[\d.]+(px)?$/.test(value) ? parseFloat(value) : 0);
  const [width, height] = [pixels(attribute("width")), pixels(attribute("height"))];
  if (width > 0 && height > 0) return { width, height };
  const box = attribute("viewBox")?.split(/[\s,]+/).map(Number) ?? [];
  return box.length === 4 && box[2] > 0 && box[3] > 0 ? { width: box[2], height: box[3] } : null;
}

/** How much to enlarge small images, such as icons, so that their changes can be seen. */
export const zoom = (largest: number) => (largest > 0 && largest <= 128 ? Math.floor(256 / largest) : 1);
