// Check that updates are signed with the key in tauri.conf.json, which is the only
// one installed apps accept: node scripts/verify-updates.mjs [--whole] <folder or file>...
// Each file is checked against the signature in the .sig next to it. If latest.json is
// there, so is what it says: every system leads to one of these files, with its signature.
// With --whole it must be a release ready to publish: macOS, Windows and Linux.
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

const conf = process.env.TAURI_CONF ?? new URL("../src-tauri/tauri.conf.json", import.meta.url);
/** Tauri wraps minisign's files in base64; the data is their second line. */
const unwrap = (text) => Buffer.from(Buffer.from(text, "base64").toString("utf8").split("\n")[1] ?? "", "base64");

const key = unwrap(JSON.parse(readFileSync(conf, "utf8")).plugins.updater.pubkey);
if (key.length !== 42) throw new Error("The public key in tauri.conf.json is not valid");
// An Ed25519 key, with the header that Node expects before its 32 bytes.
const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.subarray(10)]), format: "der", type: "spki" });

const whole = process.argv.includes("--whole");
const files = process.argv.slice(2).filter((p) => p !== "--whole").flatMap((p) => (statSync(p).isDirectory() ? readdirSync(p).map((f) => join(p, f)) : [p])).filter((f) => existsSync(`${f}.sig`));
if (files.length === 0) throw new Error("No signed files found");
let bad = 0;
for (const file of files) {
  const signature = unwrap(readFileSync(`${file}.sig`, "utf8"));
  const data = readFileSync(file);
  // "ED": the signature is of the file's hash. "Ed": of the file itself.
  const signed = signature.subarray(0, 2).toString() === "ED" ? createHash("blake2b512").update(data).digest() : data;
  const ok = signature.subarray(2, 10).equals(key.subarray(2, 10)) && verify(null, signed, publicKey, signature.subarray(10));
  console.log(`${ok ? "ok " : "BAD"} ${file}`);
  if (!ok) bad++;
}
if (bad) {
  console.error("\nInstalled apps would refuse these files: they are signed with another key.");
  process.exit(1);
}

const manifests = process.argv.slice(2).filter((p) => p !== "--whole").map((p) => (statSync(p).isDirectory() ? join(p, "latest.json") : p)).filter((p) => basename(p) === "latest.json" && existsSync(p));
if (whole && manifests.length === 0) throw new Error("No latest.json found: installed apps would not learn of this version");
for (const file of manifests) {
  const { version, platforms = {} } = JSON.parse(readFileSync(file, "utf8"));
  const wrong = [];
  for (const [system, { url = "", signature = "" }] of Object.entries(platforms)) {
    const name = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
    const installer = files.find((f) => basename(f) === name);
    if (!url.includes(`/releases/download/v${version}/`)) wrong.push(`${system}: its address isn't of v${version}: ${url}`);
    else if (!installer) wrong.push(`${system}: ${name} isn't among the signed files`);
    else if (readFileSync(`${installer}.sig`, "utf8") !== signature) wrong.push(`${system}: its signature isn't the one of ${name}`);
  }
  const systems = whole ? ["darwin-aarch64", "darwin-x86_64", "windows-x86_64", "linux-x86_64"] : [];
  for (const system of systems) if (!platforms[system]) wrong.push(`${system} is missing`);
  if (Object.keys(platforms).length === 0) wrong.push("it has no systems");
  if (wrong.length) {
    console.error(`BAD ${file}\n${wrong.map((w) => `    ${w}`).join("\n")}\n\nInstalled apps would not update, or not on every system.`);
    process.exit(1);
  }
  console.log(`ok  ${file}: ${version} for ${Object.keys(platforms).join(", ")}`);
}
