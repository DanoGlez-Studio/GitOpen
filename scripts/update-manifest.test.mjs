import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { manifest } from "./update-manifest.mjs";

const ALL = ["GitOpen_2.3.4_x64_en-US.msi", "GitOpen_2.3.4_x64-setup.exe", "GitOpen_2.3.4_amd64.AppImage", "GitOpen_2.3.4_amd64.deb", "GitOpen-2.3.4-1.x86_64.rpm", "GitOpen_universal.app.tar.gz"];
const folders = [];
/** A folder with the signature of each of these files, which says whose it is. */
function release(names, more = {}) {
  const folder = mkdtempSync(join(tmpdir(), "gitopen-manifest-"));
  folders.push(folder);
  for (const name of names) writeFileSync(join(folder, `${name}.sig`), `signature of ${name}\n`);
  for (const [name, text] of Object.entries(more)) writeFileSync(join(folder, name), text);
  return folder;
}
afterEach(() => folders.splice(0).forEach((f) => rmSync(f, { recursive: true, force: true })));

describe("the update manifest", () => {
  it("has every system, each with its own installer and signature", () => {
    const made = manifest(release(ALL), "v2.3.4", { now: new Date("2027-01-02T03:04:05Z"), repo: "me/app" });
    expect([made.version, made.notes, made.pub_date]).toEqual(["2.3.4", "", "2027-01-02T03:04:05.000Z"]);
    const files = Object.fromEntries(Object.entries(made.platforms).map(([system, { url }]) => [system, url.replace("https://github.com/me/app/releases/download/v2.3.4/", "")]));
    expect(files).toEqual({
      "windows-x86_64": ALL[0],
      "windows-x86_64-msi": ALL[0],
      "windows-x86_64-nsis": ALL[1],
      "linux-x86_64": ALL[2],
      "linux-x86_64-appimage": ALL[2],
      "linux-x86_64-deb": ALL[3],
      "linux-x86_64-rpm": ALL[4],
      "darwin-aarch64": ALL[5],
      "darwin-x86_64": ALL[5],
      "darwin-aarch64-app": ALL[5],
      "darwin-x86_64-app": ALL[5],
    });
    // The signature as it is in its file, to the last byte.
    for (const [system, { signature }] of Object.entries(made.platforms)) expect(signature).toBe(`signature of ${files[system]}\n`);
  });

  it("keeps what the release already said of itself, and makes the systems again", () => {
    const old = JSON.stringify({ version: "0.0.1", notes: "What is new", pub_date: "2026-12-22T15:15:51.000Z", platforms: { "linux-x86_64": { signature: "old", url: "old" } } });
    const made = manifest(release(ALL, { "latest.json": old }), "v2.3.4");
    expect([made.version, made.notes, made.pub_date]).toEqual(["2.3.4", "What is new", "2026-12-22T15:15:51.000Z"]);
    expect(made.platforms["linux-x86_64"].signature).toBe(`signature of ${ALL[2]}\n`);
    expect(Object.keys(made.platforms)).toHaveLength(11);
  });

  it("refuses a release that would leave a system without updates", () => {
    for (const missing of ALL) expect(() => manifest(release(ALL.filter((n) => n !== missing)), "v2.3.4"), missing).toThrow(/found 0/);
    // Two of the same kind: which one would it be?
    expect(() => manifest(release([...ALL, "GitOpen_2.3.3_amd64.deb"]), "v2.3.4")).toThrow(/found 2/);
    expect(() => manifest(release(ALL, { [`${ALL[3]}.sig`]: " \n" }), "v2.3.4")).toThrow(/empty/);
    // An installer without its signature isn't one that can update.
    expect(() => manifest(release(ALL.slice(1), { [ALL[0]]: "the installer itself" }), "v2.3.4")).toThrow(/found 0/);
  });

  it("only takes the tag of a version", () => {
    for (const tag of ["2.3.4", "v2.3", "latest", "", undefined]) expect(() => manifest(release(ALL), tag), String(tag)).toThrow(/Not a tag/);
  });
});
