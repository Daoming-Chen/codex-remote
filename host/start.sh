#!/bin/sh
set -eu

host_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
if ! node --version >/dev/null 2>&1; then
  echo 'Node.js 24 or later is required.' >&2
  exit 1
fi
if [ ! -f "$host_dir/daemon.mjs" ]; then
  node "$host_dir/../scripts/build-host-daemon.mjs"
fi
exec node "$host_dir/daemon.mjs" start "$@"
