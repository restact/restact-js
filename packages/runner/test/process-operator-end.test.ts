// An operator's end command and the proof with it (ADR 0024 sections 6 and 8, slice 6d, task 3). The names are the
// plan's 6d.E01 to 6d.E14. 6d.E11 and 6d.E12 are pure. The others are B2: real processes that never grow, at most 4
// children alive at once, all idle but the one looping canary of 6d.E05 to 6d.E08. Every test ends what it started in a finally. The only signals sent are to a process
// whose command line holds the exact --restact-id of a child the same test started, and to a group the test started.
//
// The plan fixes runEnd's interface. It does not fix the seams below, which these tests need:
//  - endCanary(c, found, launcher?): an operator's launcher with an end is ended by that command alone; the refusal of
//    a failed one is proof-end with check "end" (its stderr as raw), "exit" or "gone".
//  - judgeEnd's input gains end?: boolean (an operator's end decides) and endAtMs?: number, when that command exited 0.
//    killedAtMs is then its start.
//  - ProveIo gains helloMs (the start window), endBoundMs (the 10 s bound) and endKill (runEnd's kill seam).
//  - reapAll(lives, { endBoundMs?, endKill? }) is exported by node/process/proof.ts and answers the refusals the
//    clean-up adds. The proof itself starts a second canary only after a growth, which no B2 test runs.
import assert from "node:assert/strict";
import cp, { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Launcher } from "../src/node/process/launchers.ts";
import type { LiveCanary } from "../src/node/process/proof.ts";
import type { Spawned } from "../src/node/process/spawn.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import { findChild } from "../src/process/proof.ts";
import { ProcessPoolRefusedError, type Refusal, refusalText } from "../src/process/refusals.ts";
import { pollutedAsync } from "./pollute.ts";
import { loadLaunchers, loadProof, loadSpawn, spyKills } from "./process-bwrap-helpers.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import {
  awaitReady,
  holders,
  hostFacts,
  killHolders,
  LINUX,
  launcherPath,
  show,
  sleep,
} from "./process-proof-helpers.ts";
import { healthyReadings } from "./process-uid-proof-helpers.ts";

const UNGATED = { skip: LINUX, timeout: 30_000 };
// runEnd does not keep the event loop alive, so a test that awaits it alone needs something that does.
const hold = setInterval(() => {}, 1_000);
after(() => clearInterval(hold));
const SESSION = launcherPath("session.sh");
const END_BY_ID = launcherPath("end-by-id.sh");
const END_CLIENT = launcherPath("end-client.sh");

// Lazy, so a missing export fails the test that needs it and not the file.
const loadOperator = () => import("../src/node/process/operator.ts");

const scratch = mkdtempSync(join(realpathSync(tmpdir()), "restact-end-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let files = 0;
const fresh = (name: string): string => join(scratch, String(files++) + "-" + name);

function script(body: string, shebang = "/bin/sh"): string {
  const path = fresh("script");
  writeFileSync(path, "#!" + shebang + "\n" + body);
  chmodSync(path, 0o755);
  return path;
}

const lines = (path: string): string[] =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];

// Appends its arguments to a log, then becomes them: shows that an end ran.
const RECORD = script('log=$1\nshift\necho "$*" >>"$log"\nexec "$@"\n');
// Appends its pid (also its group's) to a log and hangs.
const HANG = script('echo $$ >>"$1"\nexec /bin/sleep 30\n');

// Every id this file started, for the last test.
const ids = new Set<string>();

const groupLeft = (pid: number): boolean => {
  assert.ok(Number.isInteger(pid) && pid > 1, "a group of the test's own: " + String(pid));
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
};
function killGroup(pid: number): void {
  if (groupLeft(pid)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Gone between the look and the signal.
    }
  }
}

async function waitFor(f: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!f()) {
    assert.ok(Date.now() < deadline, what + " within " + String(ms) + " ms");
    await sleep(10);
  }
}

// The test's own end of a child, with none of the code under test.
async function endChild(sp: Spawned): Promise<void> {
  spawnSync(END_BY_ID, [sp.id], { env: {}, timeout: 5_000 });
  sp.killGroup();
  await killHolders(sp.id);
  await Promise.race([sp.exited.catch(() => undefined), sleep(1_000)]);
}

async function operator(o: { argv?: string[]; end?: string[]; node?: string }): Promise<Launcher> {
  const checked = checkProcessOptions({
    launcher: { argv: [SESSION], ...o },
    trustedLauncher: true,
  });
  return (await loadLaunchers()).launcherFor(checked, await hostFacts(), []);
}

async function start(launcher: Launcher): Promise<LiveCanary> {
  const { spawnChild, awaitStart } = await loadSpawn();
  const host = await hostFacts();
  const spawned = spawnChild({
    launcher,
    host,
    mode: "skip",
    dataBytes: CANARY_DATA,
    extraDescriptor: false,
  });
  ids.add(spawned.id);
  return { spawned, started: awaitStart(spawned, host) };
}

// One canary under the launcher, looping as the proof's first grower is, ended by endCanary. A looping canary reads no
// stdin: an idle one exits when the host drops the pipe of the spawned process that died, and a faulty end would pass. `spawned` counts the group kills of the code under test.
async function endOne(
  launcher: Launcher,
  body: (r: {
    refusal: Refusal | undefined;
    id: string;
    groupKills: number;
    pid: number;
  }) => void | Promise<void>,
): Promise<void> {
  const c = await start(launcher);
  try {
    const hello = await awaitReady(c);
    const { readProcEntries, endCanary } = await loadProof();
    const f = findChild(readProcEntries([hello]), c.spawned.argv, hello);
    assert.equal(f.k, "one", show(f));
    if (f.k !== "one") return;
    const probe = c.started.channel.probe({ k: "loop" });
    assert.ok(probe.ok, "the loop probe encodes");
    c.spawned.write(probe.bytes);
    await sleep(100);
    let groupKills = 0;
    const spied: LiveCanary = {
      ...c,
      spawned: {
        ...c.spawned,
        killGroup: () => {
          groupKills++;
          return c.spawned.killGroup();
        },
      },
    };
    type End = (
      c: LiveCanary,
      found: { pid: number; startTime: bigint },
      launcher: Launcher,
    ) => Promise<Refusal | undefined>;
    const kills = spyKills();
    let refusal: Refusal | undefined;
    try {
      refusal = await (endCanary as End)(spied, { pid: f.pid, startTime: f.startTime }, launcher);
    } finally {
      kills.restore();
    }
    groupKills += kills.sent.filter((k) => k.pid === -c.spawned.pid && k.signal !== 0).length;
    await body({ refusal, id: c.spawned.id, groupKills, pid: f.pid });
  } finally {
    await endChild(c.spawned);
  }
}

// The check a proof-end names.
const check = (r: Refusal | undefined): unknown => {
  assert.equal(r?.code, "proof-end", show(r));
  return (r?.values as Record<string, unknown> | undefined)?.["check"];
};

// ---- 6d.E01 to 6d.E04: runEnd -------------------------------------------------------------------------------------

const never = (): AbortSignal => new AbortController().signal;

test(
  "6d.E01 B2, no child: runEnd runs in / with env alone, a group of its own, {id} replaced, no stdin and no stdout",
  UNGATED,
  async () => {
    const { runEnd } = await loadOperator();
    const out = fresh("seen");
    // One value to a line; /proc/$$ is the shell the host started, whose descriptors no redirect of its own has moved.
    const cmd = script(
      "out=$1\nshift\nc=$(/bin/pwd -P)\nf0=$(/usr/bin/readlink /proc/$$/fd/0)\nf1=$(/usr/bin/readlink /proc/$$/fd/1)\n" +
        "f2=$(/usr/bin/readlink /proc/$$/fd/2)\ne=$(/usr/bin/tr '\\0' ' ' </proc/$$/environ)\n" +
        'read -r _ _ _ _ pgrp _ </proc/$$/stat\nprintf \'%s\\n\' "$c" "$f0" "$f1" "$f2" "$e" "$pgrp" "$$" "$*" >"$out"\n',
    );
    const id = randomBytes(16).toString("hex");
    const before = process.env["NODE_V8_COVERAGE"];
    // Node adds this to a spawn whose env lacks the key.
    process.env["NODE_V8_COVERAGE"] = fresh("coverage");
    let r: Awaited<ReturnType<typeof runEnd>>;
    try {
      r = await pollutedAsync("INHERITED", "1", () =>
        runEnd(
          {
            end: [cmd, out, "{id}", "a-{id}-b", "{id}{id}"],
            env: { ONE: "1" },
            id,
            keepStderr: false,
            left: new Set(),
          },
          never(),
        ),
      );
    } finally {
      if (before === undefined) delete process.env["NODE_V8_COVERAGE"];
      else process.env["NODE_V8_COVERAGE"] = before;
    }
    assert.equal(r.k, "exited", show(r));
    if (r.k !== "exited") return;
    assert.deepEqual([r.code, r.signal, r.stderrHead], [0, null, ""], show(r));
    assert.ok(r.atMs >= r.startedAtMs, show(r));
    const [cwd, f0, f1, f2, env, pgrp, pid, args] = readFileSync(out, "utf8").split("\n");
    assert.equal(cwd, "/", "the directory");
    assert.equal(f0, "/dev/null", "no stdin");
    assert.equal(f1, "/dev/null", "no stdout");
    assert.equal(f2, "/dev/null", "no stderr unless it is kept");
    assert.equal(env?.trim(), "ONE=1", "the launcher's env alone");
    assert.equal(pgrp, pid, "a process group of its own");
    assert.equal(args, [id, "a-" + id + "-b", id + id].join(" "), "{id} is replaced in every word");
  },
);

test(
  "6d.E01 B2, no child: the exit status is the command's, and keepStderr holds the first 4,096 bytes",
  UNGATED,
  async () => {
    const { runEnd } = await loadOperator();
    const cmd = script("/usr/bin/head -c 5000 /dev/zero | /usr/bin/tr '\\0' x >&2\nexit 3\n");
    const r = await runEnd(
      { end: [cmd, "{id}"], env: {}, id: "0".repeat(32), keepStderr: true, left: new Set() },
      never(),
    );
    assert.equal(r.k, "exited", show(r));
    if (r.k !== "exited") return;
    assert.equal(r.code, 3);
    assert.equal(r.stderrHead, "x".repeat(4096));
  },
);

test(
  "6d.E02 B2, no child: an aborted command's whole group is gone within 1 s, also with a kill on Object.prototype",
  UNGATED,
  async () => {
    const { runEnd } = await loadOperator();
    for (const polluted of [false, true]) {
      const pids = fresh("pids");
      const cmd = script('echo $$ >"$1"\n/bin/sleep 30 &\nwait\n');
      const abort = new AbortController();
      const run = () => {
        const p = runEnd(
          {
            end: [cmd, pids, "{id}"],
            env: {},
            id: "0".repeat(32),
            keepStderr: false,
            left: new Set(),
          },
          abort.signal,
        );
        setTimeout(() => abort.abort(), 200);
        return p;
      };
      try {
        // A kill that signals nothing, inherited: runEnd reads its own members only.
        await (polluted ? pollutedAsync("kill", () => {}, run) : run());
        const pid = Number(lines(pids)[0]);
        await waitFor(
          () => !groupLeft(pid),
          1_000,
          "the group is gone (polluted " + String(polluted) + ")",
        );
      } finally {
        for (const p of lines(pids)) killGroup(Number(p));
      }
    }
  },
);

// A host of its own that has nothing to do after `body`: what it prints, and how long it lived after it began to run.
function host(body: string): { out: string; ms: number } {
  const path = fresh("host.mjs");
  const operatorUrl = new URL("../src/node/process/operator.ts", import.meta.url).href;
  writeFileSync(
    path,
    "import { runEnd } from " +
      JSON.stringify(operatorUrl) +
      ";\n" +
      "process.stdout.write(Date.now() + '\\n');\n" +
      body,
  );
  const r = spawnSync(process.execPath, [path], { encoding: "utf8", timeout: 8_000 });
  const ended = Date.now();
  assert.equal(r.status, 0, "the host ended by itself: " + r.stderr);
  const [t0, ...rest] = r.stdout.split("\n");
  return { out: rest.join("\n"), ms: ended - Number(t0) };
}

test(
  "6d.E03 B2, no child: a host with a command still running and nothing else to do exits within 1 s",
  UNGATED,
  async () => {
    await loadOperator();
    const pids = fresh("pids");
    const cmd = script('echo $$ >"$1"\nexec /bin/sleep 5\n');
    try {
      const { ms } = host(
        "runEnd({ end: " +
          JSON.stringify([cmd, pids, "{id}"]) +
          ", env: {}, id: '0'.repeat(32), keepStderr: true, left: new Set() }, new AbortController().signal);\n",
      );
      assert.ok(ms < 1_000, "the host lived " + String(ms) + " ms");
      await waitFor(() => lines(pids).length === 1, 1_000, "the command started");
      assert.ok(groupLeft(Number(lines(pids)[0])), "the command outlived the host: it was running");
    } finally {
      for (const p of lines(pids)) killGroup(Number(p));
    }
  },
);

test(
  "6d.E04 B2, no child: an absent program is not-started with ENOENT, with no throw",
  UNGATED,
  async () => {
    const { runEnd } = await loadOperator();
    const r = await runEnd(
      {
        end: [fresh("absent"), "{id}"],
        env: {},
        id: "0".repeat(32),
        keepStderr: true,
        left: new Set(),
      },
      never(),
    );
    assert.deepEqual({ ...r }, { k: "not-started", errno: "ENOENT" });
  },
);

// ---- 6d.E05 to 6d.E08: the end of one canary ----------------------------------------------------------------------

test(
  "6d.E05 B2, 1 child: end-by-id.sh ends a child that left the group, and no group kill is sent",
  UNGATED,
  async () => {
    const log = fresh("log");
    await endOne(await operator({ end: [RECORD, log, END_BY_ID, "{id}"] }), (r) => {
      assert.equal(r.refusal, undefined, show(r.refusal));
      assert.deepEqual(lines(log), [END_BY_ID + " " + r.id], "end ran, once");
      assert.equal(r.groupKills, 0, "no group kill");
      assert.deepEqual(holders(r.id), []);
    });
  },
);

test(
  "6d.E06 B2, 1 child: with no end, a child that left the group is proof-end (gone)",
  UNGATED,
  async () => {
    await endOne(await operator({}), (r) => {
      assert.equal(check(r.refusal), "gone");
    });
  },
);

test(
  "6d.E07 B2, 1 child at a time: an end that does nothing, names another id or ends the client alone is refused",
  UNGATED,
  async () => {
    const rows: [string, string[], string][] = [
      ["does nothing", ["/usr/bin/true", "{id}"], "exit"],
      ["names another id", [END_BY_ID, "0".repeat(32), "{id}"], "exit"],
      ["ends the client alone", [END_CLIENT, "{id}"], "gone"],
    ];
    for (const [what, end, want] of rows) {
      const log = fresh("log");
      await endOne(await operator({ end: [RECORD, log, ...end] }), (r) => {
        assert.equal(lines(log).length, 1, what + ": end ran");
        assert.equal(check(r.refusal), want, what);
        assert.equal(r.groupKills, 0, what + ": no group kill inside the window");
      });
    }
  },
);

test(
  "6d.E08 B2, 1 child: an end that exits 1 is proof-end (end) with its message as the Raw line",
  UNGATED,
  async () => {
    const cmd = script('echo "end says no: 42" >&2\nexit 1\n');
    await endOne(await operator({ end: [cmd, "{id}"] }), (r) => {
      assert.equal(check(r.refusal), "end");
      const raw = refusalText(r.refusal as Refusal)
        .split("\n")
        .find((l) => l.startsWith("Raw: "));
      assert.match(raw ?? "", /end says no: 42/);
    });
  },
);

test(
  "6d.E08 B2, 1 child: an end that hangs is proof-end (end), and its group is gone",
  UNGATED,
  async () => {
    const pids = fresh("pids");
    try {
      await endOne(await operator({ end: [HANG, pids, "{id}"] }), async (r) => {
        assert.equal(check(r.refusal), "end");
        assert.ok(lines(pids).length >= 1, "end ran");
        // Within the 10 s bound of an end.
        await waitFor(
          () => lines(pids).every((p) => !groupLeft(Number(p))),
          11_500,
          "the hung end's group is gone",
        );
      });
    } finally {
      for (const p of lines(pids)) killGroup(Number(p));
    }
  },
);

// ---- 6d.E09, E10, E14: the clean-up of a refused start -------------------------------------------------------------

// Stand-ins for Node: Node itself runs them, so the command line keeps the child's id. Neither reads stdin, so the
// close of the host's does not end them.
const standIn = (first: string): string =>
  script(first + "setTimeout(() => {}, 20_000);\n", process.execPath);
const SILENT = standIn("");
const JUNK = standIn('process.stdout.write("junk junk junk junk\\n");\n');

type Seams = {
  helloMs?: number;
  endBoundMs?: number;
  endKill?: (group: number) => void;
};
const refusing = (): void => {
  throw Object.assign(new Error("EPERM"), { code: "EPERM" });
};

async function refused(
  launcher: Launcher,
  seams: Seams,
  spawned: Spawned[],
): Promise<readonly Refusal[]> {
  const { prove } = await loadProof();
  const err = await prove({
    memoryLimitBytes: 1024 * 1024 * 1024,
    size: 2,
    maxProcesses: 9,
    maxQueuedBytes: 256 * 1024 * 1024,
    reach: "skip",
    launcher,
    onSpawn: (s) => {
      ids.add(s.id);
      spawned.push(s);
    },
    io: { readStatic: () => healthyReadings(), ...seams } as object,
  }).then(
    () => assert.fail("the proof passed"),
    (e: unknown) => e,
  );
  assert.ok(err instanceof ProcessPoolRefusedError, String(err));
  return err.refusals;
}

type Event =
  | { k: "end"; file: string; at: number; pid?: number }
  | { k: "kill"; pid: number; at: number };
// The order of the starts of `command` and of the host's signals. Both pass through.
async function recorded<T>(command: string, f: (events: Event[]) => Promise<T>): Promise<T> {
  const events: Event[] = [];
  const realSpawn = cp.spawn;
  const realKill = process.kill;
  cp.spawn = ((file: string, args: string[], options: object) => {
    const proc = realSpawn(file, args, options);
    if (file === command) {
      events.push({
        k: "end",
        file: args.join(" "),
        at: Date.now(),
        ...(proc.pid === undefined ? {} : { pid: proc.pid }),
      });
    }
    return proc;
  }) as typeof cp.spawn;
  syncBuiltinESMExports();
  process.kill = ((pid: number, signal?: string | number) => {
    if (signal !== 0) events.push({ k: "kill", pid, at: Date.now() });
    return realKill.call(process, pid, signal);
  }) as typeof process.kill;
  try {
    return await f(events);
  } finally {
    process.kill = realKill;
    cp.spawn = realSpawn;
    syncBuiltinESMExports();
    for (const e of events) if (e.k === "end" && e.pid !== undefined) killGroup(e.pid);
  }
}

const ends = (events: readonly Event[]) => events.filter((e) => e.k === "end");

for (const [name, node, seams] of [
  ["never says hello", SILENT, { helloMs: 1_500 }],
  ["sends no hello as its first line", JUNK, {}],
] as const) {
  test(
    "6d.E09 B2, 1 child that " +
      name +
      ": end is started first, and no group kill comes within 1 s of it",
    UNGATED,
    async () => {
      // Slow to work, so a group kill that does not wait for it finds the child alive and is seen.
      const slow = script('/bin/sleep 0.5\nexec "$@"\n');
      const launcher = await operator({ node, end: [slow, END_BY_ID, "{id}"] });
      const spawned: Spawned[] = [];
      try {
        await recorded(slow, async (events) => {
          const t0 = Date.now();
          await refused(launcher, seams, spawned);
          const took = Date.now() - t0;
          const first = ends(events)[0];
          assert.ok(first, "end was started for a canary that was never identified");
          assert.ok(took < 8_000, "the start window of the seam applied: " + String(took) + " ms");
          assert.equal(spawned.length, 1);
          const group = -(spawned[0] as Spawned).pid;
          const early = events.filter(
            (e) => e.k === "kill" && e.pid === group && e.at < first.at + 1_000,
          );
          assert.deepEqual(early, [], "no group kill before end, or in the 1,000 ms after it");
          assert.deepEqual(holders((spawned[0] as Spawned).id), []);
        });
      } finally {
        for (const s of spawned) await endChild(s);
      }
    },
  );
}

test(
  "6d.E10 B2, 1 child: an end that fails once and then works leaves nothing and one refusal",
  UNGATED,
  async () => {
    const marker = fresh("failed-once");
    const flaky = script('if [ ! -e "$1" ]; then : >"$1"; exit 1; fi\nshift\nexec "$@"\n');
    const log = fresh("log");
    const launcher = await operator({
      node: JUNK,
      end: [RECORD, log, flaky, marker, END_BY_ID, "{id}"],
    });
    const spawned: Spawned[] = [];
    try {
      const refusals = await refused(launcher, {}, spawned);
      const id = (spawned[0] as Spawned).id;
      assert.deepEqual(holders(id), [], "nothing is left");
      assert.equal(lines(log).length, 2, "a second end");
      assert.equal(refusals.length, 1, show(refusals));
      assert.notEqual(refusals[0]?.code, "proof-end", show(refusals));
    } finally {
      for (const s of spawned) await endChild(s);
    }
  },
);

test(
  "6d.E10 B2, 1 child: an end that always fails adds proof-end (end) after the first refusal",
  UNGATED,
  async () => {
    const log = fresh("log");
    const launcher = await operator({ node: JUNK, end: [RECORD, log, "/usr/bin/false", "{id}"] });
    const spawned: Spawned[] = [];
    try {
      const refusals = await refused(launcher, {}, spawned);
      assert.equal(lines(log).length, 2, "two ends and no third");
      assert.equal(refusals.length, 2, show(refusals));
      assert.notEqual(refusals[0]?.code, "proof-end", show(refusals));
      assert.equal(check(refusals[1]), "end");
    } finally {
      for (const s of spawned) await endChild(s);
    }
  },
);

test(
  "6d.E14 B2, 1 child: with an end that cannot be killed the rejection arrives, with two commands started and no third",
  UNGATED,
  async () => {
    const pids = fresh("pids");
    const launcher = await operator({ node: JUNK, end: [HANG, pids, "{id}"] });
    const spawned: Spawned[] = [];
    try {
      await recorded(HANG, async (events) => {
        const refusals = await refused(launcher, { endBoundMs: 1_500, endKill: refusing }, spawned);
        assert.equal(refusals.length, 2, show(refusals));
        assert.notEqual(refusals[0]?.code, "proof-end", show(refusals));
        assert.equal(check(refusals[1]), "end");
        assert.equal(ends(events).length, 2, show(events));
      });
    } finally {
      for (const p of lines(pids)) killGroup(Number(p));
      for (const s of spawned) await endChild(s);
    }
  },
);

test(
  "6d.E14 B2, 2 children: the clean-up starts two commands for each canary and does not wait for an exit",
  UNGATED,
  async () => {
    const pids = fresh("pids");
    const launcher = await operator({ node: JUNK, end: [HANG, pids, "{id}"] });
    const { spawnChild, awaitStart } = await loadSpawn();
    const h = await hostFacts();
    const canaries: LiveCanary[] = [];
    try {
      for (let n = 0; n < 2; n++) {
        const spawned = spawnChild({
          launcher,
          host: h,
          mode: "skip",
          dataBytes: CANARY_DATA,
          extraDescriptor: false,
        });
        ids.add(spawned.id);
        // As the proof starts an operator's canary with an end: a refused start is left for the clean-up.
        const o = { kill: false };
        canaries.push({ spawned, started: awaitStart(spawned, h, o) });
      }
      for (const c of canaries) await c.started.outcome;
      const m = (await loadProof()) as unknown as {
        reapAll?: (lives: object[], seams: Seams) => Promise<readonly Refusal[]>;
      };
      const reap = m.reapAll;
      assert.ok(reap, "reapAll is exported");
      await recorded(HANG, async (events) => {
        const t0 = Date.now();
        const refusals = await reap(
          canaries.map((c) => ({ c, spec: { launcher } })),
          { endBoundMs: 1_500, endKill: refusing },
        );
        assert.ok(Date.now() - t0 < 6_000, "both canaries at once, each end bounded");
        assert.ok(refusals.length >= 1, "a canary whose end never counted is told");
        for (const r of refusals) assert.equal(check(r), "end");
        for (const c of canaries) {
          const own = ends(events).filter((e) => e.k === "end" && e.file.includes(c.spawned.id));
          assert.equal(own.length, 2, "two commands for " + c.spawned.id);
        }
        assert.equal(ends(events).length, 4, show(events));
      });
    } finally {
      for (const p of lines(pids)) killGroup(Number(p));
      for (const c of canaries) await endChild(c.spawned);
    }
  },
);

// ---- 6d.E11, E12: pure ----------------------------------------------------------------------------------------------

test(
  "6d.E11 pure: an operator's end is judged at 1,000 and 1,001 ms for the command, the exit and the process, in that order",
  UNGATED,
  async () => {
    const judgeEnd = (await import("../src/process/proof.ts")).judgeEnd as (
      i: object,
    ) => Refusal | undefined;
    const K = 50_000;
    const at = (o: { endAtMs?: number; exitedAtMs?: number; goneAtMs?: number }) =>
      judgeEnd({
        pid: 4242,
        killedAtMs: K,
        end: true,
        endAtMs: K + 10,
        exitedAtMs: K + 20,
        goneAtMs: K + 30,
        ...o,
      });
    const failed = (r: Refusal | undefined): unknown => {
      const what = check(r);
      assert.equal(
        String((r?.values as Record<string, unknown> | undefined)?.["pid"]),
        "4242",
        show(r),
      );
      return what;
    };
    assert.equal(at({ endAtMs: K + 1000, exitedAtMs: K + 1000, goneAtMs: K + 1000 }), undefined);
    assert.equal(failed(at({ endAtMs: K + 1001 })), "end");
    assert.equal(failed(at({ exitedAtMs: K + 1001 })), "exit");
    assert.equal(failed(at({ goneAtMs: K + 1001 })), "gone");
    assert.equal(
      failed(at({ endAtMs: K + 1001, exitedAtMs: K + 1001, goneAtMs: K + 1001 })),
      "end",
    );
    assert.equal(failed(at({ exitedAtMs: K + 1001, goneAtMs: K + 1001 })), "exit");
    // No endAtMs is a command that did not exit 0; an inherited one does not stand for it.
    const none = () =>
      judgeEnd({ pid: 4242, killedAtMs: K, end: true, exitedAtMs: K + 20, goneAtMs: K + 30 });
    assert.equal(failed(none()), "end");
    assert.equal(failed(await pollutedAsync("endAtMs", K + 10, async () => none())), "end");
  },
);

// A guard: prove's own call is not reachable without a growth.
test(
  "6d.E12 pure: the plan made for an operator's launcher, with no preset name, has no reap canary",
  UNGATED,
  async () => {
    const { startProof } = await import("../src/process/proof.ts");
    const input = {
      memoryLimitBytes: 1024 * 1024 * 1024,
      size: 2,
      maxProcesses: 9,
      staticRefusals: [],
    };
    assert.ok(startProof({ ...input, preset: "bubblewrap" }).reap, "the control");
    assert.equal(startProof(input).reap, undefined);
  },
);

// ---- 6d.E13: an end that cannot be killed ------------------------------------------------------------------------------

test(
  "6d.E13 B2, no child: an end that cannot be killed is left, at most two of them, and counted until its group is gone",
  UNGATED,
  async () => {
    const { runEnd } = await loadOperator();
    const pids = fresh("pids");
    const left = new Set<number>();
    const once = async (end: string[], kill: (group: number) => void) => {
      const abort = new AbortController();
      let abortedAt = 0;
      const timer = setTimeout(() => {
        abortedAt = Date.now();
        abort.abort();
      }, 200);
      const r = await runEnd(
        { end, env: {}, id: "0".repeat(32), keepStderr: true, left, kill },
        abort.signal,
      );
      clearTimeout(timer);
      return { r, after: Date.now() - abortedAt };
    };
    const hang = [HANG, pids, "{id}"];
    const leftOne = async (n: number) => {
      const { r, after } = await once(hang, refusing);
      const pid = Number(lines(pids)[n]);
      assert.equal(r.k, "left", show(r));
      assert.equal(r.k === "left" && r.pid, pid, "the pid of the command");
      assert.ok(after <= 500, "answered " + String(after) + " ms after the abort");
      assert.ok(groupLeft(pid), "it still runs");
      return pid;
    };
    try {
      const first = await leftOne(0);
      await leftOne(1);
      const third = await once(hang, refusing);
      assert.equal(third.r.k, "full", show(third.r));
      assert.equal(lines(pids).length, 2, "nothing was started");
      killGroup(first);
      await waitFor(() => !groupLeft(first), 1_000, "the first is gone");
      await leftOne(2);
    } finally {
      for (const p of lines(pids)) killGroup(Number(p));
    }
  },
);

test(
  "6d.E13 B2, no child: a script whose child stays after the leader's kill is left until that child is gone",
  UNGATED,
  async () => {
    const { runEnd } = await loadOperator();
    const pids = fresh("pids");
    const cmd = script('echo $$ >>"$1"\n/bin/sleep 30 >/dev/null 2>&1 &\nwait\n');
    const left = new Set<number>();
    const run = (end: string[], signal = never(), kill?: (g: number) => void) =>
      runEnd(
        { end, env: {}, id: "0".repeat(32), keepStderr: true, left, ...(kill ? { kill } : {}) },
        signal,
      );
    // The seam that reaches the leader and not the rest, as a kill that is refused for a part of the group.
    const leader = (g: number) => {
      process.kill(Math.abs(g), "SIGKILL");
    };
    const abortSoon = (): AbortSignal => {
      const a = new AbortController();
      setTimeout(() => a.abort(), 200);
      return a.signal;
    };
    try {
      const r = await run([cmd, pids, "{id}"], abortSoon(), leader);
      assert.equal(r.k, "left", show(r));
      assert.equal(left.size, 1);
      // One that exits by itself and leaves a member is counted too.
      const leaves = script('echo $$ >>"$1"\n/bin/sleep 30 >/dev/null 2>&1 &\nexit 0\n');
      await run([leaves, pids, "{id}"]);
      assert.equal(left.size, 2);
      assert.equal((await run([cmd, pids, "{id}"])).k, "full");
      for (const p of lines(pids)) killGroup(Number(p));
      await waitFor(
        () => lines(pids).every((p) => !groupLeft(Number(p))),
        2_000,
        "the groups are gone",
      );
      assert.equal((await run(["/usr/bin/true", "{id}"])).k, "exited", "a call starts again");
    } finally {
      for (const p of lines(pids)) killGroup(Number(p));
    }
  },
);

test("6d.E13 B2, no child: a left command does not keep its host alive", UNGATED, async () => {
  await loadOperator();
  const pids = fresh("pids");
  try {
    const { out, ms } = host(
      "const a = new AbortController();\nsetTimeout(() => a.abort(), 200);\n" +
        "const r = await runEnd({ end: " +
        JSON.stringify([HANG, pids, "{id}"]) +
        ", env: {}, id: '0'.repeat(32), keepStderr: true, left: new Set(), " +
        "kill: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } }, a.signal);\n" +
        "process.stdout.write(r.k);\n",
    );
    assert.equal(out, "left");
    assert.ok(ms < 1_500, "the host lived " + String(ms) + " ms");
  } finally {
    for (const p of lines(pids)) killGroup(Number(p));
  }
});

// ---- the plan's exit for this file ----------------------------------------------------------------------------------

test(
  "6d.E99 no process's command line holds the id of a child this file started",
  UNGATED,
  async () => {
    assert.ok(ids.size > 0, "the file started children");
    for (const id of ids) assert.deepEqual(holders(id), [], id);
  },
);
