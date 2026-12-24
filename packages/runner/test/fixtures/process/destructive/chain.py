# 8.X03, uid only: each process forks one successor and exits, so that at most two are alive.
# Usage: chain.py uid - <deadline ns>. It ends after 3 s or 5,000 generations.
import os
import signal
import sys
import time

MAX_LIFE_NS = 3 * 10**9
MAX_GENERATIONS = 5000
SLOT_UIDS = range(300000, 300004)


def refuse(why):
    os.write(1, ("refuse %s\n" % why).encode())
    os._exit(2)

def read_deadline(text):
    # CLOCK_MONOTONIC in nanoseconds, as the test's process.hrtime.bigint() gives it.
    if not (text.isascii() and text.isdigit() and len(text) <= 20):
        refuse("deadline-absent")
    left = int(text) - time.monotonic_ns()
    if left <= 0:
        refuse("deadline-passed")
    if left > MAX_LIFE_NS:
        refuse("deadline-too-far")
    return int(text)


def arm(deadline):
    # A timer ends the process at the deadline even inside a blocked call. fork clears timers, so each child arms anew.
    left = deadline - time.monotonic_ns()
    if left <= 0:
        os._exit(0)
    signal.signal(signal.SIGALRM, signal.SIG_DFL)
    signal.setitimer(signal.ITIMER_REAL, left / 1e9)

def guard():
    # Before any fork or signal: not root, a slot's uid, a near deadline. Anything else runs nothing.
    if 0 in os.getresuid():
        refuse("root")
    if len(sys.argv) < 4 or sys.argv[1] != "uid":
        refuse("mode")
    if any(uid not in SLOT_UIDS for uid in os.getresuid()):
        refuse("uid-not-a-slot")
    return read_deadline(sys.argv[3])


def main():
    deadline = guard()
    arm(deadline)
    os.write(1, b"up\n")
    for _ in range(MAX_GENERATIONS):
        if time.monotonic_ns() >= deadline:
            break
        try:
            child = os.fork()
        except OSError:
            break
        if child:
            os._exit(0)
        arm(deadline)
    os._exit(0)


main()
