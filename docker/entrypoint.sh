#!/bin/sh
set -e

if [ "$(id -u)" = 0 ]; then
    data="${STRATA_DATA_DIR:-/app/data}"
    mkdir -p "$data"
    find "$data" ! -user node -exec chown node:node {} +
    exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

exec "$@"
