// Set the version in the four files that hold it: node scripts/set-version.mjs 0.3.0
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
  console.error("Usage: node scripts/set-version.mjs 0.3.0");
  process.exit(1);
}
const edit = (file, pattern) => {
  const url = new URL(`../${file}`, import.meta.url);
  const text = readFileSync(url, "utf8");
  if (!pattern.test(text)) throw new Error(`No version found in ${file}`);
  writeFileSync(url, text.replace(pattern, `$1${version}"`));
};
edit("package.json", /^(  "version": ")[^"]+"/m);
edit("src-tauri/tauri.conf.json", /^(  "version": ")[^"]+"/m);
edit("src-tauri/Cargo.toml", /^(version = ")[^"]+"/m);
edit("src-tauri/Cargo.lock", /^(name = "gitopen"\r?\nversion = ")[^"]+"/m);
