// The version lives in four files. Fail if they differ, or if the tag given as
// an argument (v0.3.0) is for another version.
import { readFileSync } from "node:fs";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const versions = {
  "package.json": JSON.parse(read("package.json")).version,
  "src-tauri/tauri.conf.json": JSON.parse(read("src-tauri/tauri.conf.json")).version,
  "src-tauri/Cargo.toml": read("src-tauri/Cargo.toml").match(/^version = "(.+)"$/m)?.[1],
  "src-tauri/Cargo.lock": read("src-tauri/Cargo.lock").match(/^name = "gitopen"\r?\nversion = "(.+)"$/m)?.[1],
};
const tag = process.argv[2];
if (tag) versions[`tag ${tag}`] = tag.replace(/^v/, "");

for (const [where, version] of Object.entries(versions)) console.log(`${version ?? "not found"}\t${where}`);
const different = new Set(Object.values(versions));
if (different.size > 1 || different.has(undefined)) {
  console.error("\nThe versions don't match. Set them all with: node scripts/set-version.mjs <version>");
  process.exit(1);
}
