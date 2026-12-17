#!/bin/bash
# Build the Mac app of a release on this computer, signed and notarized by Apple,
# and add it to the draft that the Release workflow made for the tag.
#
#   scripts/release-macos.sh 0.3.0
#
# It needs, in ~/.gitopen-signing (or GITOPEN_SIGNING_DIR):
#   release.env        APPLE_SIGNING_IDENTITY, APPLE_API_KEY, APPLE_API_ISSUER and APPLE_API_KEY_PATH
#   updater.key and updater.password, made by scripts/new-updater-key.sh
# It builds in a clean checkout of the tag, so it doesn't matter what is being worked on here.
set -euo pipefail
version="${1:?Usage: scripts/release-macos.sh <version>}"
tag="v$version"
root="$(cd "$(dirname "$0")/.." && pwd)"
signing="${GITOPEN_SIGNING_DIR:-$HOME/.gitopen-signing}"
export PATH="/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:$PATH"

set -a
# shellcheck source=/dev/null
. "$signing/release.env"
TAURI_SIGNING_PRIVATE_KEY="$(cat "$signing/updater.key")"
TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$(cat "$signing/updater.password")"
set +a

cd "$root"
git fetch -q origin "refs/tags/$tag:refs/tags/$tag"
work="$(mktemp -d)/GitOpen-$version"
git worktree add -q --detach "$work" "$tag"
trap 'cd "$root"; git worktree remove --force "$work"' EXIT
cd "$work"
node scripts/check-versions.mjs "$tag"
pnpm install --frozen-lockfile > /dev/null
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$work/src-tauri/target}"
pnpm tauri build --target universal-apple-darwin --config src-tauri/tauri.release.conf.json

out="$CARGO_TARGET_DIR/universal-apple-darwin/release/bundle"
dmg="$out/dmg/GitOpen_${version}_universal.dmg"
app="$out/macos/GitOpen.app"
update="$work/GitOpen_universal.app.tar.gz"
cp "$out/macos/GitOpen.app.tar.gz" "$update"
cp "$out/macos/GitOpen.app.tar.gz.sig" "$update.sig"

# Tauri notarizes the app; the .dmg around it goes separately.
xcrun notarytool submit "$dmg" --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" --issuer "$APPLE_API_ISSUER" --wait
xcrun stapler staple "$dmg"

echo "--- Checks"
[ "$(defaults read "$app/Contents/Info" CFBundleShortVersionString)" = "$version" ]
lipo -info "$app/Contents/MacOS/gitopen"
spctl --assess --type execute --verbose "$app"
spctl --assess --type open --context context:primary-signature --verbose "$dmg"
xcrun stapler validate "$dmg"
# What installed apps will download holds the same notarized app.
node scripts/verify-updates.mjs "$update"
mkdir "$work/update" && tar xzf "$update" -C "$work/update"
xcrun stapler validate "$work/update/GitOpen.app"

if [ "${2:-}" = "--no-upload" ]; then
  mkdir -p "$root/dist-release" && cp "$dmg" "$update" "$update.sig" "$root/dist-release/"
  exit 0
fi

echo "--- Upload"
repo="$(git remote get-url origin)"
# The draft and its latest.json come from the workflow: both build at the same time.
until gh release download "$tag" -p latest.json -D "$work" --clobber -R "$repo" 2> /dev/null &&
  jq -e '.platforms | has("windows-x86_64") and has("linux-x86_64")' "$work/latest.json" > /dev/null; do
  echo "Waiting for Windows and Linux…"
  sleep 30
done
gh release upload "$tag" "$dmg" "$update" "$update.sig" --clobber -R "$repo"
gh release download "$tag" -p latest.json -D "$work" --clobber -R "$repo"
url="https://github.com/DanoGlez-Studio/GitOpen/releases/download/$tag/$(basename "$update")"
jq --arg url "$url" --rawfile sig "$update.sig" \
  '.platforms += (["darwin-aarch64", "darwin-x86_64", "darwin-aarch64-app", "darwin-x86_64-app"] | map({(.): {signature: $sig, url: $url}}) | add)' \
  "$work/latest.json" > "$work/new.json"
mv "$work/new.json" "$work/latest.json"
gh release upload "$tag" "$work/latest.json" --clobber -R "$repo"
echo "GitOpen $version for macOS is in the $tag draft."
