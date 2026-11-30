#!/usr/bin/env bash
# Production entrypoint: runs the compiled backend and the built web UI as
# direct children of this shell. Going through `yarn` instead leaves several
# idle yarn/node wrapper processes resident for the life of the container.
# Expects `yarn backend prisma generate`, `yarn backend build` and
# `yarn web build` to have run already (the Dockerfile does all three).
cd "$(dirname "$0")/.." || exit 1

(cd backend && exec node dist/index.js) &
(PORT=3000 exec node web/build/index.js) &

trap 'kill $(jobs -p) 2>/dev/null' TERM INT
# Exit as soon as either process dies so the container restart policy kicks in.
wait -n
code=$?
kill $(jobs -p) 2>/dev/null
exit "$code"
