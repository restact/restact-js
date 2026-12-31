// Shared by the K tests of process-uid-helper.test.ts, process-uid-start.test.ts and process-uid-end.test.ts: the gate, the test's own reads of /proc and its own end.
// The leftover check uses no code under test (its own /proc scan, read through parseStatus), so a broken helper cannot
// hide a leftover process. Nothing here starts a process unless RESTACT_UID=1 is set, and no function here is ever
// called outside a test that called needUid() first.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import type { HostFacts } from "../src/node/process/host.ts";
import { type Launcher, launcherFor, type UidPreset } from "../src/node/process/launchers.ts";
import type { SpawnSpec } from "../src/node/process/spawn.ts";
import type { Helper } from "../src/node/process/uid.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import { parseIdMap, parseStatus } from "../src/process/procfs.ts";
import { findChild } from "../src/process/proof.ts";
import { judgeUidHost, SETPRIV, slotArgv } from "../src/process/uid.ts";
import { type Live, loadSpawn, type scan } from "./process-bwrap-helpers.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import { readLeftover, waitGone } from "./process-leaving.ts";
import { hostFacts, LINUX, show, sleep } from "./process-proof-helpers.ts";

export const loadUid = () => import("../src/node/process/uid.ts");

const ON = process.env.RESTACT_UID === "1";
export const KSKIP =
  process.platform !== "linux"
    ? LINUX
    : ON
      ? false
      : "set RESTACT_UID=1: this test starts the uid preset's helper, whose program calls kill(-1); it runs in the container lines of the design note's section 5 (by the orchestrator) and in CI's uid job (under sudo, ubuntu-26.04, GITHUB_ACTIONS=true)";
// K2: the helper alone or with at most 4 slot shells; every wait inside is at most 10 s.
export const K2 = { skip: KSKIP, timeout: 20_000 };
// K1: the helper and at most 4 slot shells, no canary, each under 16 MiB; every wait inside is at most 10 s.
export const K1 = { skip: KSKIP, timeout: 20_000 };
// K3: the helper and canaries that never grow, at most 4 at once, about 100 MiB each; every wait inside is at most 30 s.
export const K3 = { skip: KSKIP, timeout: 30_000 };

export const isIdentityMap = (text: string): boolean => {
  const maps = parseIdMap(text);
  const only = maps?.length === 1 ? maps[0] : undefined;
  return (
    only !== undefined && only.inside === 0 && only.outside === 0 && only.count >= 4294967295 - 1
  );
};

// With RESTACT_UID=1 a test FAILS, never skips, unless it runs where a kill(-1) is contained: a host that holds the four
// capabilities in its effective set (as the container's root or as another uid with them ambient), setpriv present, a
// valid base, and either a user namespace (the uid_map is not the identity map) or CI's ephemeral VM. This is what keeps
// the helper from ever running as a development machine's real root.
export function needUid(): number {
  assert.equal(process.env.RESTACT_UID, "1", "needUid is for tests gated by RESTACT_UID=1");
  const status = parseStatus(readFileSync("/proc/self/status", "utf8"));
  assert.ok(status, "this process's own status is readable");
  assert.equal(
    judgeUidHost(status),
    undefined,
    "RESTACT_UID=1 needs a host with the four capabilities in its effective set, and in its ambient set when it is not uid 0 (a failure here fails, not skips)",
  );
  // The preset's own choice: a stock Alpine has /bin/setpriv alone.
  const preset = launcherFor(uidOptions(), { node: "", root: "" } as HostFacts, NO_LAYOUT, SLOTS)
    .preset as UidPreset;
  assert.ok(existsSync(preset.setpriv), "RESTACT_UID=1 needs " + preset.setpriv);
  const raw = process.env.RESTACT_UID_BASE ?? "";
  assert.match(
    raw,
    /^[1-9][0-9]{0,9}$/,
    "RESTACT_UID_BASE is a decimal id (got " + show(raw) + ")",
  );
  const base = Number(raw);
  assert.ok(base + 16 < 4294967295, "RESTACT_UID_BASE leaves room for the range");
  const identity = isIdentityMap(readFileSync("/proc/self/uid_map", "utf8"));
  assert.ok(
    !identity || process.env.GITHUB_ACTIONS === "true",
    "the uid_map is the identity map and GITHUB_ACTIONS is not true: this is a real root, and the helper's kill(-1) would not be contained",
  );
  return base;
}

// ---- the test's own scan ----

export type Held = { pid: number; state: string; ids: number[] };

// Every process, zombies included, holding any of the ids base to base + count - 1 in any of its eight id fields. An
// unreadable entry that is not gone counts as a holder (its ids are -1).
export function holdersOfRange(base: number, count: number): Held[] {
  const out: Held[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    let text: string;
    try {
      text = readFileSync("/proc/" + name + "/status", "utf8");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") continue; // ended between the listing and the read
      out.push({ pid: Number(name), state: "unreadable", ids: [-1] });
      continue;
    }
    const s = parseStatus(text);
    if (s === undefined) {
      out.push({ pid: Number(name), state: "unparsed", ids: [-1] });
      continue;
    }
    const ids = [...s.uid, ...s.gid].filter((id) => id >= base && id < base + count);
    if (ids.length > 0)
      out.push({ pid: s.pid, state: /^State:\s*(\S+)/m.exec(text)?.[1] ?? "?", ids });
  }
  return out;
}

// Polls f every 20 ms until it returns a value, at most ms; the message names what was awaited.
export async function until<T>(f: () => T | undefined, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v !== undefined) return v;
    if (Date.now() >= end) throw new Error("timed out after " + ms + " ms waiting for " + what);
    await sleep(20);
  }
}

export const noneOf = (base: number, count: number) => (): true | undefined =>
  holdersOfRange(base, count).length === 0 ? true : undefined;

// The wait of process-leaving.ts over count ids from base; resolves to what fails the end.
export const waitRangeGone = (base: number, count: number) =>
  waitGone(() =>
    holdersOfRange(base, count).flatMap((h) => {
      const l = readLeftover(h.pid);
      if (l === undefined) return [];
      // An entry the scan could not read stays one, so it is never excused.
      return [{ ...l, ids: h.ids, state: h.ids[0] === -1 ? h.state : l.state }];
    }),
  );

// The end of a test over the range and its spare. ok is false on a failed test, so a leftover is only logged and does
// not hide the failure.
export async function endOfRange(
  base: number,
  ok: boolean,
  what = "processes of the range outlived the end",
): Promise<void> {
  const left = await waitRangeGone(base, SLOTS + 1);
  if (ok) assert.deepEqual(left, [], what);
  else if (left.length > 0) console.error("left in the range after the end:", left);
}

// ---- slot shells ----

export type Slot = { child: ChildProcess; uid: number };

// One shell as slot uid, run by setpriv under the real slotArgv (the argv the preset's slot gets), in a group of its own,
// with stdout a pipe the script's "up" marker reaches. The sleep a script backgrounds has its descriptors redirected, so
// the pipe closes with the shell. Returns once "up" is read, at most 10 s.
export async function spawnSlot(uid: number, script: string, into: Slot[]): Promise<Slot> {
  const argv = [...slotArgv(uid), "/bin/sh", "-c", script];
  const child = spawn(argv[0] ?? SETPRIV, argv.slice(1), {
    stdio: ["ignore", "pipe", "ignore"],
    detached: true,
    env: {},
  });
  const slot = { child, uid };
  into.push(slot);
  let seen = "";
  child.stdout?.on("data", (d: Buffer) => {
    seen += d.toString("latin1");
  });
  await until(
    () => (seen.includes("up\n") ? true : undefined),
    10_000,
    "the slot shell's up marker",
  );
  return slot;
}

export const STRAY = "echo up; sleep 30 </dev/null >/dev/null 2>&1 & exit 0";
// kill(-1) from a slot reaches its own uid's processes only; the loop ends by itself after 5 s of CPU.
export const KILLER = "echo up; ulimit -t 5; while :; do kill -s KILL -- -1; done";

// A group's SIGKILL, only for a group this test made and only when the range is not yet empty. ESRCH means it is gone.
export function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // gone already
  }
}

export const settled = async (p: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([p.then(() => true), sleep(ms).then(() => false)]);

export const SLOTS = 4;
// A usr-merged host's layout is not read under uid; the argument keeps launcherFor's three-argument form.
export const NO_LAYOUT: never[] = [];
export const UID_BASE = 100000;
// The test's own effective capability set, read from /proc/self/status.
export const ownCapEff = (): bigint => {
  const m = /^CapEff:\t([0-9a-f]+)$/m.exec(readFileSync("/proc/self/status", "utf8"));
  assert.ok(m?.[1], "/proc/self/status has a CapEff line");
  return BigInt("0x" + m[1]);
};

// A capability set of /proc/self/status, by the name of its line.
export const ownCaps = (name: string): bigint => {
  const m = new RegExp("^" + name + ":\\t([0-9a-f]+)$", "m").exec(
    readFileSync("/proc/self/status", "utf8"),
  );
  assert.ok(m?.[1], "/proc/self/status has a " + name + " line");
  return BigInt("0x" + m[1]);
};

// The reason a test that runs setpriv (or reaches code that would) as this test's own uid must skip, or false. Shared by
// the same-uid tests of process-uid-host.test.ts and 6c.R03.
export const setprivSkip = (): string | false => {
  if ((process.getuid?.() ?? -1) === 0 || process.geteuid?.() === 0) {
    return "the test is uid 0: H07's slot argv would change a uid, and a probe runs the same options";
  }
  for (const name of ["CapEff", "CapPrm", "CapInh", "CapAmb"]) {
    const cap = ownCaps(name);
    // 0xc0 is CAP_SETGID and CAP_SETUID. A desktop session may hold an unrelated inheritable capability.
    if ((cap & 0xc0n) !== 0n) {
      return (
        "the test's own " +
        name +
        " is " +
        cap.toString(16) +
        ", with CAP_SETUID or CAP_SETGID: setpriv could change a uid"
      );
    }
  }
  // A setuid or setgid setpriv would give its process more than this test's own ids.
  try {
    const mode = statSync(SETPRIV).mode;
    if ((mode & 0o6000) !== 0) {
      return SETPRIV + " has mode " + (mode & 0o7777).toString(8) + ": a setuid or setgid bit";
    }
  } catch {
    // Absent: needSetpriv fails the test with its message.
  }
  // File capabilities (cap_setuid) on setpriv would give its process more than this test's own ids. A host without
  // getcap (ENOENT) does not skip; the mode check above stands.
  const caps = spawnSync("getcap", [SETPRIV], { timeout: 5000, encoding: "utf8" });
  if (caps.error === undefined && caps.stdout.trim() !== "") {
    return SETPRIV + " has file capabilities: " + caps.stdout.trim();
  }
  return false;
};
export const uidOptions = (extra: Record<string, unknown> = {}) =>
  checkProcessOptions({ launcher: "uid", uidBase: UID_BASE, ...extra });

// ---- the helper and the range (K tests) ---------------------------------------------------------------------------------

export type Ctx = {
  // The helper the range runs; a test that ends a slot passes it to endUid.
  helper: Helper;
  base: number;
  host: HostFacts;
  helperPid: number;
  checked: ReturnType<typeof checkProcessOptions>;
  // The uid launcher over the range, for a test that calls the proof's own functions.
  launcher: Launcher;
  start(
    slot: number,
    o?: {
      taskLimit?: number;
      // The control (6c.R15) has no data limit; every other canary has CANARY_DATA unless a test says otherwise.
      dataBytes?: number | "unlimited";
      mode?: "test" | "skip";
      helloMs?: number;
      // Replaces the argv before "/bin/sh" (6c.E06 puts a fixture between setpriv and the shell).
      slotPrefix?: (uid: number) => readonly string[];
    },
  ): Promise<Live & { slot: number }>;
  // A child this test spawned itself, in a group of its own, running as slot's uid.
  raw(child: ChildProcess, slot: number): ChildProcess;
  killSlot(slot: number): Promise<void>;
};

// Starts the helper over the range of 4 slots and the spare, runs body, and ends as the header says. The test's own scan
// uses no code under test, so a broken end cannot hide a process of the range.
export async function inRange(body: (c: Ctx) => Promise<void>): Promise<void> {
  const base = needUid();
  const { startHelper } = await loadUid();
  const { spawnChild, awaitStart } = await loadSpawn();
  const host = await hostFacts();
  const checked = uidOptions({ uidBase: base });
  const launcher = launcherFor(checked, host, NO_LAYOUT, SLOTS);
  const live: Live[] = [];
  const raws: ChildProcess[] = [];
  const used = new Set<number>();
  let helper: Awaited<ReturnType<typeof startHelper>> | undefined;
  let ok = false;
  try {
    helper = await startHelper({
      node: host.node,
      root: host.root,
      range: { uidBase: base, slots: SLOTS },
      id: randomBytes(16).toString("hex"),
      setpriv: "/usr/bin/setpriv",
    });
    assert.ok(!("code" in helper), "the helper starts: " + show(helper));
    const h = helper;
    if ("code" in h) return;
    const killSlot = async (slot: number): Promise<void> => {
      const r = await h.kill(slot);
      assert.ok("ok" in r, "the helper kills slot " + String(slot) + ": " + show(r));
    };
    await body({
      base,
      host,
      helper: h,
      helperPid: h.pid,
      checked,
      launcher,
      raw: (c, slot) => {
        used.add(slot);
        raws.push(c);
        return c;
      },
      killSlot,
      async start(slot, o = {}) {
        used.add(slot);
        const spec: SpawnSpec = {
          launcher:
            o.slotPrefix === undefined
              ? launcher
              : ({
                  ...launcher,
                  preset: { ...launcher.preset, slotPrefix: o.slotPrefix },
                } as typeof launcher),
          host,
          mode: o.mode ?? "test",
          dataBytes: o.dataBytes ?? CANARY_DATA,
          taskLimit: o.taskLimit ?? (checked.taskLimit as number),
          helperPid: h.pid,
          slot,
          extraDescriptor: true,
        };
        const spawned = spawnChild(spec);
        const started = awaitStart(
          spawned,
          host,
          o.helloMs === undefined ? {} : { windowMs: o.helloMs },
        );
        const c = { spawned, started, host, spec, taken: 0, slot };
        live.push(c);
        return c;
      },
    });
    ok = true;
  } finally {
    if (helper !== undefined && !("code" in helper)) {
      for (const slot of used) await helper.kill(slot).catch(() => undefined);
      await helper.close().catch(() => undefined);
    }
    for (const c of live) c.spawned.killGroup();
    for (const c of raws) if (c.exitCode === null && c.signalCode === null) killGroup(c.pid);
    await endOfRange(base, ok);
  }
}

export const statusOf = (pid: number) =>
  parseStatus(readFileSync("/proc/" + String(pid) + "/status", "utf8"));

// The canary found once by command line and NSpid, as 6a finds it.
export async function found(c: Live, hello: number, entries: Awaited<ReturnType<typeof scan>>) {
  const node = findChild(entries, c.spawned.argv, hello);
  assert.equal(node.k, "one", "the canary is found once: " + show(node));
  if (node.k !== "one") throw new Error("unreachable");
  return node;
}

// TMPDIR made searchable by a slot (0711: search, no list) while body runs, then restored. It changes the mode only of a
// directory it knows is scratch: section 5's containers mount a tmpfs there, and CI's job makes the directory with
// install -d (0700) on a tmpfs, as root or as the host that is not root. Call it inside inRange, after needUid().
export async function searchableTmp(
  id: string,
  body: (tmp: string) => Promise<void>,
): Promise<void> {
  const tmp = realpathSync(tmpdir());
  const row = readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .map((l) => l.split(" "))
    .find((f) => f[4] === tmp);
  const fstype = row?.[row.indexOf("-") + 1];
  const st = statSync(tmp);
  const mode = st.mode & 0o7777;
  const TMPFS_MAGIC = 0x01021994;
  const installed =
    (st.uid === 0 || st.uid === process.geteuid?.()) &&
    mode === 0o700 &&
    statfsSync(tmp).type === TMPFS_MAGIC;
  assert.ok(
    fstype === "tmpfs" || installed,
    id +
      " needs TMPDIR to be the root of a tmpfs mount or a 0700 directory on a tmpfs owned by root or by the host's uid; " +
      tmp +
      " is neither (mount " +
      show(row) +
      ", owner " +
      String(st.uid) +
      ", mode " +
      mode.toString(8) +
      ", statfs type " +
      String(statfsSync(tmp).type) +
      "): it will not change the mode of another directory",
  );
  try {
    chmodSync(tmp, 0o711);
    await body(tmp);
  } finally {
    chmodSync(tmp, mode);
  }
}
