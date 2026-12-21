#!/usr/bin/env bash
# Shared by the CI scripts. Source it; it defines functions only.

ok() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAILED: %s\n' "$*" >&2; exit 1; }

# 48 hexadecimal characters, like the throwaway secrets of OpsTend's sandbox.
hex48() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }

# The environment OpsTend's sandbox gives the portal (opstend builder/trial.py): a
# throwaway value for every required secret, the defaults of the other settings, no
# public_url, no Directory, no OpenID Connect. Written as an env file to $1. The values
# are fake and never printed.
sandbox_env() {
  {
    echo "TABLETOP_LICENSE_KEYS=$(hex48)"
    echo "TABLETOP_FOUNDRY_USERNAME=$(hex48)"
    echo "TABLETOP_FOUNDRY_PASSWORD=$(hex48)"
    echo "TABLETOP_ADMIN_PASSWORD=$(hex48)"
    echo "TABLETOP_PORTAL_KEY=$(hex48)"
    echo "TABLETOP_FOUNDRY_VERSION=14.371"
    echo "TABLETOP_GROUP=tabletop"
    echo "TABLETOP_ADMIN_GROUPS=opstend-admins"
    echo "TABLETOP_MEMBERSHIP_REFRESH_MINUTES=15"
  } > "$1"
  chmod 600 "$1"
}

# The secret values of a settings file, one per line: only these must never be shown.
# The plain settings (group "tabletop", version, minutes) may well appear in a message.
secret_values() {
  sed -n -E 's/^TABLETOP_(LICENSE_KEYS|FOUNDRY_USERNAME|FOUNDRY_PASSWORD|ADMIN_PASSWORD|PORTAL_KEY|OIDC_CLIENT_SECRET)=(.+)$/\2/p' "$1"
}

# A request from inside the container, so the container needs no network: prints the
# body, fails unless the status is 200.
healthz_inside() { # RUNTIME CONTAINER [PORT]
  "$1" exec "$2" /usr/local/bin/node -e '
    fetch("http://127.0.0.1:" + process.argv[1] + "/healthz")
      .then(async (r) => { process.stdout.write(await r.text()); process.exit(r.status === 200 ? 0 : 1); })
      .catch(() => process.exit(1));' "${3:-8080}"
}

# Waits up to $3 seconds until /healthz answers {"ok":true}; fails with the log if the
# container stops first.
wait_healthy() { # RUNTIME CONTAINER SECONDS
  local i body
  for i in $(seq "$3"); do
    if [ "$("$1" inspect -f '{{.State.Running}}' "$2")" != true ]; then
      "$1" logs "$2" >&2 || true
      fail "the container $2 stopped (exit $("$1" inspect -f '{{.State.ExitCode}}' "$2"))"
    fi
    if body=$(healthz_inside "$1" "$2" 2>/dev/null) && [[ $body == *'"ok":true'* ]]; then
      return 0
    fi
    sleep 1
    : "$i"
  done
  "$1" logs "$2" >&2 || true
  fail "/healthz did not answer {\"ok\":true} within $3 s"
}

# Every process in the container, as "STATE COMMAND LINE" per line, read from /proc by
# the image's Node.js (the image has no ps). STATE Z is a zombie.
processes_inside() { # RUNTIME CONTAINER
  "$1" exec "$2" /usr/local/bin/node -e '
    const fs = require("node:fs");
    for (const p of fs.readdirSync("/proc").filter((d) => /^[0-9]+$/.test(d))) {
      try {
        const state = fs.readFileSync("/proc/" + p + "/stat", "utf8").replace(/^.*\) /, "")[0];
        console.log(state + " " + fs.readFileSync("/proc/" + p + "/cmdline", "utf8").split("\0").join(" "));
      } catch {}
    }'
}
zombies_inside() { # RUNTIME CONTAINER
  local procs
  procs=$(processes_inside "$1" "$2")
  grep -c '^Z' <<< "$procs" || true
}
