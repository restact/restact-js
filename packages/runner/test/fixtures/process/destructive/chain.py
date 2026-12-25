# 8.X03, uid only: each process forks one successor and exits, so that at most two are alive.
# Usage: chain.py uid - <deadline ns>. It writes "up" and waits for the line "go"; end of input ends it. Then the chain
# runs. A fork that fails with EAGAIN is tried again after 1 ms, since each generation stays a zombie, which counts
# against the task limit, until it is reaped. It ends after 3 s or 5,000 generations, a failed fork counted as one.
# A chain that stops itself in its loop says why in one line: "end deadline", "end generations" or "end <errno>".
# SIGALRM ends a process without a line, so that a full pipe cannot hold it past its deadline.
import errno
import os
import select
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


def end(why):
    os.write(1, ("end %s\n" % why).encode())
    os._exit(0)


def arm(deadline):
    # A timer ends the process at the deadline even inside a blocked call. fork clears timers, so each child arms anew.
    left = deadline - time.monotonic_ns()
    if left <= 0:
        end("deadline")
    signal.signal(signal.SIGALRM, signal.SIG_DFL)
    signal.setitimer(signal.ITIMER_REAL, left / 1e9)

def identity_map(path):
    # kill compares kernel ids, and getresuid gives the ids as this user namespace maps them, so only the initial
    # namespace's map passes. A map is written once and no fixture calls unshare or setns, so one read holds for good.
    try:
        with open(path) as ids:
            lines = ids.read(256).splitlines()
    except (OSError, ValueError):
        return False
    return len(lines) == 1 and lines[0].split() == ["0", "0", "4294967295"]

def require_identity_maps():
    for name in ("uid_map", "gid_map"):
        if not identity_map("/proc/self/" + name):
            refuse(name + "-not-identity")

def guard():
    # Before any fork or signal: not root, a slot's uid, a near deadline. Anything else runs nothing.
    if 0 in os.getresuid():
        refuse("root")
    if len(sys.argv) < 4 or sys.argv[1] != "uid":
        refuse("mode")
    if any(uid not in SLOT_UIDS for uid in os.getresuid()):
        refuse("uid-not-a-slot")
    require_identity_maps()
    return read_deadline(sys.argv[3])


def read_line(deadline):
    # One line of standard input, or None at its end or at the deadline.
    line = b""
    while not line.endswith(b"\n"):
        left = deadline - time.monotonic_ns()
        if left <= 0 or not select.select([0], [], [], left / 1e9)[0]:
            return None
        byte = os.read(0, 1)
        if not byte or len(line) > 16:
            return None
        line += byte
    return line[:-1].decode("ascii", "replace")


def main():
    deadline = guard()
    arm(deadline)
    os.write(1, b"up\n")
    if read_line(deadline) != "go":
        os._exit(0)
    for _ in range(MAX_GENERATIONS):
        if time.monotonic_ns() >= deadline:
            end("deadline")
        try:
            child = os.fork()
        except OSError as error:
            if error.errno != errno.EAGAIN:
                end(errno.errorcode.get(error.errno, "?"))
            time.sleep(0.001)
            continue
        if child:
            os._exit(0)
        arm(deadline)
    end("generations")


main()
