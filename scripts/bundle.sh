#!/usr/bin/env bash
# Builds the host bundle of a release: the built portal with its production
# dependencies and the installer, as OUTDIR/tabletop-VERSION.tar.gz with the top folder
# tabletop-VERSION/. bin/service in it installs exactly that folder (design I6).
#
#   scripts/bundle.sh VERSION OUTDIR
#
# Before the portal has a build script, the stand-in scripts/stub-portal is bundled
# (scripts/image-context.sh); the file BUNDLE-PORTAL in the bundle says which.
set -euo pipefail

VERSION=${1:?usage: bundle.sh VERSION OUTDIR}
OUT=${2:?usage: bundle.sh VERSION OUTDIR}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

info=$("$ROOT/scripts/image-context.sh" "$WORK/stub")
context=$(sed -n 's/^context=//p' <<< "$info")
portal=$(sed -n 's/^portal=//p' <<< "$info")

mkdir -p "$WORK/build"
tar -C "$context" --exclude=./node_modules --exclude=./.git --exclude=./dist --exclude=./.local \
  --exclude=./spike -cf - . | tar -C "$WORK/build" -xf -
(
  cd "$WORK/build"
  npm ci --no-audit --no-fund >&2
  npm pkg set "version=$VERSION"
  npm run build >&2
  npm prune --omit=dev --no-audit --no-fund >&2
  mkdir -p node_modules
  test -f dist/main.js
)

top="$WORK/out/tabletop-$VERSION"
mkdir -p "$top/bin" "$top/container" "$top/examples"
cp -a "$WORK/build/package.json" "$WORK/build/package-lock.json" "$WORK/build/dist" "$WORK/build/node_modules" "$top/"
cp "$ROOT/bin/service" "$ROOT/bin/tabletop.service" "$top/bin/"
cp "$ROOT/container/node.sha256" "$top/container/"
cp "$ROOT/examples/tabletop.env" "$top/examples/"
# The marks the portal serves; it reads them from the folder above dist/ (design I1).
mkdir -p "$top/assets"
cp -a "$ROOT/assets/brand" "$top/assets/"
for file in icon.svg icon-512.png logo-light.svg logo-dark.svg; do
  test -f "$top/assets/brand/$file" || { echo "FAILED: assets/brand/$file is missing" >&2; exit 1; }
done
for file in LICENSE README.md CHANGELOG.md SECURITY.md service.yaml; do
  if [ -f "$ROOT/$file" ]; then cp "$ROOT/$file" "$top/"; fi
done
echo "$portal" > "$top/BUNDLE-PORTAL"

mkdir -p "$OUT"
tar -C "$WORK/out" --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 \
  -czf "$OUT/tabletop-$VERSION.tar.gz" "tabletop-$VERSION"
echo "$OUT/tabletop-$VERSION.tar.gz"
