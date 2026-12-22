// What installed apps read to learn that there is a new version (latest.json), made from
// the signatures of every installer of a release:
//
//   node scripts/update-manifest.mjs <folder with the .sig files of the release> <tag>
//
// It writes latest.json in that folder. Each build used to add its own part to the one in
// the release, and two that ended at the same time could lose each other's. This one is
// made once, at the end, from what is there (scripts/release-macos.sh).
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = process.env.GITHUB_REPOSITORY ?? "DanoGlez-Studio/GitOpen";

/** Each installer, by how its name ends, and what the updater calls the systems it is for. The first is the one of the system itself. */
const INSTALLERS = [
  [/_x64_en-US\.msi$/, ["windows-x86_64", "windows-x86_64-msi"]],
  [/_x64-setup\.exe$/, ["windows-x86_64-nsis"]],
  [/_amd64\.AppImage$/, ["linux-x86_64", "linux-x86_64-appimage"]],
  [/_amd64\.deb$/, ["linux-x86_64-deb"]],
  [/\.x86_64\.rpm$/, ["linux-x86_64-rpm"]],
  [/_universal\.app\.tar\.gz$/, ["darwin-aarch64", "darwin-x86_64", "darwin-aarch64-app", "darwin-x86_64-app"]],
];

/**
 * The manifest of the release `tag` for the signatures in `folder`. It fails unless
 * there is exactly one installer of each kind: an update that leaves a system out
 * would leave those who use it without updates, and nobody would be told.
 */
export function manifest(folder, tag, { now = new Date(), repo = REPO } = {}) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? "")) throw new Error(`Not a tag of a version: ${tag}`);
  const signed = readdirSync(folder).filter((f) => f.endsWith(".sig")).map((f) => f.slice(0, -4));
  const platforms = {};
  for (const [ending, systems] of INSTALLERS) {
    const found = signed.filter((name) => ending.test(name));
    if (found.length !== 1) throw new Error(`Expected one signed file ending in ${ending.source}, found ${found.length}${found.length ? `: ${found.join(", ")}` : ""}`);
    const [name] = found;
    const signature = readFileSync(join(folder, `${name}.sig`), "utf8");
    if (!signature.trim()) throw new Error(`The signature of ${name} is empty`);
    for (const system of systems) platforms[system] = { signature, url: `https://github.com/${repo}/releases/download/${tag}/${name}` };
  }
  // What the release already said of itself stays: only the systems are made again.
  const old = existsSync(join(folder, "latest.json")) ? JSON.parse(readFileSync(join(folder, "latest.json"), "utf8")) : {};
  return { version: tag.slice(1), notes: old.notes ?? "", pub_date: old.pub_date ?? now.toISOString(), platforms };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [folder, tag] = process.argv.slice(2);
  if (!folder || !tag) {
    console.error("Usage: node scripts/update-manifest.mjs <folder with the .sig files> <tag>");
    process.exit(1);
  }
  const made = manifest(folder, tag);
  writeFileSync(join(folder, "latest.json"), `${JSON.stringify(made, null, 2)}\n`);
  console.log(`latest.json of ${tag}: ${Object.keys(made.platforms).join(", ")}`);
}
