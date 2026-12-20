#!/usr/bin/env bash
# Prints the build context for container/Dockerfile, for GitHub's step outputs:
#   context=<dir>
#   portal=real|stub
# The repository root once its package.json has a "build" script (the portal, design
# I1); before that a copy of scripts/stub-portal with container/, assets/brand/ and
# LICENSE, so that the image, the installer and the builds can be tried. A release
# refuses "stub".
#
#   scripts/image-context.sh OUTDIR
set -euo pipefail

OUT=${1:?usage: image-context.sh OUTDIR}
ROOT=$(cd "$(dirname "$0")/.." && pwd)

if [ -f "$ROOT/package.json" ] && node -e '
    const p = require(process.argv[1]);
    process.exit(p.scripts && p.scripts.build ? 0 : 1)' "$ROOT/package.json"; then
  echo "context=$ROOT"
  echo "portal=real"
  exit 0
fi

rm -rf "$OUT"
mkdir -p "$OUT"
cp -R "$ROOT/scripts/stub-portal/." "$OUT/"
cp -R "$ROOT/container" "$OUT/container"
mkdir -p "$OUT/assets"
cp -R "$ROOT/assets/brand" "$OUT/assets/brand"
if [ -f "$ROOT/LICENSE" ]; then cp "$ROOT/LICENSE" "$OUT/"; fi
echo "context=$OUT"
echo "portal=stub"
