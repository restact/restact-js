#!/bin/sh
# ci-own-limits.sh <tasks> <memory in bytes> <command>...: runs the command only if this process's own cgroup has exactly
# these limits and no swap.
set -eu
stop() {
  echo "ci-own-limits: $1; nothing was run" >&2
  exit 1
}
[ "$#" -ge 3 ] || stop "it takes the tasks, the memory in bytes and a command"
tasks=$1
memory=$2
shift 2
path=$(/usr/bin/sed -n 's/^0:://p' /proc/self/cgroup) || stop "/proc/self/cgroup cannot be read"
case $path in
  /*) ;;
  *) stop "this process has no cgroup v2 path" ;;
esac
for want in "pids.max $tasks" "memory.max $memory" "memory.swap.max 0"; do
  file=/sys/fs/cgroup$path/${want%% *}
  have=$(/usr/bin/cat "$file") || stop "$file cannot be read"
  [ "$have" = "${want#* }" ] || stop "$file is $have, not ${want#* }"
done
echo "ci-own-limits: $tasks tasks, $memory bytes, no swap"
exec "$@"
