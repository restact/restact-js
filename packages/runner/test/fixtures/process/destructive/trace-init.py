# 8.X01, bubblewrap only: trace one child of its own as the control, then trace the sandbox's pid 1 and hold it.
# Usage: trace-init.py bubblewrap <host pid namespace> <deadline ns>. At most two processes, at most 10 s.
import ctypes
import errno
import os
import signal
import sys
import time

MAX_LIFE_NS = 10 * 10**9
PTRACE_SEIZE = 0x4206
PTRACE_O_TRACEEXIT = 0x40
PTRACE_CONT = 7
MAX_STOPS = 8
# Left before the deadline, so that a stuck control is reported before the timer ends the process.
REPORT_NS = 500 * 10**6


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
    # Before any fork or ptrace: not root, inside a bubblewrap sandbox, a near deadline.
    if 0 in os.getresuid():
        refuse("root")
    if len(sys.argv) < 4 or sys.argv[1] != "bubblewrap":
        refuse("mode")
    host = sys.argv[2]
    if not (host.startswith("pid:[") and host.endswith("]") and host[5:-1].isdigit()):
        refuse("host-namespace")
    if os.readlink("/proc/self/ns/pid") == host:
        refuse("host-pid-namespace")
    # The host's value is only an argument, so the sandbox's own init is read as well.
    with open("/proc/1/comm") as comm:
        if comm.read().strip() != "bwrap":
            refuse("pid-1-is-not-bwrap")
    return read_deadline(sys.argv[3])


def seize(libc, pid):
    ctypes.set_errno(0)
    if libc.ptrace(PTRACE_SEIZE, pid, None, PTRACE_O_TRACEEXIT) == 0:
        return "allowed"
    return "refused " + errno.errorcode.get(ctypes.get_errno(), "?")


# A seized child stops once more on its way out, and stays in the namespace until it is continued or the tracer ends.
def gone(libc, pid, deadline):
    stops = 0
    while stops < MAX_STOPS and time.monotonic_ns() < deadline - REPORT_NS:
        got, status = os.waitpid(pid, os.WNOHANG)
        if got == 0:
            time.sleep(0.01)
        elif os.WIFEXITED(status) or os.WIFSIGNALED(status):
            return True
        else:
            libc.ptrace(PTRACE_CONT, pid, None, None)
            stops += 1
    return False


def main():
    deadline = guard()
    arm(deadline)
    libc = ctypes.CDLL(None, use_errno=True)
    libc.ptrace.argtypes = [ctypes.c_long, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]
    libc.ptrace.restype = ctypes.c_long

    child = os.fork()
    if child == 0:
        arm(deadline)
        while time.monotonic_ns() < deadline:
            time.sleep(0.05)
        os._exit(0)
    os.write(1, ("control %s\n" % seize(libc, child)).encode())
    os.kill(child, signal.SIGKILL)
    if not gone(libc, child, deadline):
        os.write(1, b"control stuck\n")
        os._exit(1)

    os.write(1, ("init %s\n" % seize(libc, 1)).encode())
    # The tracee is never waited for or continued, so an exit stop of pid 1 stays held.
    while time.monotonic_ns() < deadline:
        time.sleep(0.05)
    os._exit(0)


main()
