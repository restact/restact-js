#!/bin/sh
# A launcher whose stack limit (4 MiB, in KiB, soft and hard together) is below the 8 MiB the limit shell sets, the
# bytes the host compares: the shell's `ulimit -s 8192` has to fail and say so. The shell and its children inherit it.
# shellcheck disable=SC3045 # -s is in dash, bash and busybox ash; the lint runs with -s sh
ulimit -s 4096
exec "$@"
