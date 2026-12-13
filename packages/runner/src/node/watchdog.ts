// The parent-death watchdog of a child-process slot. It runs on a thread of its own, so a verb spinning the child's main
// thread cannot stop it. When the host is gone (killed outright, so no exit handler or closed pipe reached the child) the
// whole process is ended: a Worker's own exit would leave the main thread running.
import process from "node:process";
import { workerData } from "node:worker_threads";

const { ppid } = workerData as { ppid: number };
const POLL_MS = 100;

setInterval(() => {
  if (process.ppid !== ppid) process.kill(process.pid, "SIGKILL");
}, POLL_MS);
