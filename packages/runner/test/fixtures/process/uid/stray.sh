#!/bin/sh
# Runs under the uid preset between setpriv and the limit shell (process-uid-end.test.ts, 6c.E06), so it has the slot's
# ids. It leaves one stray, sh -c 'sleep 30; :' restact-stray-<token>: the sleep bounds the stray at 30 s even if every
# kill fails, and the trailing ":" keeps the shell from exec-ing sleep, so the marker stays on a command line. The marker
# is built here from the token in $1, so no command line of setpriv or this script holds it whole, and the test's own
# search for it cannot match them or itself. The stray's descriptors point at /dev/null so it holds no pipe of the host.
# The script writes nothing: the package root is bound read-only.
marker="restact-stray-$1"
shift
/bin/sh -c 'sleep 30; :' "$marker" </dev/null >/dev/null 2>&1 &
exec "$@"
