#!/bin/bash
# Live trial of the portal on the real Foundry, inside the test LXC (run as root there).
# Starts a test directory (slapd in FreeIPA's layout, LDAPS, the fixture's people), seeds the
# release cache from the unpacked Foundry, and starts the built portal from a copy of the repo.
# The owner's license key comes only from /srv/tabletop/trial-owner.env, which this script
# sources into the portal's environment and never reads or prints.
set -euo pipefail
ROOT=/srv/tabletop
T=$ROOT/trial
APP=$T/app
LDAP=$T/ldap
RUN=$T/run
OWNER_ENV=$ROOT/trial-owner.env
BASE="dc=example,dc=test"
PORT_LDAP=6636

[ -f "$OWNER_ENV" ] || { echo "missing $OWNER_ENV (the owner places it)"; exit 1; }
if pgrep -f 'FoundryVTT|foundry/14.371/main.js|foundry-14.371/main.js' >/dev/null; then
  echo "a Foundry process runs already; stop it first"; exit 1
fi
mkdir -p "$T" "$RUN"
chmod 700 "$T"

# The portal as built: a copy, so syncing the work tree does not touch the running trial.
rm -rf "$APP"
cp -a "$ROOT/portal" "$APP"
test -f "$APP/dist/main.js"

# Test directory with a root account, so the trial can take bob out of the group.
rm -rf "$LDAP"; mkdir -p "$LDAP/data"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=trial-ca" \
  -keyout "$LDAP/ca.key" -out "$LDAP/ca.pem" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=127.0.0.1" -keyout "$LDAP/server.key" -out "$LDAP/server.csr" 2>/dev/null
printf 'subjectAltName=IP:127.0.0.1\n' > "$LDAP/san.ext"
openssl x509 -req -in "$LDAP/server.csr" -CA "$LDAP/ca.pem" -CAkey "$LDAP/ca.key" -CAcreateserial \
  -days 2 -extfile "$LDAP/san.ext" -out "$LDAP/server.pem" 2>/dev/null
chmod 644 "$LDAP/server.key"
ROOTPW=$(openssl rand -hex 16)
printf '%s' "$ROOTPW" > "$LDAP/rootpw"; chmod 600 "$LDAP/rootpw"
READER="uid=tabletop-reader,cn=sysaccounts,cn=etc,$BASE"
cat > "$LDAP/slapd.conf" <<CONF
modulepath /usr/lib/ldap
moduleload back_mdb
include /etc/ldap/schema/core.schema
include /etc/ldap/schema/cosine.schema
include /etc/ldap/schema/inetorgperson.schema
pidfile $LDAP/slapd.pid
TLSCACertificateFile $LDAP/ca.pem
TLSCertificateFile $LDAP/server.pem
TLSCertificateKeyFile $LDAP/server.key
database mdb
suffix "$BASE"
rootdn "cn=trial-root,$BASE"
rootpw $ROOTPW
directory $LDAP/data
maxsize 10485760
access to attrs=userPassword by anonymous auth by * none
access to dn.subtree="cn=users,cn=accounts,$BASE" attrs=entry,objectClass,uid,cn,mail by dn.exact="$READER" read by * none
access to dn.subtree="cn=groups,cn=accounts,$BASE" attrs=entry,objectClass,cn,member by dn.exact="$READER" read by * none
access to * by * none
CONF
slapadd -f "$LDAP/slapd.conf" -l "$APP/test/fixtures/ldap/seed.ldif" >/dev/null 2>&1
slapd -f "$LDAP/slapd.conf" -h "ldaps://127.0.0.1:$PORT_LDAP"
for _ in $(seq 50); do (echo > /dev/tcp/127.0.0.1/$PORT_LDAP) 2>/dev/null && break; sleep 0.1; done

# The release from the unpacked Foundry (no download in this trial).
mkdir -p "$ROOT/.cache"
[ -f "$ROOT/.cache/foundry-14.371/main.js" ] || cp -a /srv/foundry/14.371 "$ROOT/.cache/foundry-14.371"

# Spike campaigns are not portal campaigns: keep them aside.
if compgen -G "$ROOT/.local/campaigns/spike-*" >/dev/null; then
  mkdir -p "$ROOT/spike-campaigns"; mv "$ROOT"/.local/campaigns/spike-* "$ROOT/spike-campaigns/"
fi

# Trial-only test values (not the owner's): admin password and portal key.
TEST_ENV=$T/trial-test.env
umask 077
cat > "$TEST_ENV" <<ENV
TABLETOP_DATA_DIR=$ROOT/.local
TABLETOP_CACHE_DIR=$ROOT/.cache
TABLETOP_PORT=8080
TABLETOP_FOUNDRY_VERSION=14.371
TABLETOP_ADMIN_PASSWORD=$(openssl rand -hex 16)
TABLETOP_PORTAL_KEY=$(openssl rand -hex 32)
TABLETOP_LDAP_URL=ldaps://127.0.0.1:$PORT_LDAP
TABLETOP_LDAP_BIND_DN=$READER
TABLETOP_LDAP_BIND_PASSWORD=reader-test-password
TABLETOP_LDAP_USER_BASE=cn=users,cn=accounts,$BASE
TABLETOP_LDAP_GROUP_BASE=cn=groups,cn=accounts,$BASE
TABLETOP_LDAP_CA=$LDAP/ca.pem
TABLETOP_MEMBERSHIP_REFRESH_MINUTES=1
ENV

rm -f "$RUN/portal.exit"
nohup bash -c "set -a; . '$OWNER_ENV'; . '$TEST_ENV'; set +a; cd /; /usr/local/bin/node '$APP/dist/main.js'; echo \$? > '$RUN/portal.exit'" \
  >> "$RUN/portal.out" 2>&1 < /dev/null &
for _ in $(seq 100); do
  curl -fsS http://127.0.0.1:8080/healthz >/dev/null 2>&1 && { echo "portal up"; exit 0; }
  sleep 0.3
done
echo "portal did not answer /healthz"; tail -5 "$RUN/portal.out"; exit 1
