import { colorize } from "./colorize";

self.onmessage = async ({ data }: MessageEvent<{ text: string; lang: string }>) => {
  self.postMessage(await colorize(data.text, data.lang).catch(() => null));
};
