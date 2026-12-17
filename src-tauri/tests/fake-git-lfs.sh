#!/bin/sh
# Stands in for git-lfs in the tests of src/lfs.rs: its commands, its pointers and its
# folders, with a folder next to the remote as the server. Never installed anywhere.
#
# What matters behaves as git-lfs 3.x does; each part says where in its source, and was
# checked against git-lfs 3.8.1. Never change it to make a test pass.
set -eu

hash() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi | cut -c 1-64; }
storage() {
  folder=$(git config lfs.storage || true)
  case "$folder" in
    /*) echo "$folder" ;;
    *) echo "$(cd "$(git rev-parse --git-common-dir)" && pwd)/${folder:-lfs}" ;;
  esac
}
remote() { git config remote.origin.url | sed 's|^file://||'; }
is_pointer() { [ "$(wc -c < "$1")" -le 1024 ] && [ "$(wc -l < "$1")" -eq 3 ] && head -n 1 "$1" | grep -aq '^version https://git-lfs'; }
oid_of() { sed -n 's/^oid sha256://p' "$1"; }
place() { echo "$1/objects/$(echo "$2" | cut -c 1-2)/$(echo "$2" | cut -c 3-4)/$2"; }
bring() { # oid: from the server, unless it is already here
  here=$(place "$(storage)" "$1")
  [ -f "$here" ] && return
  there=$(place "$(remote)/lfs" "$1")
  [ -f "$there" ] || { echo "Object does not exist on the server: [404] $1" >&2; return 1; }
  mkdir -p "$(dirname "$here")"
  cp "$there" "$here"
}
# lfs/hook.go and commands/command_install.go: these four, in this order. One of the
# user's own stops it there, with exit 2; the filters are already set by then.
write_hooks() {
  hooks=$(git rev-parse --git-path hooks)
  mkdir -p "$hooks"
  for name in pre-push post-checkout post-commit post-merge; do
    if [ -f "$hooks/$name" ] && ! grep -q 'git lfs' "$hooks/$name"; then
      printf 'Hook already exists: %s\n\n' "$name" >&2
      sed 's/^/\t/' "$hooks/$name" >&2
      printf '\nTo resolve this, either:\n  1: run `git lfs update --manual` for instructions on how to merge hooks.\n  2: run `git lfs update --force` to overwrite your hook.\n' >&2
      return 2
    fi
    cat > "$hooks/$name" <<HOOK
#!/bin/sh
command -v git-lfs >/dev/null 2>&1 || { echo >&2 "This repository is configured for Git LFS but 'git-lfs' was not found on your path."; exit 2; }
git lfs $name "\$@"
HOOK
    chmod +x "$hooks/$name"
  done
}

command=${1:-}
[ $# -eq 0 ] || shift
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT

case "$command" in
  version) echo "git-lfs/0.0.0 (fake)" ;;
  install)
    [ "$1" = --local ]
    git config --local filter.lfs.clean 'git-lfs clean -- %f'
    git config --local filter.lfs.smudge 'git-lfs smudge -- %f'
    git config --local filter.lfs.required true
    write_hooks || exit 2
    ;;
  clean)
    cat > "$tmp"
    if [ ! -s "$tmp" ] || is_pointer "$tmp"; then cat "$tmp"; exit; fi
    oid=$(hash < "$tmp")
    to=$(place "$(storage)" "$oid")
    mkdir -p "$(dirname "$to")"
    [ -f "$to" ] || cp "$tmp" "$to"
    printf 'version https://git-lfs.github.com/spec/v1\noid sha256:%s\nsize %d\n' "$oid" "$(wc -c < "$tmp")"
    ;;
  smudge)
    # commands/command_smudge.go and lfs/gitfilter_smudge.go.
    cat > "$tmp"
    if ! is_pointer "$tmp"; then cat "$tmp"; exit; fi
    # GIT_LFS_SKIP_SMUDGE: the pointer, even if its content is here.
    if [ -n "${GIT_LFS_SKIP_SMUDGE:-}" ] && [ "${GIT_LFS_SKIP_SMUDGE}" != 0 ]; then cat "$tmp"; exit; fi
    if bring "$(oid_of "$tmp")"; then cat "$(place "$(storage)" "$(oid_of "$tmp")")"; exit; fi
    # A download that fails writes the pointer, and fails unless told to skip errors
    # (GIT_LFS_SKIP_DOWNLOAD_ERRORS, or lfs.skipdownloaderrors).
    cat "$tmp"
    echo "Error downloading object: $2 ($(oid_of "$tmp" | cut -c 1-7)): Smudge error: remote missing object" >&2
    if [ -n "${GIT_LFS_SKIP_DOWNLOAD_ERRORS:-}" ] || [ "$(git config --type=bool lfs.skipdownloaderrors || true)" = true ]; then exit 0; fi
    exit 2
    ;;
  fetch)
    # commands/command_fetch.go: the objects of HEAD, progress on stdout, and exit 2 if
    # some couldn't be fetched.
    failed=0 done=0
    git ls-tree -r HEAD | cut -c 13-52 > "$tmp"
    while read -r blob; do
      oid=$(git cat-file blob "$blob" | head -c 1000 | sed -n 's/^oid sha256://p')
      [ -n "$oid" ] || continue
      if ! bring "$oid" 2>/dev/null; then
        echo "error transferring \"$oid\": [0] remote missing object $oid" >&2
        failed=2
        continue
      fi
      done=$((done + 1))
      [ -z "${GIT_LFS_FORCE_PROGRESS:-}" ] || printf 'Downloading LFS objects:  50%% (%d/9), 1.2 MB | 3.0 MB/s   \r' "$done"
      sleep "${FAKE_LFS_SLOW:-0.2}"
    done < "$tmp"
    [ $failed = 0 ] || echo "error: failed to fetch some objects from '$(remote)'" >&2
    exit $failed
    ;;
  checkout)
    # commands/command_checkout.go: the files of the index whose content is here, if on
    # disk they are their pointer or missing. Names after "--" are patterns ("\[" for a
    # bracket); without them, every file, also those deleted. Exit 0 if one is skipped.
    [ "${1:-}" != -- ] || shift
    cd "$(git rev-parse --show-toplevel)"
    git ls-files -z | tr '\0' '\n' > "$tmp"
    written=$(mktemp)
    while read -r file; do
      if [ $# -gt 0 ]; then
        wanted=no
        for pattern in "$@"; do
          # shellcheck disable=SC2254
          case "$file" in $pattern) wanted=yes ;; esac
        done
        [ $wanted = yes ] || continue
      fi
      pointer=$(git cat-file blob ":$file" | head -c 1000)
      oid=$(printf %s "$pointer" | sed -n 's/^oid sha256://p')
      [ -n "$oid" ] || continue
      [ ! -f "$file" ] || is_pointer "$file" || continue
      from=$(place "$(storage)" "$oid")
      if [ -f "$from" ]; then cat "$from" > "$file" && echo "$file" >> "$written"; else echo "Skipped checkout for \"$file\", content not local. Use fetch to download." >&2; fi
    done < "$tmp"
    # As commands/pull.go (its gitIndexer): the index takes the files written, through the filter.
    git update-index -q --refresh --stdin < "$written" >/dev/null 2>&1 || true
    rm -f "$written"
    ;;
  track)
    literal=no
    [ "$1" != --filename ] || { literal=yes; shift; }
    [ "$1" = -- ] && shift
    # It tries, and says nothing if it can't (commands/command_track.go).
    write_hooks 2>/dev/null || true
    for pattern in "$@"; do
      [ $literal = no ] || pattern=$(printf %s "$pattern" | sed 's/[][*?]/\\&/g')
      printf '%s filter=lfs diff=lfs merge=lfs -text\n' "$(printf %s "$pattern" | sed 's/ /[[:space:]]/g')" >> .gitattributes
    done
    ;;
  untrack)
    [ "$1" = -- ] && shift
    [ -f .gitattributes ] || exit 0
    line="$(printf %s "$1" | sed 's/ /[[:space:]]/g') "
    awk -v line="$line" 'index($0, line) != 1' .gitattributes > "$tmp"
    cat "$tmp" > .gitattributes
    ;;
  post-checkout | post-commit | post-merge) ;;
  pre-push)
    cat > "$tmp"
    to="$(remote)/lfs"
    mkdir -p "$to"
    [ ! -d "$(storage)/objects" ] || cp -R "$(storage)/objects" "$to/"
    [ -z "${GIT_LFS_FORCE_PROGRESS:-}" ] || printf 'Uploading LFS objects: 100%% (1/1), 1.2 MB | 3.0 MB/s, done.\n'
    ;;
  *) echo "the fake git-lfs doesn't have: $command" >&2; exit 1 ;;
esac
