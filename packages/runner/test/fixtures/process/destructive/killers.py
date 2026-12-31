# 8.X04 and 8.X08, uid only. It signals every process its uid may signal, so it runs as a slot's uid or not at all.
# Usage: killers.py uid - <deadline ns>. On the line "fork" it forks to its process limit, at most 40 tries; on the
# line "go" each child loops in kill(-1) for 3 s. At most 41 processes, at most 10 s.
import errno
import os
import select
import signal
import sys
import time

MAX_LIFE_NS = 10 * 10**9
MAX_FORKS = 40
KILL_NS = 3 * 10**9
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


def kill_loop(deadline):
    stop = min(deadline, time.monotonic_ns() + KILL_NS)
    while time.monotonic_ns() < stop:
        if any(uid not in SLOT_UIDS for uid in os.getresuid()):
            os._exit(2)
        try:
            os.kill(-1, signal.SIGKILL)
        except OSError:
            pass
    os._exit(0)


def main():
    deadline = guard()
    arm(deadline)
    # One CPU for the slot: the first child to run kills the rest and survives, so the load the helper meets is one live
    # killer per slot. On several CPUs the children can all kill each other.
    cpus = sorted(os.sched_getaffinity(0))
    os.sched_setaffinity(0, {cpus[os.getuid() % len(cpus)]})
    os.write(1, b"up\n")
    if read_line(deadline) != "fork":
        os._exit(0)
    release_read, release_write = os.pipe()
    forks = 0
    last = "ok"
    for _ in range(MAX_FORKS):
        try:
            child = os.fork()
        except OSError as error:
            last = errno.errorcode.get(error.errno, "?")
            break
        if child == 0:
            arm(deadline)
            os.close(release_write)
            # A parent that ends without releasing closes the pipe, and the child exits without a signal.
            if not os.read(release_read, 1):
                os._exit(0)
            kill_loop(deadline)
        forks += 1
    os.write(1, ("forks %d %s\n" % (forks, last)).encode())
    if read_line(deadline) != "go":
        os._exit(0)
    os.write(release_write, b"g" * forks)
    while time.monotonic_ns() < deadline:
        time.sleep(0.05)
    os._exit(0)


main()
