// Shared by the proof's process-starting tests (process-proof.test.ts R09 to R13, process-proof-live.test.ts R14 to
// R17): the spawn of one canary through the real limit shell, and the test's own reads of /proc and its own cleanup.
// Cleanup and the "nothing is left" checks use no code under test, so a broken proof cannot hide a leftover process.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HostFacts } from "../src/node/process/host.ts";
import type { LiveCanary } from "../src/node/process/proof.ts";
import type { Spawned } from "../src/node/process/spawn.ts";
import { MIB } from "../src/process/options.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";

export { MIB };
export const LINUX =
  process.platform === "linux" ? false : "the process executor runs on Linux only";
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const launcherPath = (name: string): string =>
  fileURLToPath(new URL("./fixtures/process/launchers/" + name, import.meta.url));
// Prints a value for an assertion message: JSON.stringify throws on a bigint, so a bigint is written as its decimal
// string.
export const show = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x));
// The decoder builds values with a null prototype; strict deep equality compares prototypes.
export const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

// Only for tests with a fake spawn. Real children always use the host's own readings.
export const FAKE_HOST: HostFacts = {
  pid: 4242,
  pidNamespace: "pid:[4026531836]",
  pin: "a".repeat(64),
  integrity: "b".repeat(64),
  node: "/opt/hostnode/bin/node",
  root: "/srv/pkg",
  entry: "/srv/pkg/src/node/process/child.ts",
  code: "src",
  packageFiles: ["/srv/pkg/gen/integrity.js", "/srv/pkg/package.json", "/srv/pkg/src/a.ts"],
  userNamespace: false,
};

let facts: HostFacts | undefined;
export async function hostFacts(): Promise<HostFacts> {
  facts ??= (await import("../src/node/process/host.ts")).readHostFacts();
  return facts;
}

// Group-kills each spawn (killGroup signals nothing once the child was reaped, so a reused pid is safe) and waits at
// most 1 s for its exit (the wait is per spawn, and every spawn is awaited at once).
export async function reapAll(list: readonly Spawned[]): Promise<void> {
  for (const s of list) s.killGroup();
  await Promise.all(list.map((s) => Promise.race([s.exited.catch(() => undefined), sleep(1_000)])));
}

// Starts one canary through the real shell and the real child entry, in skip mode (test code only): spawnChild and
// awaitStart, the pair the proof itself uses. A launcher prefix and the data limit are the test's to choose.
export async function startCanary(
  o: { prefix?: readonly string[]; dataBytes?: number | "unlimited" } = {},
): Promise<LiveCanary> {
  const host = await hostFacts();
  const { spawnChild, awaitStart } = await import("../src/node/process/spawn.ts");
  const spawned = spawnChild({
    launcher: { prefix: o.prefix ?? [], node: host.node, root: host.root },
    host,
    mode: "skip",
    dataBytes: o.dataBytes ?? CANARY_DATA,
    extraDescriptor: false,
  });
  return { spawned, started: awaitStart(spawned, host) };
}

// The hello's pid, read from the channel's own events (so a start outcome that settled as "exited", as it does for a
// launcher that leaves its group, does not hide a hello that arrives later). Fails at once on a refused start.
export async function awaitReady(c: LiveCanary, ms = 10_000): Promise<number> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    for (const e of c.started.events) {
      if (e.k === "ready") return e.pid;
      if (e.k === "not-started" || e.k === "breach") {
        throw new Error("the canary's start failed: " + JSON.stringify(e));
      }
    }
    await sleep(10);
  }
  throw new Error("no hello within " + String(ms) + " ms; stderr: " + c.spawned.stderrHead());
}

// Every pid whose command line holds the id, by the test's own scan.
export function holders(id: string): number[] {
  const out: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    try {
      if (readFileSync("/proc/" + name + "/cmdline", "latin1").includes(id)) out.push(Number(name));
    } catch {
      // The process ended between the listing and the read.
    }
  }
  return out.sort((a, b) => a - b);
}

// SIGKILL by pid to what still holds the id, each pid checked again just before the signal, then up to 1 s for them
// to go.
export async function killHolders(id: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  for (;;) {
    const left = holders(id);
    if (left.length === 0 || Date.now() > deadline) return;
    for (const pid of left) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    }
    await sleep(25);
  }
}

// VmData of a process in bytes, from the test's own read of its status.
export function vmDataBytes(pid: number): number {
  const m = /^VmData:\s+(\d+) kB$/m.exec(readFileSync("/proc/" + String(pid) + "/status", "utf8"));
  if (!m?.[1]) throw new Error("no VmData in /proc/" + String(pid) + "/status");
  return Number(m[1]) * 1024;
}
