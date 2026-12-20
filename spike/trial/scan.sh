#!/bin/bash
# Counts how often each secret occurs in what the portal wrote or shows. Prints names and
# counts only, never a value. Run as root in the LXC while the portal runs.
set -euo pipefail
T=/srv/tabletop/trial
files=("$T/run/portal.out" /srv/tabletop/.local/portal/audit.log)
for f in /srv/tabletop/.local/tables/*/Logs/*; do [ -f "$f" ] && files+=("$f"); done
ctl=$(cd / && TABLETOP_DATA_DIR=/srv/tabletop/.local /usr/local/bin/node "$T/app/dist/ctl.js" status)
(
  set -a
  # shellcheck source=/dev/null
  . /srv/tabletop/trial-owner.env
  # shellcheck source=/dev/null
  . "$T/trial-test.env"
  set +a
  for name in TABLETOP_LICENSE_KEYS TABLETOP_ADMIN_PASSWORD TABLETOP_PORTAL_KEY TABLETOP_LDAP_BIND_PASSWORD; do
    value=${!name}
    n=0
    for f in "${files[@]}"; do
      [ -f "$f" ] && n=$((n + $(grep -cFf <(printf "%s\n" "$value") "$f" || true)))
    done
    c=$(printf '%s' "$ctl" | grep -cFf <(printf "%s\n" "$value") || true)
    echo "$name: files $n, ctl status $c"
  done
)
