// Check that updates are signed with the key in tauri.conf.json, which is the only
// one installed apps accept: node scripts/verify-updates.mjs <folder or file>...
// Each file is checked against the signature in the .sig next to it.
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const conf = process.env.TAURI_CONF ?? new URL("../src-tauri/tauri.conf.json", import.meta.url);
/** Tauri wraps minisign's files in base64; the data is their second line. */
const unwrap = (text) => Buffer.from(Buffer.from(text, "base64").toString("utf8").split("\n")[1] ?? "", "base64");

const key = unwrap(JSON.parse(readFileSync(conf, "utf8")).plugins.updater.pubkey);
if (key.length !== 42) throw new Error("The public key in tauri.conf.json is not valid");
// An Ed25519 key, with the header that Node expects before its 32 bytes.
const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.subarray(10)]), format: "der", type: "spki" });

const files = process.argv.slice(2).flatMap((p) => (statSync(p).isDirectory() ? readdirSync(p).map((f) => join(p, f)) : [p])).filter((f) => existsSync(`${f}.sig`));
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
