#!/bin/sh
# Runs as root before redis-server: builds the ACL file from env (passwords
# never live in the repo or in redis.conf) and copies the TLS files where the
# redis user can read them, then hands over to the image's own entrypoint,
# which drops privileges to the redis user.
set -eu

: "${REDIS_API_PASSWORD:?REDIS_API_PASSWORD is required}"
: "${REDIS_WORKER_PASSWORD:?REDIS_WORKER_PASSWORD is required}"

for f in ca.crt redis.crt redis.key; do
    [ -f "/tls-src/$f" ] || { echo "missing /tls-src/$f (run scripts/redis-tls.sh)" >&2; exit 1; }
done

mkdir -p /tls /etc/redis-acl
cp /tls-src/ca.crt /tls-src/redis.crt /tls-src/redis.key /tls/
chown -R redis:redis /tls /etc/redis-acl
chmod 600 /tls/redis.key

# Both users get the same rights, scoped to BullMQ's keys (default prefix
# "bull"): everything except the dangerous commands (FLUSHALL, CONFIG, DEBUG,
# KEYS...), plus INFO, which BullMQ reads on connect to check the server
# version. Separate users so either side can be rotated/revoked alone.
# The default user is disabled: no unauthenticated access on either port.
RULES='~bull:* resetchannels +@all -@dangerous +info'
cat > /etc/redis-acl/users.acl <<EOF
user default off resetpass resetkeys resetchannels -@all
user api on >${REDIS_API_PASSWORD} ${RULES}
user worker on >${REDIS_WORKER_PASSWORD} ${RULES}
EOF
chown redis:redis /etc/redis-acl/users.acl
chmod 600 /etc/redis-acl/users.acl

exec docker-entrypoint.sh redis-server /usr/local/etc/redis/redis.conf
