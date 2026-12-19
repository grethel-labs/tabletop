#!/usr/bin/env bash
# Boots the VM image in QEMU (KVM when there is one) with cloud-init settings from
# examples/tabletop.env (fake values), lets cloud-init run bin/service apply, and waits
# for /healthz through a forwarded port. On failure it prints the serial console.
#
#   sudo scripts/ci-vm.sh IMAGE.qcow2
set -euo pipefail

IMAGE=${1:?usage: ci-vm.sh IMAGE.qcow2}
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=scripts/lib.sh
. "$HERE/lib.sh"
WORK=$(mktemp -d)
PORT=18080
trap 'if [ -f "$WORK/qemu.pid" ]; then kill "$(cat "$WORK/qemu.pid")" 2>/dev/null || true; fi; rm -rf "$WORK"' EXIT

qemu-img create -q -f qcow2 -F qcow2 -b "$(cd "$(dirname "$IMAGE")" && pwd)/$(basename "$IMAGE")" "$WORK/disk.qcow2"
cat > "$WORK/meta-data" <<META
instance-id: tabletop-ci
local-hostname: tabletop-ci
META
cat > "$WORK/user-data" <<USER
#cloud-config
write_files:
  - path: /etc/tabletop/tabletop.env
    owner: root:root
    permissions: '0600'
    encoding: b64
    content: $(base64 -w0 < "$HERE/../examples/tabletop.env")
runcmd:
  - [/opt/tabletop/current/bin/service, apply, --config, /etc/tabletop/tabletop.env, --format, json]
USER
genisoimage -quiet -output "$WORK/seed.iso" -volid cidata -joliet -rock "$WORK/user-data" "$WORK/meta-data"

accel=tcg
if [ -w /dev/kvm ]; then accel=kvm; fi
qemu-system-x86_64 -machine "q35,accel=$accel" -cpu max -m 2048 -smp 2 -display none \
  -drive "file=$WORK/disk.qcow2,if=virtio,format=qcow2" \
  -drive "file=$WORK/seed.iso,if=virtio,format=raw,readonly=on" \
  -netdev "user,id=n0,hostfwd=tcp:127.0.0.1:$PORT-:8080" -device virtio-net-pci,netdev=n0 \
  -serial "file:$WORK/serial.log" -daemonize -pidfile "$WORK/qemu.pid"
ok "QEMU started ($accel)"

for _ in $(seq 600); do
  if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/healthz" 2>/dev/null | grep -q '"ok":true'; then
    ok "the VM image booted, cloud-init ran bin/service apply, /healthz answers"
    printf '\nall VM checks passed\n'
    exit 0
  fi
  sleep 1
done
tail -n 80 "$WORK/serial.log" >&2 || true
fail "/healthz did not answer within 10 minutes"
