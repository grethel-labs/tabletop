#!/bin/sh
# Runs inside the privileged Debian container of scripts/build-lxc.sh: builds the root
# file system with mmdebstrap and installs the bundle in it with bin/service apply
# --stage. Reads /in/bundle.tar.gz, writes /out/$TARGET.
# As Proxmox's own Debian template: the network comes from ifupdown, so networkd's
# wait-online (which would hold every boot for two minutes) is off, also through a preset,
# since the first boot (empty machine id) applies the presets again; and the units an
# unprivileged container cannot start are masked.
set -eu
: "${TARGET:?}" "${VERSION:?}"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q >&2
apt-get install -y -q --no-install-recommends mmdebstrap zstd ca-certificates >&2

mmdebstrap --mode=root --variant=important --architectures=amd64 \
  --include=systemd-sysv,ifupdown,iproute2,iputils-ping,netbase,ca-certificates,curl,xz-utils,less \
  --customize-hook="copy-in /in/bundle.tar.gz /root" \
  --customize-hook="chroot \"\$1\" sh -euc 'cd /root && tar -xzf bundle.tar.gz && tabletop-$VERSION/bin/service apply --stage --format json && rm -rf bundle.tar.gz tabletop-$VERSION'" \
  --customize-hook="echo tabletop > \"\$1/etc/hostname\"" \
  --customize-hook="chroot \"\$1\" sh -euc 'systemctl disable systemd-networkd-wait-online.service; systemctl mask sys-kernel-config.mount sys-kernel-debug.mount systemd-journald-audit.socket'" \
  --customize-hook="mkdir -p \"\$1/etc/systemd/system-preset\" && echo 'disable systemd-networkd-wait-online.service' > \"\$1/etc/systemd/system-preset/00-tabletop-template.preset\"" \
  --customize-hook="truncate -s 0 \"\$1/etc/machine-id\"" \
  --customize-hook="rm -f \"\$1\"/etc/ssh/ssh_host_*" \
  trixie "/out/$TARGET" http://deb.debian.org/debian >&2
