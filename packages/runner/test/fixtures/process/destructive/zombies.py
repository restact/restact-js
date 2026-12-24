# 8.X02: fork up to 40 times without waiting, so that each fork stays a zombie, and say how the last try ended.
# Usage: zombies.py uid - <deadline ns>, or zombies.py bubblewrap <host pid namespace> <deadline ns>.
# At most 41 processes, zombies included, at most 10 s.
import errno
import os
import select
import signal
import sys
import time

MAX_LIFE_NS = 10 * 10**9
MAX_FORKS = 40
# The slots of line D3's range, from RESTACT_UID_BASE=300000.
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
    # Before any fork: not root, a slot's uid or a bubblewrap sandbox, a near deadline.
    if 0 in os.getresuid():
        refuse("root")
    if len(sys.argv) < 4:
        refuse("arguments")
    if sys.argv[1] == "uid":
        if any(uid not in SLOT_UIDS for uid in os.getresuid()):
            refuse("uid-not-a-slot")
    elif sys.argv[1] == "bubblewrap":
        host = sys.argv[2]
        if not (host.startswith("pid:[") and host.endswith("]") and host[5:-1].isdigit()):
            refuse("host-namespace")
        if os.readlink("/proc/self/ns/pid") == host:
            refuse("host-pid-namespace")
        # The host's value is only an argument, so the sandbox's own init is read as well.
        with open("/proc/1/comm") as comm:
            if comm.read().strip() != "bwrap":
                refuse("pid-1-is-not-bwrap")
    else:
        refuse("mode")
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
    forks = 0
    last = "ok"
    for _ in range(MAX_FORKS):
        try:
            child = os.fork()
        except OSError as error:
            last = errno.errorcode.get(error.errno, "?")
            break
        if child == 0:
            os._exit(0)
        forks += 1
    os.write(1, ("forks %d %s\n" % (forks, last)).encode())
    # The zombies stay until the test has counted them and closes the input.
    read_line(deadline)
    os._exit(0)


main()
