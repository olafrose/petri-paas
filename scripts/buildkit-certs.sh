#!/bin/sh
# Makes the certificates for mutual TLS between the worker and a BuildKit
# on another machine (the build VM, docs/operations.md):
#
#   scripts/buildkit-certs.sh DIR NAME [NAME...]
#
# NAME: the build VM's addresses or host names, as the worker's
# BUILDKIT_HOST names it (e.g. 192.168.0.73). Writes into DIR, which
# must not exist yet:
#
#   DIR/ca/       the certificate authority. Its key signs new
#                 certificates: keep it off both machines.
#   DIR/daemon/   for the build VM (ca.pem, cert.pem, key.pem)
#   DIR/client/   for the petri. host's worker (ca.pem, cert.pem, key.pem)
#
# The daemon accepts only clients with a certificate from this CA, and
# the worker only a daemon with one. Valid for DAYS days (default 1825,
# five years; set DAYS to change it); to renew, make a new set and
# replace both sides. Needs openssl.
set -eu

if [ $# -lt 2 ]; then
	sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'
	exit 2
fi
dir=$1
shift
days=${DAYS:-1825}
if [ -e "$dir" ]; then
	echo "$dir exists already: choose a new directory." >&2
	exit 1
fi
if ! command -v openssl >/dev/null; then
	echo "openssl is missing: apt install openssl" >&2
	exit 1
fi

san=""
for name in "$@"; do
	if echo "$name" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$|:'; then
		san="$san,IP:$name"
	elif echo "$name" | grep -Eq '^[A-Za-z0-9.-]+$'; then
		san="$san,DNS:$name"
	else
		echo "\"$name\" is neither an address nor a host name." >&2
		exit 2
	fi
done
san=${san#,}

umask 077
mkdir -p "$dir/ca" "$dir/daemon" "$dir/client"
key() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null; }

key "$dir/ca/key.pem"
openssl req -x509 -new -key "$dir/ca/key.pem" -days "$days" \
	-subj "/CN=petri. BuildKit CA" \
	-addext "basicConstraints=critical,CA:true,pathlen:0" \
	-addext "keyUsage=critical,keyCertSign,cRLSign" \
	-out "$dir/ca/ca.pem"

sign() { # side subject extensions
	key "$dir/$1/key.pem"
	openssl req -new -key "$dir/$1/key.pem" -subj "$2" -out "$dir/$1/req.pem"
	printf '%s\n' "basicConstraints=critical,CA:false" \
		"keyUsage=critical,digitalSignature" "$3" >"$dir/$1/ext.cnf"
	openssl x509 -req -in "$dir/$1/req.pem" -days "$days" \
		-CA "$dir/ca/ca.pem" -CAkey "$dir/ca/key.pem" -CAcreateserial \
		-extfile "$dir/$1/ext.cnf" -out "$dir/$1/cert.pem" 2>/dev/null
	rm "$dir/$1/req.pem" "$dir/$1/ext.cnf"
	cp "$dir/ca/ca.pem" "$dir/$1/ca.pem"
	openssl verify -CAfile "$dir/ca/ca.pem" "$dir/$1/cert.pem" >/dev/null
}
sign daemon "/CN=petri. BuildKit" "extendedKeyUsage=serverAuth
subjectAltName=$san"
sign client "/CN=petri. worker" "extendedKeyUsage=clientAuth"
rm -f "$dir/ca/ca.srl"

# Both sides read them as uid 1000 (the worker's node user, rootless
# BuildKit's user), which is often the account running this.
chmod 755 "$dir" "$dir/daemon" "$dir/client"
chmod 644 "$dir"/daemon/*.pem "$dir"/client/*.pem
chmod 600 "$dir/daemon/key.pem" "$dir/client/key.pem"

echo "Made in $dir, valid for $days days, for: $san"
echo "  $dir/daemon  to the build VM (BUILDKIT_CERTS there)"
echo "  $dir/client  to the petri. host (BUILDKIT_CERTS there)"
echo "  $dir/ca      somewhere safe, off both machines"
if [ "$(id -u)" != 1000 ]; then
	echo "Owned by uid $(id -u): on each machine, chown -R 1000:1000 the copied directory."
fi
