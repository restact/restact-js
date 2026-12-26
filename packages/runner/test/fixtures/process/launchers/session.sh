#!/bin/sh
# An operator's launcher whose child leaves the host's process group: setsid --wait forks the command into a new
# session, keeps descriptors 0 to 2 open in it and stays until it ends, as a container engine's client does.
exec /usr/bin/setsid --wait "$@"
