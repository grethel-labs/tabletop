#!/bin/bash
# Starts the built portal for the README screenshots, inside the test LXC (run as root there):
# the fake Foundry from test/fixtures, the fixture's test directory and two made-up license keys,
# in a data folder of its own (/srv/tabletop/shots), so no real license, key or table is used.
# Needs the trial's test directory (slapd) from up.sh, or starts it the same way.
set -euo pipefail
ROOT=/srv/tabletop
S=$ROOT/shots
APP=$S/app
BASE="dc=example,dc=test"
LDAP=$ROOT/trial/ldap
PORT_LDAP=6636

if pgrep -f '^/usr/local/bin/node .*/dist/main.js' >/dev/null; then echo "a portal runs already; stop it first"; exit 1; fi
rm -rf "$S"; mkdir -p "$S/run"; chmod 700 "$S"
cp -a "$ROOT/portal" "$APP"
test -f "$APP/dist/main.js"
# The fake Foundry imports packages from the repo's node_modules.
ln -s "$APP/node_modules" "$S/node_modules"

# The test directory: the fixture's people (alice, bob, carol), over LDAPS with its own CA.
if ! (echo > /dev/tcp/127.0.0.1/$PORT_LDAP) 2>/dev/null; then
  rm -rf "$LDAP"; mkdir -p "$LDAP/data"
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=shots-ca" -keyout "$LDAP/ca.key" -out "$LDAP/ca.pem" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=127.0.0.1" -keyout "$LDAP/server.key" -out "$LDAP/server.csr" 2>/dev/null
  printf 'subjectAltName=IP:127.0.0.1\n' > "$LDAP/san.ext"
  openssl x509 -req -in "$LDAP/server.csr" -CA "$LDAP/ca.pem" -CAkey "$LDAP/ca.key" -CAcreateserial \
    -days 2 -extfile "$LDAP/san.ext" -out "$LDAP/server.pem" 2>/dev/null
  chmod 644 "$LDAP/server.key"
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
fi

# Data as after an install: the fake as release 14.371, dnd5e, tables 1 and 2 signed with made-up keys.
DATA=$S/data; CACHE=$S/cache
KEY1=TESTKEY0AAAAAAAAAAAAAAA1; KEY2=TESTKEY0AAAAAAAAAAAAAAA2
mkdir -p "$CACHE" "$DATA/shared/systems/dnd5e" "$DATA/tables/1/Config" "$DATA/tables/2/Config"
cp -a "$APP/test/fixtures/fake-foundry" "$CACHE/foundry-14.371"
printf '{"id":"dnd5e","title":"Dungeons & Dragons Fifth Edition","version":"6.1.2"}' > "$DATA/shared/systems/dnd5e/system.json"
for n in 1 2; do
  key=KEY$n
  printf '{"host":"shots","license":"%s","version":"11.293","time":"2026-12-20T00:00:00Z","signature":"fake"}' "${!key}" \
    > "$DATA/tables/$n/Config/license.json"
done

umask 077
cat > "$S/shots.env" <<ENV
TABLETOP_DATA_DIR=$DATA
TABLETOP_CACHE_DIR=$CACHE
TABLETOP_PORT=8080
TABLETOP_FOUNDRY_VERSION=14.371
TABLETOP_PUBLIC_URL=https://tabletop.example.org
TABLETOP_LICENSE_KEYS=$KEY1,$KEY2
TABLETOP_ADMIN_PASSWORD=admin-test-password-for-screenshots
TABLETOP_PORTAL_KEY=portal-key-for-the-screenshots-0123456789
TABLETOP_LDAP_URL=ldaps://127.0.0.1:$PORT_LDAP
TABLETOP_LDAP_BIND_DN=uid=tabletop-reader,cn=sysaccounts,cn=etc,$BASE
TABLETOP_LDAP_BIND_PASSWORD=reader-test-password
TABLETOP_LDAP_USER_BASE=cn=users,cn=accounts,$BASE
TABLETOP_LDAP_GROUP_BASE=cn=groups,cn=accounts,$BASE
TABLETOP_LDAP_CA=$LDAP/ca.pem
ENV
nohup bash -c "set -a; . '$S/shots.env'; set +a; cd '$S'; exec /usr/local/bin/node '$APP/dist/main.js'" \
  >> "$S/run/portal.out" 2>&1 < /dev/null &
for _ in $(seq 100); do
  curl -fsS http://127.0.0.1:8080/healthz >/dev/null 2>&1 && { echo "portal up"; exit 0; }
  sleep 0.3
done
echo "portal did not answer /healthz"; tail -5 "$S/run/portal.out"; exit 1
