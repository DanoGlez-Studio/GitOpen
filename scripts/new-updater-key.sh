#!/bin/sh
# Create the key that signs GitOpen's updates and give it to the release workflow.
# Run it once, yourself. Every installed app trusts only this key: if it is lost,
# they can never update themselves again, so keep a copy of both files somewhere safe.
set -eu
cd "$(dirname "$0")/.."
dir="${GITOPEN_SIGNING_DIR:-$HOME/.gitopen-signing}"
key="$dir/updater.key"
pass="$dir/updater.password"

if [ -e "$key" ]; then
  echo "There is already a key in $key. It is not replaced."
else
  umask 077
  mkdir -p "$dir"
  openssl rand -hex 32 > "$pass"
  pnpm --silent tauri signer generate --ci -w "$key" -p "$(cat "$pass")" > /dev/null
  echo "Created $key"
fi

repo="$(git remote get-url origin)"
gh secret set TAURI_SIGNING_PRIVATE_KEY -R "$repo" < "$key"
tr -d '\n' < "$pass" | gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD -R "$repo"
echo "Done. Keep a copy of $key and $pass outside this computer."
