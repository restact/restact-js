// Process observation for the Deno and Bun smokes: the pool's slots there are child processes, so a runaway that was
// stopped is a pid that is gone. Read with ps, since Deno refuses a script the read of /proc even with a grant; the Deno
// smokes grant --allow-run for ps beside the Deno binary. Linux (procps) only.
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const deno = "Deno" in globalThis;

type Proc = { ppid: number; state: string; cpuSeconds: number };

// Every process, one ps call: parent, state and whole CPU seconds used.
function procs(): Map<number, Proc> {
  const r = spawnSync("ps", ["-eo", "pid=,ppid=,stat=,times="], { encoding: "utf8" });
  const out = new Map<number, Proc>();
  for (const line of r.stdout.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 4 || Number(f[0]) === r.pid) continue; // ps lists itself
    out.set(Number(f[0]), { ppid: Number(f[1]), state: f[2] ?? "", cpuSeconds: Number(f[3]) });
  }
  return out;
}

// The live processes whose parent is `parent`.
export function childrenOf(parent: number = process.pid): number[] {
  return [...procs()]
    .filter(([, p]) => p.ppid === parent && !p.state.startsWith("Z"))
    .map(([k]) => k);
}

// A zombie holds no CPU and no memory, so it counts as gone.
export const alive = (pid: number): boolean => {
  const p = procs().get(pid);
  return p !== undefined && !p.state.startsWith("Z");
};

// The pids of `pids` still alive after up to `ms`.
export async function survivors(pids: number[], ms: number): Promise<number[]> {
  const end = Date.now() + ms;
  for (;;) {
    const left = pids.filter(alive);
    if (left.length === 0 || Date.now() >= end) return left;
    await sleep(25);
  }
}

// Polls until `want` holds for the children of this process; undefined when it never does.
export async function waitChildren(
  want: (pids: number[]) => boolean,
  ms: number,
  parent: number = process.pid,
): Promise<number[] | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const c = childrenOf(parent);
    if (want(c)) return c;
    if (Date.now() >= end) return undefined;
    await sleep(25);
  }
}

// CPU seconds (whole, as ps counts them) per live child of `parent`, keyed by pid.
export function childCpu(parent: number = process.pid): Map<number, number> {
  const out = new Map<number, number>();
  for (const [pid, p] of procs())
    if (p.ppid === parent && !p.state.startsWith("Z")) out.set(pid, p.cpuSeconds);
  return out;
}

// What the children used between two readings: a pid read twice counts its gain, a pid that is new counts what it has
// used, and one that is gone counts nothing (a killed process took its history with it).
export function cpuGain(before: Map<number, number>, after: Map<number, number>): number {
  let sum = 0;
  for (const [pid, s] of after) sum += s - (before.get(pid) ?? 0);
  return sum;
}

// Waits until a child is using CPU, so a check that follows sees the runaway running, not still loading. ps counts
// whole seconds, so a spinning process shows one more over a window a little longer than a second.
export async function busyChildren(ms: number, parent: number = process.pid): Promise<number[]> {
  const end = Date.now() + ms;
  for (;;) {
    const before = procs();
    const kids = [...before].filter(([, p]) => p.ppid === parent).map(([k]) => k);
    await sleep(1_100);
    const after = procs();
    const busy = kids.filter(
      (k) => (after.get(k)?.cpuSeconds ?? 0) > (before.get(k)?.cpuSeconds ?? 0),
    );
    if (busy.length > 0) return busy;
    if (Date.now() >= end) return [];
  }
}

const pkg = fileURLToPath(new URL("../..", import.meta.url));
export const smokeFile = (name: string) => fileURLToPath(new URL(name, import.meta.url));

// Starts a smoke script on this runtime in its own process. On Deno the permissions are one of:
//   "least"   what a host that uses the pool needs and nothing more: the pool's files, JCO_DEBUG, the Deno binary to run;
//   "none"    the same without --allow-run, for the check that the missing flag is named;
//   "observe" what a script that also counts processes needs: all of env and ps beside the binary.
export type Grant = "least" | "none" | "observe";
export function startScript(script: string, args: string[] = [], grant: Grant = "observe") {
  const exe = process.execPath;
  const reads = ["gen", "src", "../core/src", "test/fixtures/wasm"].map((d) => pkg + d).join(",");
  const cmd = deno
    ? [
        "run",
        "--no-prompt",
        `--allow-read=${reads}`,
        grant === "observe" ? "--allow-env" : "--allow-env=JCO_DEBUG",
        ...(grant === "none" ? [] : [`--allow-run=${exe}${grant === "observe" ? ",ps" : ""}`]),
        smokeFile(script),
        ...args,
      ]
    : [smokeFile(script), ...args];
  const child = spawn(exe, cmd, { cwd: pkg, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => {
    out += d.toString();
  });
  child.stderr.on("data", (d: Buffer) => {
    err += d.toString();
  });
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  return { child, exited, stdout: () => out, stderr: () => err };
}
