#!/bin/sh
# ci-bounded.sh <image> <user|root> <tasks> <memory in MiB> <seconds> <command>...: runs the command in a scope of its own,
# and ends whatever is left in the scope afterwards.
set -eu
dir=$(dirname "$0")
/bin/sh "$dir/ci-hosted-only.sh" "$1" || exit 1
who=$2
tasks=$3
mib=$4
seconds=$5
shift 5
bytes=$((mib * 1048576))
set -- /usr/bin/env "GITHUB_ACTIONS=${GITHUB_ACTIONS:-}" "RUNNER_ENVIRONMENT=${RUNNER_ENVIRONMENT:-}" \
  /bin/sh "$dir/ci-own-limits.sh" "$tasks" "$bytes" /usr/bin/timeout -k 10 "$seconds" "$@"
case $who in
  root) ;;
  user)
    uid=$(id -u)
    gid=$(id -g)
    set -- /usr/bin/setpriv --reuid="$uid" --regid="$gid" --init-groups /usr/bin/env "HOME=$HOME" "$@"
    ;;
  *)
    echo "ci-bounded: the second argument is user or root" >&2
    exit 1
    ;;
esac
unit=restact-bounded-$$.scope
trap 'sudo systemctl stop "$unit" 2>/dev/null || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
sudo systemd-run --scope -q --unit="$unit" -p TasksMax="$tasks" -p MemoryMax="$bytes" -p MemorySwapMax=0 \
  -p RuntimeMaxSec="$((seconds + 30))" -p TimeoutStopSec=5 /usr/bin/prlimit --fsize=67108864:67108864 "$@"
