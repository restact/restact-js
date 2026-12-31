#!/bin/sh
# An operator's end for one child: SIGKILL to every process of the id, then at most 1 s until none is left. Exit 0, also
# when it finds none.
# Only a process with the exact argument is signalled, so nothing but the test's own child matches. The pattern goes to
# grep on its stdin: on grep's own command line it would match grep.
case $1 in
"" | *[!0-9a-f]*) exit 2 ;;
*) ;;
esac
want=--restact-id=$1
start=$(/usr/bin/date +%s%N)
while :; do
  found=
  # grep exits 1 when nothing matches, which is the answer wanted. The glob is grep's files: the pattern is on stdin.
  # shellcheck disable=SC2062
  files=$(printf '%s\n' "$want" | /usr/bin/grep --files-with-matches --line-regexp --null-data --fixed-strings --no-messages --file=- /proc/[0-9]*/cmdline) || true
  for file in $files; do
    pid=${file#/proc/}
    pid=${pid%/cmdline}
    [ "$pid" -gt 1 ] && found="$found $pid"
  done
  [ -z "$found" ] && break
  now=$(/usr/bin/date +%s%N)
  [ $((now - start)) -ge 1000000000 ] && break
  for pid in $found; do
    kill -KILL "$pid" 2>/dev/null
  done
  /bin/sleep 0.01
done
exit 0
