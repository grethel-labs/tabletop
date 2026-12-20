#!/bin/bash
# Takes bob out of the test directory's tabletop group (the next membership refresh blocks him).
set -euo pipefail
L=/srv/tabletop/trial/ldap
BASE="dc=example,dc=test"
LDAPTLS_CACERT=$L/ca.pem ldapmodify -H ldaps://127.0.0.1:6636 -x -D "cn=trial-root,$BASE" -y "$L/rootpw" >/dev/null <<LDIF
dn: cn=tabletop,cn=groups,cn=accounts,$BASE
changetype: modify
delete: member
member: uid=bob,cn=users,cn=accounts,$BASE
LDIF
echo "bob removed from tabletop"
