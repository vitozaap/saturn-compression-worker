#!/bin/sh
# Generates the TLS material for the queue Redis: a private CA and a server
# certificate signed by it.
#
#   scripts/redis-tls.sh <dns-name-or-ip> [more names/IPs...] [-o out-dir]
#   scripts/redis-tls.sh redis.squish.digital 203.0.113.10 -o tls
#
# Run it on your machine, then:
#   - copy ca.crt, redis.crt, redis.key to ~/saturn-queue/tls/ on the VPS
#   - put the contents of ca.crt in the API's REDIS_TLS_CA (Railway)
#   - keep ca.key OFFLINE (password manager / encrypted disk). It is only needed
#     to issue a new server cert; anyone holding it can impersonate the Redis.
#
# Every name/IP the API uses to connect must be listed: TLS checks the hostname
# against the certificate.
set -eu

OUT=tls
NAMES=""
while [ $# -gt 0 ]; do
    case "$1" in
        -o) OUT="$2"; shift 2 ;;
        *) NAMES="$NAMES $1"; shift ;;
    esac
done
[ -n "$NAMES" ] || { echo "usage: $0 <dns-name-or-ip>... [-o out-dir]" >&2; exit 1; }

SAN=""
for n in $NAMES; do
    if echo "$n" | grep -Eq '^[0-9]+(\.[0-9]+){3}$'; then SAN="$SAN,IP:$n"; else SAN="$SAN,DNS:$n"; fi
done
SAN="${SAN#,}"
CN=$(echo "$NAMES" | awk '{print $1}')

mkdir -p "$OUT"
cd "$OUT"
umask 077

if [ ! -f ca.key ]; then
    openssl req -x509 -new -nodes -newkey rsa:4096 -sha256 -days 3650 \
        -keyout ca.key -out ca.crt -subj "/CN=Squish Queue Redis CA"
else
    echo "reusing existing ca.key/ca.crt in $OUT"
fi

openssl req -new -nodes -newkey rsa:2048 -keyout redis.key -out redis.csr -subj "/CN=$CN"
printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\nkeyUsage=digitalSignature,keyEncipherment\n' "$SAN" > redis.ext
openssl x509 -req -in redis.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
    -out redis.crt -days 825 -sha256 -extfile redis.ext
rm -f redis.csr redis.ext ca.srl

chmod 644 ca.crt redis.crt
echo "done: $OUT/{ca.crt,ca.key,redis.crt,redis.key} — SAN: $SAN, server cert valid 825 days"
