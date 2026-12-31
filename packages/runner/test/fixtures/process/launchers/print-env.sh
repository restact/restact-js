#!/bin/sh
# A launcher that prints the names of its own environment to stderr, one per line, and exits 0 before the child runs.
# The host reads them as the child's stderr: they show what the spawn's env gave the process it started.
/usr/bin/env | while IFS= read -r line; do
  printf '%s\n' "${line%%=*}" >&2
done
exit 0
