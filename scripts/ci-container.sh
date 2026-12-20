#!/usr/bin/env bash
# Tries the image with Docker the way it must run: as UID 1000, sealed (read-only root,
# no capabilities, no network), with the throwaway settings of OpsTend's sandbox.
#
#   scripts/ci-container.sh IMAGE
#
# The stop is tried with a process in the container that ignores SIGTERM. That the
# portal stops its Foundry processes (also one that ignores SIGTERM) is the portal's own
# test (test/main.test.ts).
set -euo pipefail

IMAGE=${1:?usage: ci-container.sh IMAGE}
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=scripts/lib.sh
. "$HERE/lib.sh"
P=tabletop-ci
SEALED=(--read-only "--tmpfs=/tmp:rw,size=64m" --cap-drop=ALL --security-opt=no-new-privileges
        --network none --memory=1536m --pids-limit=1024)

cleanup() {
  docker rm -f "$P" "$P-twin" "$P-bad" "$P-export" >/dev/null 2>&1 || true
  docker volume rm -f "$P-data" "$P-cache" "$P-twin-data" "$P-twin-cache" >/dev/null 2>&1 || true
  if [ -n "${WORK:-}" ]; then rm -rf "$WORK"; fi
}
trap cleanup EXIT
cleanup
WORK=$(mktemp -d)

# --- The image itself -------------------------------------------------------------
[ "$(docker image inspect -f '{{.Config.User}}' "$IMAGE")" = 1000:1000 ] || fail "the image does not run as 1000:1000"
ok "runs as 1000:1000"
entry=$(docker image inspect -f '{{json .Config.Entrypoint}}' "$IMAGE")
[ "$entry" = '["/usr/bin/tini","-g","--"]' ] || fail "entrypoint is $entry, not tini"
ok "tini is PID 1 and signals the whole process group"
for label in source revision version; do
  value=$(docker image inspect -f "{{index .Config.Labels \"org.opencontainers.image.$label\"}}" "$IMAGE")
  [ -n "$value" ] || fail "label org.opencontainers.image.$label is missing"
done
[ "$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.source"}}' "$IMAGE")" = https://github.com/grethel-labs/tabletop ] \
  || fail "label org.opencontainers.image.source is not the repository"
ok "labels source, revision and version"
image_env=$(docker image inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$IMAGE")
extra_env=$(grep -v -E '^(PATH|NODE_ENV|TABLETOP_DATA_DIR|TABLETOP_CACHE_DIR)=|^$' <<< "$image_env" || true)
if [ -n "$extra_env" ]; then
  fail "the image sets environment variables beyond PATH, NODE_ENV and the two folders"
fi
ok "no setting is baked into the image's environment"

docker create --name "$P-export" "$IMAGE" >/dev/null
docker export "$P-export" | tar -t > "$WORK/files"
docker rm "$P-export" >/dev/null
if grep -E -i '(^|/)(foundryvtt[^/]*|resources/app)(/|$)|(^|/)license\.json$|(^|/)options\.json$|\.(pem|key)$' "$WORK/files" \
    | grep -v -E '^(usr/share|etc/ssl|usr/lib/ssl)/|^app/node_modules/'; then
  fail "the image holds files of Foundry, a license or a key (above)"
fi
for path in app/dist/main.js app/package.json app/node_modules/ usr/local/bin/node usr/bin/tini \
            app/assets/brand/icon.svg app/assets/brand/icon-512.png \
            app/assets/brand/logo-light.svg app/assets/brand/logo-dark.svg; do
  grep -q -x "$path" "$WORK/files" || fail "$path is missing"
done
for path in app/src/ app/test/ app/spike/ app/.git/; do
  if grep -q -x "$path" "$WORK/files"; then fail "$path is in the image"; fi
done
ok "no Foundry, no license, no key; the built portal and its marks, without its sources and tests"

# --- Sealed, with the sandbox's settings ----------------------------------------------
sandbox_env "$WORK/sandbox.env"
docker run --detach --name "$P" "${SEALED[@]}" \
  --volume "$P-data:/data" --volume "$P-cache:/data/cache" \
  --env-file "$WORK/sandbox.env" "$IMAGE" >/dev/null
wait_healthy docker "$P" 120
ok "sealed, with OpsTend's sandbox settings (no public_url, no Directory, no internet): /healthz answers"
log=$(docker logs "$P" 2>&1)
grep -q 'listening on :8080' <<< "$log" || fail "the log does not say 'listening on :8080'"
ok "the log says it listens"
while read -r value; do
  if grep -q -F "$value" <<< "$log"; then fail "a secret value is in the log"; fi
done < <(secret_values "$WORK/sandbox.env")
ok "no secret value in the log"
[ "$(docker exec "$P" id -u)" = 1000 ] || fail "the process does not run as 1000"
[ "$(zombies_inside docker "$P")" = 0 ] || fail "a zombie process"
docker exec --detach "$P" /usr/local/bin/node -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1e9)"
sleep 1
procs=$(processes_inside docker "$P")
grep -q -F "process.on('SIGTERM'" <<< "$procs" || { echo "$procs"; fail "the process that ignores SIGTERM does not run"; }
ok "no zombie; a process that ignores SIGTERM runs beside the portal"

# --- Stop -----------------------------------------------------------------------------
start=$(date +%s)
docker stop --time 35 "$P" >/dev/null
took=$(( $(date +%s) - start ))
code=$(docker inspect -f '{{.State.ExitCode}}' "$P")
[ "$code" = 0 ] || { docker logs "$P" >&2; fail "stopped with exit code $code"; }
[ "$took" -le 30 ] || fail "the stop took ${took} s"
ok "SIGTERM: exit 0 after ${took} s, with a process that ignores SIGTERM"

# Data written before the stop is still there for the next start.
docker run --rm --volume "$P-data:/data" --entrypoint /bin/sh "$IMAGE" -c 'test -d /data/portal' \
  || fail "the data volume holds no portal folder"
docker rm "$P" >/dev/null
docker run --detach --name "$P" "${SEALED[@]}" --volume "$P-data:/data" --volume "$P-cache:/data/cache" \
  --env-file "$WORK/sandbox.env" "$IMAGE" >/dev/null
wait_healthy docker "$P" 120
docker stop --time 35 "$P" >/dev/null
ok "starts again on its own data"

# --- Writes nothing outside /data and /tmp ---------------------------------------------
docker run --detach --name "$P-twin" "--tmpfs=/tmp:rw,size=64m" --cap-drop=ALL --security-opt=no-new-privileges \
  --network none --volume "$P-twin-data:/data" --volume "$P-twin-cache:/data/cache" \
  --env-file "$WORK/sandbox.env" "$IMAGE" >/dev/null
wait_healthy docker "$P-twin" 120
sleep 5
changed=$(docker diff "$P-twin")
[ -z "$changed" ] || { echo "$changed" >&2; fail "it wrote outside /data and /tmp (above)"; }
ok "with a writable root it still writes only to /data and /tmp"

# --- Invalid configuration --------------------------------------------------------------
grep -v '^TABLETOP_ADMIN_PASSWORD=' "$WORK/sandbox.env" > "$WORK/bad.env"
set +e
docker run --name "$P-bad" "${SEALED[@]}" --env-file "$WORK/bad.env" "$IMAGE" > "$WORK/bad.log" 2>&1
code=$?
set -e
[ "$code" = 2 ] || { cat "$WORK/bad.log" >&2; fail "without admin_password the exit code is $code, not 2"; }
grep -q admin_password "$WORK/bad.log" || fail "the message does not name admin_password"
bad_log=$(cat "$WORK/bad.log")
while read -r value; do
  if grep -q -F "$value" <<< "$bad_log"; then fail "a secret value is in the message"; fi
done < <(secret_values "$WORK/bad.env")
ok "without admin_password: exit 2, the setting named, no value shown"

printf '\nall image checks passed\n'
