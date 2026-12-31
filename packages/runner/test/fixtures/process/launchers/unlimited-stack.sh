#!/bin/sh
# A launcher whose stack limit is unlimited, soft and hard: the limit shell's `ulimit -s 8192` has to lower both. It
# can only run where the test process's own hard stack limit is unlimited; the test skips elsewhere.
# shellcheck disable=SC3045 # -s is in dash, bash and busybox ash; the lint runs with -s sh
ulimit -s unlimited || exit 1
exec "$@"
