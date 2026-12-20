#!/usr/bin/env bash
# Builds a VM image (qcow2, amd64, cloud-init) from Debian's generic cloud image with
# tabletop installed by its own installer: bin/service apply --stage. No settings and
# no secret are in it; give them with cloud-init (scripts/ci-vm.sh shows how) and run
# bin/service apply --config.
#
#   sudo scripts/build-vm.sh BUNDLE.tar.gz OUTDIR
#
# Needs virt-customize (libguestfs-tools), qemu-img, curl, tar and xz. The base image is pinned by
# SHA-512 in scripts/debian-cloud.sha512.
# Output: OUTDIR/tabletop-VERSION-vm-amd64.qcow2
set -euo pipefail

BUNDLE=${1:?usage: build-vm.sh BUNDLE.tar.gz OUTDIR}
OUT=${2:?usage: build-vm.sh BUNDLE.tar.gz OUTDIR}
HERE=$(cd "$(dirname "$0")" && pwd)
version=$(basename "$BUNDLE" .tar.gz); version=${version#tabletop-}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

read -r sha file < <(grep -v '^#' "$HERE/debian-cloud.sha512")
dated=${file#debian-13-genericcloud-amd64-}; dated=${dated%.qcow2}
curl --fail --silent --show-error --location --proto '=https' --retry 3 \
  -o "$WORK/$file" "https://cloud.debian.org/images/cloud/trixie/$dated/$file"
printf '%s  %s\n' "$sha" "$WORK/$file" | sha512sum --check --status \
  || { echo "FAILED: $file does not have the pinned SHA-512" >&2; exit 1; }
echo "ok   $file has the pinned SHA-512" >&2

# Download and verify Node on the builder; the libguestfs appliance stays offline.
node_sums="$WORK/node.sha256"
tar -xOzf "$BUNDLE" "tabletop-$version/container/node.sha256" > "$node_sums"
if ! read -r node_sha node_file < <(awk '$2 ~ /^node-v[0-9]+[.][0-9]+[.][0-9]+-linux-x64[.]tar[.]xz$/ {print $1, $2; exit}' "$node_sums") ||
   [[ ! $node_sha =~ ^[0-9a-f]{64}$ ]]; then
  echo 'FAILED: missing Node.js checksum' >&2
  exit 1
fi
node_version=${node_file#node-v}; node_version=${node_version%-linux-x64.tar.xz}
curl --fail --silent --show-error --location --proto '=https' --retry 3 \
  -o "$WORK/$node_file" "https://nodejs.org/dist/v$node_version/$node_file"
printf '%s  %s\n' "$node_sha" "$WORK/$node_file" | sha256sum --check --status \
  || { echo "FAILED: $node_file does not have the pinned SHA-256" >&2; exit 1; }
mkdir "$WORK/node-v$node_version"
tar -xJf "$WORK/$node_file" -C "$WORK/node-v$node_version" --strip-components=1 --no-same-owner

# Room for the data; cloud-init grows the root file system on the first boot.
qemu-img resize "$WORK/$file" +8G >&2
export LIBGUESTFS_BACKEND=direct
virt-customize -a "$WORK/$file" --no-network \
  --run-command 'mkdir -p /opt/tabletop' \
  --copy-in "$WORK/node-v$node_version:/opt/tabletop" \
  --copy-in "$BUNDLE:/root" \
  --run-command "cd /root && tar -xzf $(basename "$BUNDLE") && tabletop-$version/bin/service apply --stage --offline-stage --format json && rm -rf $(basename "$BUNDLE") tabletop-$version" \
  --run-command "for f in icon.svg icon-512.png logo-light.svg logo-dark.svg; do test -f /opt/tabletop/$version/assets/brand/\$f || exit 1; done" \
  --run-command 'truncate -s 0 /etc/machine-id' >&2

mkdir -p "$OUT"
target="$OUT/tabletop-$version-vm-amd64.qcow2"
qemu-img convert -c -O qcow2 "$WORK/$file" "$target"
echo "ok   $(basename "$target"): tabletop $version installed and enabled, no settings" >&2
echo "$target"
