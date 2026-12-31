#!/bin/sh
# A launcher that exits 0 at once and leaves one short-lived descendant holding the child's pipes for 4 s, so the pipes
# do not close when the launcher exits. The test's own group kill ends the descendant before then.
sleep 4 &
exit 0
