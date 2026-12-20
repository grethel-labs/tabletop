#!/bin/bash
# Stops the trial portal with SIGTERM and reports its exit code and the time it took; stops slapd.
set -euo pipefail
T=/srv/tabletop/trial
# The node process itself, not the bash wrapper that waits for it and records its exit code.
pid=$(pgrep -f "^/usr/local/bin/node $T/app/dist/main.js" | head -1 || true)
if [ -n "$pid" ]; then
  start=$(date +%s%N); kill -TERM "$pid"
  while kill -0 "$pid" 2>/dev/null; do sleep 0.1; done
  took=$(( ($(date +%s%N) - start) / 1000000 ))
  for _ in $(seq 20); do [ -f "$T/run/portal.exit" ] && break; sleep 0.1; done
  echo "portal exit $(cat "$T/run/portal.exit" 2>/dev/null || echo 'not recorded') after ${took} ms"
else
  echo "no portal process found"
fi
if [ -f "$T/ldap/slapd.pid" ]; then kill "$(cat "$T/ldap/slapd.pid")" 2>/dev/null || true; fi
if pgrep -f 'foundry-14.371/main.js' >/dev/null; then echo "a Foundry process is still running"; else echo "no Foundry process left"; fi
if [ -S /srv/tabletop/.local/portal/ctl.sock ]; then echo "ctl.sock still there"; else echo "ctl.sock removed"; fi
