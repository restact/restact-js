#!/bin/sh
# A launcher whose data limit (100 MiB, in KiB, soft and hard together: a hard limit below the soft one is refused) is
# below the 896 MiB the tests give the shell, the least memoryLimitBytes: the shell's `ulimit -d` has to fail and say
# so. The shell and its children inherit it.
# shellcheck disable=SC3045 # -d is in dash, bash and busybox ash; the lint runs with -s sh
ulimit -d 102400
exec "$@"
