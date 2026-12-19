#!/usr/bin/env bash
# Builds the OpenUI renderer from the committed vendor/openui tree and copies it into
# the package. The build runs in a short /tmp folder: it opens a socket under
# node_modules, and the system refuses a socket path longer than about 100 characters.
set -euo pipefail

prefix=vendor/openui
out=specpulse/resources/openui

cd "$(git rev-parse --show-toplevel)"
tree=$(git rev-parse --verify --quiet "HEAD:$prefix") || {
  echo "$prefix is not committed here. Run: make openui-pull" >&2
  exit 1
}

build=$(mktemp -d /tmp/openui.XXXXXX)
trap 'rm -rf "$build"' EXIT
git archive "$tree" | tar -x -C "$build"
(
  cd "$build"
  export DO_NOT_TRACK=1 OPENUI_TELEMETRY_DISABLED=1 NEXT_TELEMETRY_DISABLED=1 \
    STORYBOOK_DISABLE_TELEMETRY=1 CI=1
  pnpm install --frozen-lockfile --filter "@openuidev/browser-bundle..."
)
mkdir -p "$out"
cp "$build/packages/browser-bundle/dist/openui-bundle.min.js" \
  "$build/packages/browser-bundle/dist/openui-styles.css" "$build/LICENSE" "$out/"
echo "$tree" > "$out/built-from-tree.txt"
echo "Built $out from $prefix at tree ${tree:0:12}. Try: make demo"
