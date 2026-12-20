#!/usr/bin/env bash
# Starts the image with rootless Podman and the options OpsTend gives a container (its
# own user namespace, all capabilities dropped but OpsTend's fixed five, read-only root,
# a 64 MB /tmp, named volumes, no network in its sandbox) and the sandbox's throwaway
# settings, then runs a one-off command beside it the way OpsTend runs an adapter's
# actions (opstend workloads/plan.py: --userns=container:, --volumes-from, its own
# entrypoint).
#
#   scripts/ci-podman.sh IMAGE
set -euo pipefail

IMAGE=${1:?usage: ci-podman.sh IMAGE}
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=scripts/lib.sh
. "$HERE/lib.sh"
P=tabletop-podman

cleanup() {
  podman rm -f "$P" >/dev/null 2>&1 || true
  podman volume rm -f "$P-data" "$P-cache" >/dev/null 2>&1 || true
  if [ -n "${WORK:-}" ]; then rm -rf "$WORK"; fi
}
trap cleanup EXIT
cleanup
WORK=$(mktemp -d)

sandbox_env "$WORK/sandbox.env"
podman run --detach --replace --name "$P" \
  --cap-drop=ALL --cap-add=CHOWN,SETUID,SETGID,FOWNER,DAC_OVERRIDE \
  --security-opt=no-new-privileges --userns=auto \
  --cpus=2 --memory=1536m --pids-limit=1024 --read-only "--tmpfs=/tmp:rw,size=64m" \
  --network=none \
  --volume "$P-data:/data:Z" --volume "$P-cache:/data/cache:Z" \
  --env-file "$WORK/sandbox.env" "$IMAGE" >/dev/null
wait_healthy podman "$P" 120
ok "rootless Podman, user namespace, read-only, sandbox settings: /healthz answers"
podman top "$P" huser user args | head -5

# A one-off command beside the service, as OpsTend runs an action: same user namespace,
# same volumes, read-only, no capabilities, its own entrypoint.
oneoff=(podman run --rm --userns=container:"$P" --volumes-from "$P" --read-only --cap-drop=ALL --network=none)
uid=$("${oneoff[@]}" '--entrypoint=["/usr/local/bin/node"]' "$IMAGE" \
  -e 'const fs=require("node:fs"); fs.accessSync("/data", fs.constants.W_OK); console.log(process.getuid())')
[ "$uid" = 1000 ] || fail "a one-off command does not see /data writable as 1000"
ok "a one-off command runs as 1000 with the service's data volume"
# The adapter's two actions, as OpsTend runs them: command[0] as the entrypoint.
"${oneoff[@]}" '--entrypoint=["/usr/local/bin/node"]' "$IMAGE" /app/dist/ctl.js status > "$WORK/status.json" \
  || { cat "$WORK/status.json"; fail "the status action failed"; }
python3 - "$WORK/status.json" <<'PY' || fail "the status action's answer is not what the adapter expects"
import json, sys
d = json.load(open(sys.argv[1]))
assert d["format"] == 1, d
data = d["data"]
assert isinstance(data["tables"], list), data
for t in data["tables"]:
    assert {"n", "campaign", "state", "license"} <= set(t), t
    assert t["state"] in {"running", "free", "busy", "memory", "setup", "loading", "stopping"}, t
    assert t["campaign"] is None or t["state"] == "running", t
assert "state" in data["release"] and "state" in data["dnd5e"], data
PY
ok "the status action answers in OpsTend's panel envelope: tables, release, dnd5e"
"${oneoff[@]}" '--entrypoint=["/usr/local/bin/node"]' "$IMAGE" /app/dist/ctl.js unload-all > "$WORK/unload.json" \
  || { cat "$WORK/unload.json"; fail "the unload-all action failed"; }
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["format"] == 1 and "data" in d, d' "$WORK/unload.json" \
  || fail "the unload-all action's answer is not OpsTend's panel envelope"
ok "the unload-all action answers in OpsTend's panel envelope"

start=$(date +%s)
podman stop --time 35 "$P" >/dev/null
took=$(( $(date +%s) - start ))
code=$(podman inspect -f '{{.State.ExitCode}}' "$P")
[ "$code" = 0 ] || { podman logs "$P" >&2; fail "stopped with exit code $code"; }
ok "SIGTERM under Podman: exit 0 after ${took} s"

printf '\nall podman checks passed\n'
