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
(cd src-tauri && cargo test --all-targets)
pnpm e2e
