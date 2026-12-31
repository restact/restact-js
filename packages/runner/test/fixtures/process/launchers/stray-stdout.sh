#!/bin/sh
# A launcher that writes one byte to the channel before the child runs: the host's codec has to see a fault ahead of
# the hello, and the start has to be refused. Used as the prefix ["/bin/sh", <this file>].
printf 'x'
exec "$@"
