#!/bin/sh
# Everything CI checks, on this computer. Run it before pushing: the Mac is only
# checked here.
set -eu
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:$PATH"
pnpm install --frozen-lockfile
pnpm check-versions
pnpm build
pnpm test
# As on a computer where git was never set up: a test must not need the settings of this one.
settings=$(mktemp)
trap 'rm -f "$settings"' EXIT
git config --file "$settings" user.useConfigOnly true
(cd src-tauri && GIT_CONFIG_GLOBAL="$settings" GIT_CONFIG_NOSYSTEM=1 cargo test --all-targets)
pnpm e2e
