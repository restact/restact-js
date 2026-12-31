#!/bin/sh
# A launcher that ends before it runs the child: one stderr line without a newline, exit status 7. The host reads
# the line as the child's stderr and the status as the child's own.
printf '%s' 'exit-early: the launcher refused to run the child' >&2
exit 7
