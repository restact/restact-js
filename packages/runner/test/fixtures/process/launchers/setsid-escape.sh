#!/bin/sh
# A launcher that puts the child out of its process group and session: setsid -f forks the command and returns at once,
# so the spawned process exits while the canary runs on under init, and the host's group kill cannot reach it. The host
# closes the child's stdin when the spawned process exits, and a canary exits at end of file, so the canary gets a
# stdin that never ends: a FIFO opened for reading and writing, removed once it is open. Only the survivor test uses it.
f=/tmp/restact-survivor.$$
mkfifo -m 600 "$f" || exit 1
setsid -f "$@" 0<>"$f"
rm -f "$f"
