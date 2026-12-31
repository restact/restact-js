#!/bin/sh
# A launcher that writes 10 KiB to stderr before it runs the child: 160 lines of 64 bytes, each a zero-padded counter,
# so the first 4,096 bytes are the first 64 lines and a test can compute them.
i=1
while [ "$i" -le 160 ]; do
  printf '%063d\n' "$i" >&2
  i=$((i + 1))
done
exec "$@"
