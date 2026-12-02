#!/bin/sh
# A launcher whose hard data limit (100 MiB, in KiB) is below the limit shell's 384 MiB: the shell's `ulimit -d` has
# to fail and say so. The shell and its children inherit the hard limit.
# shellcheck disable=SC3045 # -H and -d are in dash, bash and busybox ash; the lint runs with -s sh
ulimit -H -d 102400
exec "$@"
