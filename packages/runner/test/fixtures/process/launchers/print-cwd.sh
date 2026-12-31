#!/bin/sh
# A launcher that prints its working directory to stderr and exits 0 before the child runs. The limit shell does its own
# cd / later, so this shows the directory the spawn itself gave the process it started.
pwd -P >&2
exit 0
