#!/bin/sh
# Runs inside a bubblewrap sandbox, between bwrap's "--" and the limit shell (process-bwrap-end.test.ts, 6b.E06).
# It leaves exactly one stray: sh -c 'sleep 30; :' restact-stray-<token>. The sleep bounds the stray at 30 s even if
# every kill fails, and the trailing ":" keeps the shell from exec-ing sleep, so the marker stays on a command line.
# The marker is built here from the token in $1, so no command line of the outer, the init or this script holds it
# whole, and the test's own search for it cannot match them or itself. The stray's descriptors point at /dev/null so it
# holds no pipe of the host.
marker="restact-stray-$1"
shift
/bin/sh -c 'sleep 30; :' "$marker" </dev/null >/dev/null 2>&1 &
exec "$@"
