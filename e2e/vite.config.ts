// The interface in a normal browser, with e2e/shim.js in place of Tauri.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import base from "../vite.config.ts";

export default defineConfig((env) => ({
  ...base(env),
  root: fileURLToPath(new URL("..", import.meta.url)),
  server: { port: 5299, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  plugins: [
    ...(base(env).plugins ?? []),
    {
      name: "shim",
      transformIndexHtml: () => [{ tag: "script", children: readFileSync(new URL("./shim.js", import.meta.url), "utf8"), injectTo: "head-prepend" as const }],
    },
  ],
}));
