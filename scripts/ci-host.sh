#!/usr/bin/env bash
# Tries bin/service as root on a machine with systemd (a CI runner or a disposable LXC):
# install, again without change, health, status, backup and restore, an upgrade that is
# not healthy and goes back, a stop that leaves no process, destroy and purge.
#
#   sudo scripts/ci-host.sh BUNDLE.tar.gz
#
# Uses examples/tabletop.env (fake values only). Removes the installation it makes.
set -euo pipefail

BUNDLE=${1:?usage: ci-host.sh BUNDLE.tar.gz}
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=scripts/lib.sh
. "$HERE/lib.sh"
[ "$(id -u)" = 0 ] || fail "run as root"
[ -d /run/systemd/system ] || fail "systemd does not run here"
WORK=$(mktemp -d)
cleanup() {
  rm -rf /etc/systemd/system/tabletop.service.d
  if [ -x /opt/tabletop/current/bin/service ]; then /opt/tabletop/current/bin/service destroy --purge >/dev/null 2>&1 || true; fi
  rm -rf "$WORK"
}
trap cleanup EXIT

tar -C "$WORK" -xzf "$BUNDLE"
release=$(find "$WORK" -mindepth 1 -maxdepth 1 -type d -name 'tabletop-*' | head -n 1)
version=${release##*/tabletop-}
service="$release/bin/service"
config="$release/examples/tabletop.env"
field() { python3 -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1"; }

# With the stand-in portal: a table process that ignores SIGTERM, for the stop below.
if [ "$(cat "$release/BUNDLE-PORTAL" 2>/dev/null)" = stub ]; then
  mkdir -p /etc/systemd/system/tabletop.service.d
  printf '[Service]\nEnvironment=TABLETOP_STUB_TABLE=1\n' > /etc/systemd/system/tabletop.service.d/stub.conf
fi

out=$("$service" apply --config "$config" --format json) || { echo "$out"; journalctl -u tabletop --no-pager | tail -n 30; fail "apply"; }
[ "$(field result <<< "$out")" = changed ] || fail "apply: $out"
ok "apply installs $version and it answers /healthz"
out=$("$service" apply --config "$config" --format json)
[ "$(field result <<< "$out")" = unchanged ] || fail "a second apply changed something: $out"
ok "a second apply changes nothing"
[ "$("$service" health --format json | field result)" = healthy ] || fail "health"
ok "health"

out=$("$service" status --format json)
[ "$(field installed <<< "$out")" = "$version" ] || fail "status: installed: $out"
[ "$(field state <<< "$out")" = active ] || fail "status: state: $out"
[ "$(field settings_mode <<< "$out")" = 600 ] || fail "status: the settings file is not 0600: $out"
[ "$(stat -c '%U %a' /etc/tabletop/tabletop.env)" = "root 600" ] || fail "the settings file is not root's 0600"
[ "$(stat -c '%U %a' /var/lib/tabletop)" = "tabletop 700" ] || fail "the data folder is not tabletop's 0700"
pid=$(systemctl show -p MainPID --value tabletop)
[ "$(ps -o user= -p "$pid" | tr -d ' ')" = tabletop ] || fail "the portal does not run as tabletop"
[ "$(readlink /opt/tabletop/current)" = "$version" ] || fail "/opt/tabletop/current"
for file in icon.svg icon-512.png logo-light.svg logo-dark.svg; do
  [ -f "/opt/tabletop/current/assets/brand/$file" ] || fail "assets/brand/$file is not installed"
done
ok "status: $version active, runs as tabletop, settings root 0600, data tabletop 0700, marks installed"

"$service" backup --to "$WORK/backup.tar.gz" --format json > /dev/null
touch /var/lib/tabletop/marker-after-backup
"$service" restore --from "$WORK/backup.tar.gz" --format json > /dev/null
[ ! -e /var/lib/tabletop/marker-after-backup ] || fail "restore left a file written after the backup"
[ -d /var/lib/tabletop/cache ] || fail "restore lost the cache folder"
[ "$("$service" health --format json | field result)" = healthy ] || fail "unhealthy after restore"
ok "backup and restore (the cache kept, a later file gone, healthy again)"

# An upgrade to a release that does not start goes back to the one before.
broken="$WORK/broken/tabletop-$version-broken"
mkdir -p "$WORK/broken"
cp -a "$release" "$broken"
sed -i "s/^  \"version\": \"[^\"]*\"/  \"version\": \"$version-broken\"/" "$broken/package.json"
echo 'process.exit(1);' > "$broken/dist/main.js"
set +e
out=$(TABLETOP_HEALTH_SECONDS=20 "$broken/bin/service" upgrade --config "$config" --format json)
code=$?
set -e
[ "$code" = 1 ] || fail "the broken upgrade exited $code: $out"
[ "$(field result <<< "$out")" = rolled_back ] || fail "the broken upgrade did not go back: $out"
[ "$(readlink /opt/tabletop/current)" = "$version" ] || fail "the previous release is not in use again"
[ "$("$service" health --format json | field result)" = healthy ] || fail "unhealthy after going back"
ls /var/lib/tabletop-backups/before-"$version"-broken-*.tar.gz > /dev/null || fail "no backup before the upgrade"
ok "an upgrade that is not healthy goes back to $version, with a backup made first"

# Stop: the unit's processes are gone, Foundry's included.
cgroup=$(systemctl show -p ControlGroup --value tabletop)
before=$(wc -l < "/sys/fs/cgroup$cgroup/cgroup.procs")
start=$(date +%s)
systemctl stop tabletop
took=$(( $(date +%s) - start ))
[ "$took" -le 35 ] || fail "the stop took $took s"
if [ -f "/sys/fs/cgroup$cgroup/cgroup.procs" ] && [ -s "/sys/fs/cgroup$cgroup/cgroup.procs" ]; then fail "processes are left after the stop"; fi
[ "$(systemctl show -p Result --value tabletop)" = success ] || fail "the stop did not end cleanly"
ok "stop: $before process(es) before, none after, in $took s"
systemctl start tabletop

"$service" destroy --format json > /dev/null
if [ -e /etc/systemd/system/tabletop.service ] || [ -e /opt/tabletop ]; then fail "destroy left the unit or the code"; fi
[ -d /var/lib/tabletop ] || fail "destroy removed the data without --purge"
"$release/bin/service" destroy --purge --format json > /dev/null
if [ -e /var/lib/tabletop ] || id tabletop > /dev/null 2>&1; then fail "destroy --purge left the data or the user"; fi
ok "destroy keeps the data; --purge removes it and the user"

printf '\nall host checks passed\n'
