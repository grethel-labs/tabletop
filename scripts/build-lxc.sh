#!/usr/bin/env bash
# Builds a Proxmox LXC template (a Debian 13 root file system as .tar.zst) with tabletop
# installed by its own installer: bin/service apply --stage. No settings and no secret
# are in it; the unit starts once /etc/tabletop/tabletop.env has content.
#
#   scripts/build-lxc.sh BUNDLE.tar.gz OUTDIR
#
# Needs Docker: mmdebstrap runs in a privileged Debian container.
# Output: OUTDIR/tabletop-VERSION-lxc-amd64.tar.zst
set -euo pipefail

BUNDLE=${1:?usage: build-lxc.sh BUNDLE.tar.gz OUTDIR}
OUT=${2:?usage: build-lxc.sh BUNDLE.tar.gz OUTDIR}
HERE=$(cd "$(dirname "$0")" && pwd)
BUNDLE=$(cd "$(dirname "$BUNDLE")" && pwd)/$(basename "$BUNDLE")
version=$(basename "$BUNDLE" .tar.gz); version=${version#tabletop-}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
target="tabletop-$version-lxc-amd64.tar.zst"
# The same Debian as the image's base (container/Dockerfile).
base=$(sed -n 's/^ARG BASE=//p' "$HERE/../container/Dockerfile")

docker run --rm --privileged --platform linux/amd64 \
  --volume "$BUNDLE:/in/bundle.tar.gz:ro" --volume "$HERE/lxc-inside.sh:/in/build.sh:ro" --volume "$OUT:/out" \
  --env "TARGET=$target" --env "VERSION=$version" \
  "$base" /bin/sh /in/build.sh

# What the template must and must not hold.
list=$(mktemp)
trap 'rm -f "$list"' EXIT
tar --zstd -tvf "$OUT/$target" > "$list"
node=$(sed -n 's/.*node-v\([0-9.]*\)-linux-x64.*/\1/p' "$HERE/../container/node.sha256")
for path in ./opt/tabletop/current "./opt/tabletop/node-v$node/bin/node" "./opt/tabletop/$version/dist/main.js" \
            ./etc/systemd/system/tabletop.service ./etc/systemd/system/multi-user.target.wants/tabletop.service \
            ./var/lib/tabletop/ "./opt/tabletop/$version/assets/brand/icon.svg" \
            "./opt/tabletop/$version/assets/brand/icon-512.png" "./opt/tabletop/$version/assets/brand/logo-light.svg" \
            "./opt/tabletop/$version/assets/brand/logo-dark.svg"; do
  grep -q " $path\( \|$\)" "$list" || { echo "FAILED: $path is not in the template" >&2; exit 1; }
done
if grep -q ' ./etc/tabletop/tabletop.env$' "$list"; then
  echo "FAILED: the template holds a settings file" >&2; exit 1
fi
if grep -q ' ./etc/systemd/system/network-online.target.wants/systemd-networkd-wait-online.service ' "$list"; then
  echo "FAILED: systemd-networkd-wait-online would hold every boot" >&2; exit 1
fi
preset=$(tar --zstd -xOf "$OUT/$target" ./etc/systemd/system-preset/00-tabletop-template.preset 2>/dev/null || true)
[ "$preset" = 'disable systemd-networkd-wait-online.service' ] \
  || { echo "FAILED: no preset keeps systemd-networkd-wait-online off at the first boot" >&2; exit 1; }
for unit in sys-kernel-config.mount sys-kernel-debug.mount systemd-journald-audit.socket; do
  grep -q " ./etc/systemd/system/$unit -> /dev/null$" "$list" || { echo "FAILED: $unit is not masked" >&2; exit 1; }
done
echo "ok   $target: tabletop $version installed and enabled, no settings, boots as Proxmox's Debian template" >&2
echo "$OUT/$target"
