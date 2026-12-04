#!/bin/sh
# A launcher that puts the child out of its process group and session: setsid -f forks the command and returns at once,
# so the spawned process exits while the canary runs on under init, and the host's group kill cannot reach it. Only the
# survivor test uses it.
setsid -f "$@"
