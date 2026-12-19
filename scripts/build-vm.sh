#!/usr/bin/env bash
# Builds a VM image (qcow2, amd64, cloud-init) from Debian's generic cloud image with
# tabletop installed by its own installer: bin/service apply --stage. No settings and
# no secret are in it; give them with cloud-init (scripts/ci-vm.sh shows how) and run
# bin/service apply --config.
#
#   sudo scripts/build-vm.sh BUNDLE.tar.gz OUTDIR
#
# Needs virt-customize (libguestfs-tools) and qemu-img. The base image is pinned by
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

# Room for the data; cloud-init grows the root file system on the first boot.
qemu-img resize "$WORK/$file" +8G >&2
export LIBGUESTFS_BACKEND=direct
virt-customize -a "$WORK/$file" --network \
  --copy-in "$BUNDLE:/root" \
  --run-command "cd /root && tar -xzf $(basename "$BUNDLE") && tabletop-$version/bin/service apply --stage --format json && rm -rf $(basename "$BUNDLE") tabletop-$version" \
  --run-command 'truncate -s 0 /etc/machine-id' >&2

mkdir -p "$OUT"
target="$OUT/tabletop-$version-vm-amd64.qcow2"
qemu-img convert -c -O qcow2 "$WORK/$file" "$target"
echo "ok   $(basename "$target"): tabletop $version installed and enabled, no settings" >&2
echo "$target"
