#!/usr/bin/env bash
# Adds OpenUI at vendor/openui as a squashed git subtree, without the media folders
# that make up most of its size and that the renderer build does not read.
set -euo pipefail

repo=${OPENUI_REPO:-https://github.com/djsdev-org/openui}
ref=${OPENUI_REF:-main}
read -r -a skip <<<"${OPENUI_SKIP:-docs/public assets}"
prefix=vendor/openui

cd "$(git rev-parse --show-toplevel)"
if [ -e "$prefix" ]; then
  echo "$prefix is already here. To update it: git rm -rq $prefix && rm -rf $prefix," \
    "commit, then run this again." >&2
  exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
  echo "Commit or stash your changes first: git subtree needs a clean working tree." >&2
  exit 1
fi

clone=$(mktemp -d)
trap 'rm -rf "$clone"' EXIT
export GIT_LFS_SKIP_SMUDGE=1
git clone --quiet --depth 1 --filter=blob:none --no-checkout --branch "$ref" "$repo" "$clone"
upstream=$(git -C "$clone" rev-parse HEAD)
git -C "$clone" read-tree HEAD
git -C "$clone" rm -r --quiet --cached --ignore-unmatch -- "${skip[@]}"
lean=$(git -C "$clone" commit-tree "$(git -C "$clone" write-tree)" \
  -m "openui $upstream without: ${skip[*]}")
git -C "$clone" checkout --quiet -B lean "$lean"
# The clone holds every object of the lean tree, so the one warning git prints about
# serving from a partial clone does not apply; any other message still shows.
git fetch --quiet --no-tags "$clone" lean 2> >(grep -v 'lazy fetching disabled' >&2)
git subtree add --squash --prefix="$prefix" FETCH_HEAD -m "chore(vendor): add OpenUI subtree

Source: $repo at $upstream
Left out: ${skip[*]}"
echo "Added OpenUI ${upstream:0:12} at $prefix. Next: make openui-bundle"
