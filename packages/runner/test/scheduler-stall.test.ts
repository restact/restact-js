// ADR 0023 amendment 2026-12-13 (ruling 34), cases 1 to 16: when every executor waits on a queued child, the scheduler
// refuses one queued child at once with unavailable, and a lost slot counts as stuck. Fake executor, fake clock; a job is
// named by its source. Cases after 16 cover an aborted child, a stale compose mark, a throwing subscriber, a tree that lets
// go and takes an executor again, and the re-check after a refusal.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as sched from "../src/scheduler.ts";
import type { Outcome } from "./contract.ts";
import { bytes } from "./invoke-helpers.ts";
import {
  code,
  FakeClock,
  finish as finishPool,
  flush,
  type JobSpec,
  kinds,
  makeSched,
  type Tree,
  tracedFactory,
} from "./scheduler-helpers.ts";

// The wire text, written out here so a wrong constant in the scheduler cannot pass.
const MESSAGE = "the pool is at capacity: every executor waits on a composed call";
const FIX = "raise maxWorkers: every executor waits on a composed call";

const A = "a".repeat(16);
const B = "b".repeat(16);
const C = "c".repeat(16);
const D = "d".repeat(16);
const E = "e".repeat(16);
const X = "f".repeat(16);
const P = "p".repeat(16);
const Y = "y".repeat(16);
// A token and a tenant name that must never reach an event.
const tok = (n: string) => "token-secret-" + n;
const tree = (tenant: string, token: string, nested?: boolean): Tree =>
  nested === undefined ? { token, tenant } : { token, tenant, nested };
// An open host: a token and no tenant, so every such tree is in the one keyless group.
const open = (token: string, nested?: boolean) =>
  (nested === undefined ? { token } : { token, nested }) as unknown as Tree;

type W = { done: boolean; value: Outcome<Uint8Array> | undefined };

// Every gate, so the end of a case answers each import still waiting, as the core's closure always returns: a nested
// job's outcome is held until its compose import has, so a case must not leave one unanswered.
const allGates: { drain(): void }[] = [];
const finish = (t: { close(): Promise<void> }, clock: FakeClock) => {
  for (const g of allGates) g.drain();
  return finishPool(t, clock);
};

// One compose (or event) import a test answers by hand: each call waits until release().
function gate() {
  const pending: ((v: unknown) => void)[] = [];
  allGates.push({
    drain: () => {
      while (pending.length) pending.shift()?.(undefined);
    },
  });
  const wait = (v: unknown) => () => new Promise((r) => pending.push(() => r(v)));
  return {
    imports: {
      compose: { invoke: wait(bytes("v")) },
      event: { publish: wait(undefined) },
    } as unknown as JobSpec["imports"],
    release: () => pending.shift()?.(undefined),
  };
}

type SetupOpts = {
  size: number;
  maxWorkers: number;
  maxQueue?: number;
  maxQueuedBytes?: number;
  endMode?: "auto" | "manual";
  reusable?: boolean;
  maxRunningPerKey?: number;
  onEvent?: ((e: never) => void) | null;
};
async function setup(o: SetupOpts) {
  const clock = new FakeClock();
  const tf = tracedFactory({ endMode: o.endMode, reusable: o.reusable });
  const t = await makeSched({
    size: o.size,
    maxWorkers: o.maxWorkers,
    maxQueue: o.maxQueue,
    maxQueuedBytes: o.maxQueuedBytes,
    maxRunningPerKey: o.maxRunningPerKey,
    factory: tf.f,
    clock,
    onEvent: o.onEvent as never,
  });
  const jobs: Record<string, W> = {};
  const gates = new Map<string, ReturnType<typeof gate>>();
  const ids = new Map<string, number>();
  const s = {
    clock,
    tf,
    t,
    jobs,
    // submit by name; a frame can always compose, so every job carries a gate.
    go(name: string, tr?: Tree, extra: JobSpec = {}) {
      const g = gate();
      gates.set(name, g);
      const w = t.submit({
        source: name,
        correlationId: "c-" + name,
        tree: tr,
        deadlineMs: 30_000,
        imports: g.imports,
        ...extra,
      });
      jobs[name] = w;
      return w;
    },
    root: (name: string, tenant: string, token: string, extra: JobSpec = {}) =>
      s.go(name, tree(tenant, tok(token)), extra),
    child: (name: string, tenant: string, token: string, extra: JobSpec = {}) =>
      s.go(name, tree(tenant, tok(token), true), extra),
    // The job's frame calls an import and waits for the host.
    async block(name: string, iface = "compose") {
      const id = (ids.get(name) ?? 0) + 1;
      ids.set(name, id);
      tf.execOf(name).bridge(id, iface);
      await flush();
    },
    // The host answers the oldest import the job waits on.
    async answer(name: string) {
      gates.get(name)?.release();
      await flush();
    },
    async end(name: string) {
      tf.execOf(name).done();
      await flush();
    },
    stalls: () => t.events.filter((e) => e.kind === "compose-stalled"),
    // Of these names, the ones that were answered (a queued child is answered only by a refusal here).
    answered: (names: string[]) => names.filter((n) => jobs[n]?.done),
  };
  return s;
}
type S = Awaited<ReturnType<typeof setup>>;

const stallRefusal = (w: W | undefined, what: string) => {
  assert.ok(w, what + ": no such job");
  assert.equal(w.done, true, what + ": not answered at once");
  const o = w.value as Outcome<Uint8Array>;
  assert.equal(o.ok, false, what);
  const e = (o as { error: { code: string; message: string; minted?: boolean } }).error;
  assert.equal(e.code, "unavailable", what);
  assert.equal(e.minted, true, what);
  assert.equal(e.message, MESSAGE, what);
  assert.equal(e.message, sched.COMPOSE_STALLED_MESSAGE, what + ": the exported message differs");
  assert.equal("retryAfterMs" in e, false, what + ": a stall refusal carries no retryAfterMs");
};

// Three roots of keys A, B and C in that order, each blocked in compose; at size 2 the third starts when the first blocks.
async function threeBlocked(s: S, extra: JobSpec = {}) {
  s.root("rA", A, "ta", extra);
  s.root("rB", B, "tb", extra);
  s.root("rC", C, "tc", extra);
  await flush();
  await s.block("rA");
  await s.block("rB");
  await s.block("rC");
  assert.deepEqual(s.tf.starts(), ["rA", "rB", "rC"], "the roots did not all start");
}
const parentOf = (child: string) => "r" + child.slice(1);
const KEY = { cA: [A, "ta"], cB: [B, "tb"], cC: [C, "tc"] } as Record<string, [string, string]>;
// The refused parent's import is answered and it ends; the queued children run one at a time on the freed executor and
// end; then their parents end.
async function unwind(s: S, parent: string, kids: string[]) {
  await s.answer(parent);
  await s.end(parent);
  for (let i = 0; i < kids.length; i++) {
    const running = s.tf.starts().at(-1) as string;
    assert.ok(kids.includes(running), "a queued child did not start; started: " + s.tf.starts());
    assert.equal(s.tf.starts().length, 4 + i);
    await s.end(running);
  }
  for (const k of kids) {
    await s.answer(parentOf(k));
    await s.end(parentOf(k));
  }
}
// Case 1's stall: the three children are queued, the last completes it. Returns the child that was refused.
async function stallOfThree(s: S) {
  const names = ["cA", "cB", "cC"];
  s.child("cA", A, "ta");
  s.child("cB", B, "tb");
  await flush();
  assert.deepEqual(s.answered(names), [], "refused before the stall was complete");
  s.child("cC", C, "tc");
  await flush();
  const got = s.answered(names);
  assert.equal(got.length, 1, "exactly one child must be refused at once; refused: " + got);
  const name = got[0] as string;
  stallRefusal(s.jobs[name], name);
  return name;
}

test("stall: the message and the fix are the ADR's words", () => {
  assert.equal(sched.COMPOSE_STALLED_MESSAGE, MESSAGE);
  assert.equal(sched.COMPOSE_STALLED_FIX, FIX);
});

// Case 1.
test("stall 1: roots that each compose once fill the pool: one queued child is refused at once, the others stay queued", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 });
  await threeBlocked(s);
  const refused = await stallOfThree(s);
  assert.deepEqual(s.tf.starts(), ["rA", "rB", "rC"], "the refused child reached an executor");
  for (const n of ["cA", "cB", "cC"].filter((n) => n !== refused))
    assert.equal(s.jobs[n]?.done, false, n + " was answered");
  assert.equal(s.stalls().length, 1);
  await finish(s.t, s.clock);
  s.tf.f.check();
});

// Case 2.
test("stall 2: when the refused child's parent ends, a queued child starts, and every other tree ends ok", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 });
  await threeBlocked(s);
  const refused = await stallOfThree(s);
  const kids = ["cA", "cB", "cC"].filter((n) => n !== refused);
  await unwind(s, parentOf(refused), kids);
  for (const n of ["rA", "rB", "rC", ...kids]) assert.equal(code(s.jobs[n]?.value), "ok", n);
  assert.equal(s.stalls().length, 1, "a second refusal was made");
  await s.clock.advance(60_000);
  assert.equal(s.stalls().length, 1);
  await finish(s.t, s.clock);
});

// Case 3.
test("stall 3: one refusal per detection; a parent that composes again has its new child refused at once", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 });
  await threeBlocked(s);
  const refused = await stallOfThree(s);
  const kids = ["cA", "cB", "cC"].filter((n) => n !== refused);
  await s.clock.advance(29_999);
  assert.deepEqual(s.answered(kids), [], "a second child was refused for the same stall");
  assert.equal(s.stalls().length, 1);
  const parent = parentOf(refused);
  await s.answer(parent); // the core answers the compose import, and the parent composes again
  await s.block(parent);
  s.child(refused + "2", ...(KEY[refused] as [string, string]));
  await flush();
  stallRefusal(s.jobs[refused + "2"], "the new child");
  assert.deepEqual(s.answered(kids), [], "an older child was refused for the second stall");
  await finish(s.t, s.clock);
});

// Case 4: one test for each slot that can still progress, every other slot stuck.
async function oneCanProgress(s: S, other: (s: S) => Promise<void>) {
  s.root("rX", X, "tx");
  s.root("rA", A, "ta");
  s.root("rB", B, "tb");
  await flush();
  await other(s);
  await s.block("rA");
  await s.block("rB");
  s.child("cA", A, "ta");
  s.child("cB", B, "tb");
  await flush();
}
for (const [label, other] of [
  ["a slot that is running", async (_s: S) => {}],
  ["a slot blocked on an import other than compose", (s: S) => s.block("rX", "event")],
] as const) {
  test(
    "stall 4: no refusal while " + label + "; the children stay queued and end timeout",
    async () => {
      const s = await setup({ size: 3, maxWorkers: 3 });
      await oneCanProgress(s, other);
      assert.deepEqual(s.answered(["cA", "cB"]), [], "a child was refused");
      assert.deepEqual(s.tf.starts(), ["rX", "rA", "rB"]);
      await s.clock.advance(29_000);
      assert.deepEqual(s.answered(["cA", "cB"]), [], "a child was refused before its deadline");
      await s.clock.advance(1_001);
      assert.equal(code(s.jobs.cA?.value), "timeout");
      assert.equal(code(s.jobs.cB?.value), "timeout");
      assert.deepEqual(s.stalls(), []);
      await finish(s.t, s.clock);
    },
  );
}

test("stall 4: no refusal while a child of a blocked slot's tree holds a reservation and is not submitted", async () => {
  const s = await setup({ size: 3, maxWorkers: 3 });
  await threeBlocked(s);
  s.child("cA", A, "ta");
  s.child("cB", B, "tb");
  // C's child has passed the core's checks and holds its place, but has not reached the queue.
  const held = s.t.reserve(0, true, tree(C, tok("tc"), true));
  assert.ok(held, "the reservation was refused");
  await flush();
  assert.deepEqual(s.answered(["cA", "cB"]), [], "a child was refused for a stall that is not one");
  await s.clock.advance(29_999);
  assert.deepEqual(s.answered(["cA", "cB"]), []);
  await s.clock.advance(2);
  assert.equal(code(s.jobs.cA?.value), "timeout");
  assert.equal(code(s.jobs.cB?.value), "timeout");
  assert.deepEqual(s.stalls(), []);
  held.release();
  await finish(s.t, s.clock);
});

test("stall 4: no refusal inside an ending slot's second, and a queued child starts when its end is observed", async () => {
  const s = await setup({ size: 3, maxWorkers: 3, endMode: "manual" });
  s.root("rX", X, "tx", { deadlineMs: 5_000 });
  s.root("rA", A, "ta");
  s.root("rB", B, "tb");
  await flush();
  await s.block("rA");
  await s.block("rB");
  s.child("cA", A, "ta");
  s.child("cB", B, "tb");
  await flush();
  const rx = s.tf.execOf("rX");
  await s.clock.advance(5_000); // rX is out of time: its executor is ending
  assert.equal(rx.endCalls, 1, "the deadline did not end rX's executor");
  await s.clock.advance(900);
  assert.deepEqual(s.answered(["cA", "cB"]), [], "a child was refused while the slot was ending");
  rx.settleEnd();
  await flush();
  assert.equal(s.tf.starts().length, 4, "no queued child started when the end was observed");
  assert.deepEqual(s.answered(["cA", "cB"]), []);
  assert.deepEqual(s.stalls(), []);
  await finish(s.t, s.clock);
});

test("stall 4: a free index or an idle live slot starts the queued child at once", async () => {
  const free = await setup({ size: 3, maxWorkers: 3 });
  free.root("rA", A, "ta");
  free.root("rB", B, "tb");
  await flush();
  await free.block("rA");
  await free.block("rB");
  free.child("cA", A, "ta");
  await flush();
  assert.deepEqual(free.tf.starts(), ["rA", "rB", "cA"], "the child did not take the free index");
  assert.equal(free.jobs.cA?.done, false);
  assert.deepEqual(free.stalls(), []);
  await finish(free.t, free.clock);

  const idle = await setup({ size: 2, maxWorkers: 2 });
  idle.root("rX", X, "tx");
  idle.root("rA", A, "ta");
  await flush();
  await idle.end("rX"); // its executor stays up, without a job
  await idle.block("rA");
  idle.child("cA", A, "ta");
  await flush();
  assert.deepEqual(
    idle.tf.starts(),
    ["rX", "rA", "cA"],
    "the child did not take the idle executor",
  );
  assert.equal(idle.jobs.cA?.done, false);
  assert.deepEqual(idle.stalls(), []);
  await finish(idle.t, idle.clock);
});

// Case 5.
test("stall 5: a lost slot counts as stuck: one child is refused at once when slot-lost is emitted, not before", async () => {
  const s = await setup({ size: 3, maxWorkers: 3, endMode: "manual" });
  s.root("rX", X, "tx", { deadlineMs: 5_000 });
  s.root("rA", A, "ta");
  s.root("rB", B, "tb");
  await flush();
  await s.block("rA");
  await s.block("rB");
  s.child("cA", A, "ta");
  s.child("cB", B, "tb");
  await flush();
  await s.clock.advance(5_000); // rX's executor is killed; its end is never observed
  await s.clock.advance(900);
  assert.deepEqual(s.answered(["cA", "cB"]), [], "a child was refused inside the first second");
  assert.ok(!kinds(s.t.events).includes("slot-lost"));
  await s.clock.advance(100);
  assert.ok(
    kinds(s.t.events).includes("slot-lost"),
    "the slot was not lost: the test proved nothing",
  );
  const got = s.answered(["cA", "cB"]);
  assert.equal(
    got.length,
    1,
    "exactly one child must be refused when the slot is lost; got " + got,
  );
  stallRefusal(s.jobs[got[0] as string], got[0] as string);
  await finish(s.t, s.clock);
});

// Case 6.
test("stall 6: at maxWorkers 3 one tree's frames 0 to 2 block in compose and frame 3 is refused at once", async () => {
  const s = await setup({ size: 3, maxWorkers: 3 });
  s.root("f0", A, "tt");
  await flush();
  await s.block("f0");
  for (const n of ["f1", "f2"]) {
    s.child(n, A, "tt");
    await flush();
    await s.block(n);
  }
  assert.deepEqual(s.tf.starts(), ["f0", "f1", "f2"]);
  s.child("f3", A, "tt");
  await flush();
  stallRefusal(s.jobs.f3, "frame 3");
  assert.deepEqual(s.tf.starts(), ["f0", "f1", "f2"], "frame 3 reached an executor");
  await finish(s.t, s.clock);
});

test("stall 6: at maxWorkers 9 a lone tree with frames 0 to 6 blocked and frame 7 running is never refused", async () => {
  const s = await setup({ size: 9, maxWorkers: 9 });
  const names = Array.from({ length: 8 }, (_, i) => "f" + i);
  s.root("f0", A, "tt");
  await flush();
  await s.block("f0");
  for (const n of names.slice(1)) {
    s.child(n, A, "tt");
    await flush();
    if (n !== "f7") await s.block(n);
  }
  assert.deepEqual(s.tf.starts(), names, "a frame did not start");
  await s.clock.advance(29_000);
  assert.deepEqual(s.answered(names.slice(1)), [], "a frame was refused");
  assert.deepEqual(s.stalls(), []);
  for (const n of [...names].reverse()) {
    if (n !== "f7") await s.answer(n);
    await s.end(n);
  }
  for (const n of names) assert.equal(code(s.jobs[n]?.value), "ok", n);
  await finish(s.t, s.clock);
});

// Cases 7 to 9: the victim.
test("stall 7: the victim is the key that holds the most executors", async () => {
  const s = await setup({ size: 4, maxWorkers: 4 });
  s.root("rA", A, "ta");
  await flush();
  await s.block("rA");
  s.child("cA1", A, "ta");
  await flush();
  await s.block("cA1");
  s.root("rB", B, "tb");
  s.root("rC", C, "tc");
  await flush();
  await s.block("rB");
  await s.block("rC");
  assert.deepEqual(s.tf.starts(), ["rA", "cA1", "rB", "rC"]);
  s.child("gA", A, "ta"); // A's grandchild
  s.child("cB", B, "tb");
  await flush();
  s.child("cC", C, "tc");
  await flush();
  assert.deepEqual(s.answered(["gA", "cB", "cC"]), ["gA"], "the victim was not A's grandchild");
  stallRefusal(s.jobs.gA, "gA");
  await finish(s.t, s.clock);
});

// The tie goes to the newest tree whatever order the children queued in, so a victim picked by queue order fails one order.
for (const order of [
  ["cC", "cA", "cB"],
  ["cB", "cC", "cA"],
  ["cA", "cB", "cC"],
]) {
  test(
    "stall 8: a tie goes to the newest tree: C's child is refused, children queued " + order,
    async () => {
      const s = await setup({ size: 3, maxWorkers: 3 });
      await threeBlocked(s);
      for (const n of order) {
        s.child(n, ...(KEY[n] as [string, string]));
        await flush();
      }
      assert.deepEqual(s.answered(order), ["cC"], "the refused child was not C's");
      stallRefusal(s.jobs.cC, "cC");
      await finish(s.t, s.clock);
    },
  );
}

test("stall 9: the keyless group is one key: with a tenant's newest tree beside it, the newer keyless tree loses", async () => {
  const s = await setup({ size: 3, maxWorkers: 3 });
  s.go("rK1", open(tok("k1")));
  s.go("rK2", open(tok("k2")));
  s.root("rA", A, "ta"); // the tenant's tree started last
  await flush();
  for (const n of ["rK1", "rK2", "rA"]) await s.block(n);
  assert.deepEqual(s.tf.starts(), ["rK1", "rK2", "rA"]);
  s.go("cK1", open(tok("k1"), true));
  s.go("cA", tree(A, tok("ta"), true));
  await flush();
  s.go("cK2", open(tok("k2"), true));
  await flush();
  assert.deepEqual(
    s.answered(["cK1", "cK2", "cA"]),
    ["cK2"],
    "the newer keyless tree's child was not refused",
  );
  stallRefusal(s.jobs.cK2, "cK2");
  await finish(s.t, s.clock);
});

test("stall 9: with only keyless trees the newest tree's child is refused", async () => {
  const s = await setup({ size: 2, maxWorkers: 2 });
  s.go("rK1", open(tok("k1")));
  s.go("rK2", open(tok("k2")));
  await flush();
  await s.block("rK1");
  await s.block("rK2");
  s.go("cK1", open(tok("k1"), true));
  s.go("cK2", open(tok("k2"), true));
  await flush();
  assert.deepEqual(s.answered(["cK1", "cK2"]), ["cK2"]);
  stallRefusal(s.jobs.cK2, "cK2");
  await finish(s.t, s.clock);
});

// Case 10.
test("stall 10: jobs with no tree that fill the pool are never refused and end timeout", async () => {
  const s = await setup({ size: 2, maxWorkers: 2 });
  s.go("p1");
  s.go("p2");
  await flush();
  await s.block("p1");
  await s.block("p2");
  s.go("q1");
  s.go("q2");
  await flush();
  await s.clock.advance(29_999);
  assert.deepEqual(s.answered(["q1", "q2"]), [], "a call with no tree was refused");
  await s.clock.advance(2);
  assert.equal(code(s.jobs.q1?.value), "timeout");
  assert.equal(code(s.jobs.q2?.value), "timeout");
  assert.deepEqual(s.stalls(), []);
  await finish(s.t, s.clock);
});

// Case 11.
test("stall 11: a nested job whose token is not held here stays queued while a held tree's child is refused", async () => {
  const s = await setup({ size: 3, maxWorkers: 3 });
  await threeBlocked(s);
  s.child("nx", D, "tx"); // its root is on another scheduler
  await flush();
  const refused = await stallOfThree(s);
  assert.ok(["cA", "cB", "cC"].includes(refused));
  assert.equal(s.jobs.nx?.done, false, "the unheld nested job was refused or started");
  assert.equal(s.tf.starts().includes("nx"), false);
  await finish(s.t, s.clock);
});

test("stall 11: with only such jobs queued nothing is refused", async () => {
  const s = await setup({ size: 3, maxWorkers: 3 });
  await threeBlocked(s);
  s.child("nx1", D, "tx1");
  s.child("nx2", E, "tx2");
  await flush();
  await s.clock.advance(29_999);
  assert.deepEqual(s.answered(["nx1", "nx2"]), [], "an unheld nested job was refused");
  await s.clock.advance(2);
  assert.equal(code(s.jobs.nx1?.value), "timeout");
  assert.equal(code(s.jobs.nx2?.value), "timeout");
  assert.deepEqual(s.stalls(), []);
  await finish(s.t, s.clock);
});

// Case 12.
test("stall 12: a capped root queued beside a stall is never the victim and stays queued", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 }); // each key may run one tree
  await threeBlocked(s);
  s.root("rA2", A, "ta2"); // A is at its share: this root waits for it
  await flush();
  assert.equal(s.jobs.rA2?.done, false);
  const refused = await stallOfThree(s);
  assert.ok(["cA", "cB", "cC"].includes(refused));
  assert.equal(s.jobs.rA2?.done, false, "the capped root was refused");
  assert.equal(s.tf.starts().includes("rA2"), false);
  await finish(s.t, s.clock);
});

test("stall 12: a capped root queued beside blocked roots with no queued child is not refused", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 });
  await threeBlocked(s);
  s.root("rA2", A, "ta2");
  await flush();
  await s.clock.advance(29_999);
  assert.equal(s.jobs.rA2?.done, false, "the capped root was refused");
  assert.deepEqual(s.stalls(), []);
  await finish(s.t, s.clock);
});

// Case 13.
const ALLOWED = new Set([
  "kind",
  "slot",
  "correlationId",
  "classification",
  "security",
  "dropped",
  "fix",
  "at",
]);
test("stall 13: one compose-stalled event per refusal, with the fixed fields and no tenant or token", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 });
  await threeBlocked(s);
  const refused = await stallOfThree(s);
  assert.equal(s.stalls().length, 1, "no compose-stalled event: the test proved nothing");
  const e = s.stalls()[0] as (typeof s.t.events)[number];
  assert.equal(e.slot, null);
  assert.equal(e.correlationId, "c-" + refused);
  assert.equal(e.classification, "every-slot-waiting");
  assert.equal(e.security, false);
  assert.equal(e.dropped, 0);
  assert.equal(e.fix, FIX);
  assert.equal(e.fix, sched.COMPOSE_STALLED_FIX);
  for (const k of Object.keys(e)) assert.ok(ALLOWED.has(k), "an unexpected field " + k);
  const text = JSON.stringify(s.t.events);
  for (const m of [A, B, C, "token-secret"]) assert.ok(!text.includes(m), "an event carries " + m);
  await finish(s.t, s.clock);
});

// The parent composes again and its new child is refused, n times at one instant.
async function refuseAgain(s: S, n: number) {
  const names: string[] = [];
  for (let i = 0; i < n; i++) {
    await s.answer("rC");
    await s.block("rC");
    const name = "cC" + (i + 2);
    s.child(name, C, "tc");
    await flush();
    stallRefusal(s.jobs[name], name);
    names.push(name);
  }
  return names;
}
test("stall 13: two refusals inside one second give one event now and the second when the window ends", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 });
  await threeBlocked(s);
  await stallOfThree(s);
  const [second] = await refuseAgain(s, 1);
  assert.equal(s.stalls().length, 1, "the second event was not held to the window's end");
  await s.clock.advance(999);
  assert.equal(s.stalls().length, 1);
  await s.clock.advance(1);
  assert.equal(s.stalls().length, 2);
  assert.equal(s.stalls()[1]?.correlationId, "c-" + second);
  assert.equal(s.stalls()[1]?.dropped, 0);
  await finish(s.t, s.clock);
});

test("stall 13: refusals beyond the first inside one second are coalesced into one event with dropped counting them", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 });
  await threeBlocked(s);
  await stallOfThree(s);
  const more = await refuseAgain(s, 2);
  assert.equal(s.stalls().length, 1);
  await s.clock.advance(999);
  assert.equal(s.stalls().length, 1);
  await s.clock.advance(1);
  assert.equal(s.stalls().length, 2);
  assert.equal(s.stalls()[1]?.dropped, 1);
  assert.equal(s.stalls()[1]?.correlationId, "c-" + more[1], "the newest refusal is the one held");
  await finish(s.t, s.clock);
});

test("stall 13: with no onEvent the default sink prints one restact: line that ends in the fix and names no tenant or token", async () => {
  const lines: string[] = [];
  const warn = mock.method(console, "warn", (...a: unknown[]) => void lines.push(a.join(" ")));
  try {
    const s = await setup({ size: 2, maxWorkers: 3, onEvent: null });
    await threeBlocked(s);
    const refused = await stallOfThree(s);
    const mine = lines.filter((l) => l.startsWith("restact: compose-stalled"));
    assert.equal(mine.length, 1, "lines: " + lines.join(" | "));
    assert.equal(
      mine[0],
      "restact: compose-stalled slot=- correlation=c-" +
        refused +
        " classification=every-slot-waiting: " +
        FIX,
    );
    for (const m of [A, B, C, "token-secret"])
      assert.ok(!(mine[0] as string).includes(m), "the line carries " + m);
    await finish(s.t, s.clock);
  } finally {
    warn.mock.restore();
  }
});

// Case 14.
test("stall 14: a subscriber that submits from inside compose-stalled finds the refused child gone and takes its place", async () => {
  let s!: S;
  let called = 0;
  let mine: W | undefined;
  const made = await setup({
    size: 3,
    maxWorkers: 3,
    maxQueue: 3, // the three children fill the queue
    onEvent: ((e: { kind: string }) => {
      if (e.kind !== "compose-stalled") return;
      called++;
      mine = s.go("d", tree(D, tok("td")));
    }) as never,
  });
  s = made;
  await threeBlocked(s);
  const refused = await stallOfThree(s);
  assert.equal(called, 1, "the subscriber was not called: the test proved nothing");
  assert.ok(mine);
  assert.equal(mine.done, false, "the subscriber's call was refused: " + code(mine.value));
  stallRefusal(s.jobs[refused], refused);
  await finish(s.t, s.clock);
});

// Case 15.
test("stall 15: a call that maxQueue refused while the child was queued is accepted after the refusal", async () => {
  const s = await setup({ size: 3, maxWorkers: 3, maxQueue: 3 });
  await threeBlocked(s);
  await stallOfThree(s);
  const d = s.go("d", tree(D, tok("td")));
  await flush();
  assert.equal(d.done, false, "the place of the refused child was not released: " + code(d.value));
  await finish(s.t, s.clock);
});

test("stall 15: a call that maxQueuedBytes refused while the child was queued is accepted after the refusal", async () => {
  const s = await setup({ size: 3, maxWorkers: 3, maxQueuedBytes: 1000 });
  await threeBlocked(s);
  for (const [n, tenant, token] of [
    ["cA", A, "ta"],
    ["cB", B, "tb"],
  ] as const)
    s.child(n, tenant, token, { bytes: 300 });
  s.child("cC", C, "tc", { bytes: 300 });
  await flush();
  const got = s.answered(["cA", "cB", "cC"]);
  assert.equal(got.length, 1, "no child was refused: the test proved nothing");
  const d = s.go("d", tree(D, tok("td")), { bytes: 400 }); // 900 held would make 1300; 600 held makes 1000
  await flush();
  assert.equal(d.done, false, "the bytes of the refused child were not released: " + code(d.value));
  await finish(s.t, s.clock);
});

// Case 16.
test("stall 16: a closed scheduler refuses queued jobs with the pool is closed, never the stall message", async () => {
  const s = await setup({ size: 3, maxWorkers: 3 });
  await threeBlocked(s);
  s.child("cA", A, "ta");
  s.child("cB", B, "tb");
  await flush();
  const closing = s.t.close();
  await flush();
  for (const n of ["cA", "cB"]) {
    assert.equal(s.jobs[n]?.done, true, n);
    const o = s.jobs[n]?.value as { ok: boolean; error: { code: string; message: string } };
    assert.equal(o.ok, false);
    assert.equal(o.error.code, "unavailable");
    assert.equal(o.error.message, "the pool is closed");
  }
  const late = s.child("cC", C, "tc");
  await flush();
  assert.equal((late.value as { error: { message: string } }).error.message, "the pool is closed");
  assert.deepEqual(s.stalls(), []);
  await s.clock.advance(120_000);
  await closing;
});

test("stall: an aborted queued child in a stall ends as an aborted call (timeout), and no other child is refused for it", async () => {
  const s = await setup({ size: 3, maxWorkers: 3 });
  await threeBlocked(s);
  const ac = new AbortController();
  s.child("cA", A, "ta", { signal: ac.signal });
  s.child("cB", B, "tb");
  await flush();
  ac.abort();
  await flush();
  // An aborted call is timeout, answered at once (the clock has not moved).
  assert.equal(s.jobs.cA?.done, true, "the aborted child was not answered at once");
  assert.equal(code(s.jobs.cA?.value), "timeout");
  assert.equal(s.jobs.cB?.done, false, "cB was refused for the aborted child");
  s.child("cC", C, "tc");
  await flush();
  assert.deepEqual(s.answered(["cB", "cC"]), [], "a stall without a child of A's tree was refused");
  s.child("cA2", A, "ta"); // the last child completes the stall
  await flush();
  const got = s.answered(["cB", "cC", "cA2"]);
  assert.equal(got.length, 1, "exactly one other child must be refused; refused: " + got);
  stallRefusal(s.jobs[got[0] as string], got[0] as string);
  assert.equal(code(s.jobs.cA?.value), "timeout", "the aborted child's outcome changed");
  assert.equal(
    ((s.jobs.cA as W).value as { error: { message: string } }).error.message,
    "deadline exceeded",
    "the aborted child was answered with the stall refusal",
  );
  assert.equal(s.stalls().length, 1);
  await finish(s.t, s.clock);
});

test("stall: a compose mark does not outlive its job", async () => {
  const s = await setup({ size: 2, maxWorkers: 2 });
  s.root("rA", A, "ta", { deadlineMs: 1_000 });
  s.root("rB", B, "tb");
  await flush();
  await s.block("rA"); // its mark is set when the deadline ends the job
  s.root("p", C, "tp"); // a plain root, queued for the index rA's slot frees
  await flush();
  await s.clock.advance(1_001);
  assert.equal(code(s.jobs.rA?.value), "timeout");
  assert.deepEqual(s.tf.starts(), ["rA", "rB", "p"], "the plain root did not take the freed index");
  await s.block("rB");
  s.child("cB", B, "tb");
  await flush();
  assert.deepEqual(s.answered(["cB"]), [], "a child was refused while the plain root ran");
  // The plain root waits on an event import: a stale compose mark would make its slot look stuck.
  await s.block("p", "event");
  s.child("cP", C, "tp");
  await flush();
  assert.deepEqual(
    s.answered(["cB", "cP"]),
    [],
    "a slot that waits on an event import was counted as stuck",
  );
  await s.answer("p");
  await s.end("p");
  assert.equal(code(s.jobs.p?.value), "ok");
  assert.equal(
    s.tf.starts().includes("cB"),
    true,
    "the child did not start when the plain root ended",
  );
  assert.deepEqual(s.stalls(), []);
  await finish(s.t, s.clock);
});

test("stall: an onEvent that throws does not stop the pool", async () => {
  const s = await setup({
    size: 2,
    maxWorkers: 3,
    onEvent: (() => {
      throw new Error("x");
    }) as never,
  });
  await threeBlocked(s);
  const refused = await stallOfThree(s);
  assert.equal(s.stalls().length, 1, "the subscriber was not called: the test proved nothing");
  const kids = ["cA", "cB", "cC"].filter((n) => n !== refused);
  const parent = parentOf(refused);
  await s.answer(parent);
  await s.block(parent);
  s.child(refused + "2", ...(KEY[refused] as [string, string]));
  await flush();
  stallRefusal(s.jobs[refused + "2"], "the new child after a subscriber threw");
  await s.clock.advance(1_000); // the second event was held to the end of the window
  assert.equal(s.stalls().length, 2, "the second refusal raised no event");
  // The other trees run to the end.
  await unwind(s, parent, kids);
  for (const n of ["rA", "rB", "rC", ...kids]) assert.equal(code(s.jobs[n]?.value), "ok", n);
  await finish(s.t, s.clock);
});

test("stall: a tree that lets go of every executor and takes one again ranks by its new start", async () => {
  const s = await setup({ size: 3, maxWorkers: 3 });
  // A root of key A in transit keeps A's record alive across n1's end, so a first start kept on the record would show.
  const transit = s.t.reserve(0, false, tree(A, tok("troot")));
  assert.ok(transit, "the reservation was refused");
  s.child("n1", A, "tt"); // a native root's first uploaded child: nested, on a token no job here holds
  await flush();
  await s.end("n1"); // tt holds nothing now
  s.root("rB", B, "tb");
  s.root("rC", C, "tc");
  await flush();
  s.child("n2", A, "tt"); // tt takes an executor again, after B and C
  await flush();
  for (const n of ["rB", "rC", "n2"]) await s.block(n);
  assert.deepEqual(s.tf.starts(), ["n1", "rB", "rC", "n2"]);
  s.child("cT", A, "tt");
  s.child("cB", B, "tb");
  await flush();
  s.child("cC", C, "tc");
  await flush();
  assert.deepEqual(
    s.answered(["cT", "cB", "cC"]),
    ["cT"],
    "the tree with the newest start was not the victim",
  );
  stallRefusal(s.jobs.cT, "cT");
  transit.release();
  await finish(s.t, s.clock);
});

// Two queued jobs of one tree (the late grandchild of #593 makes them): the refusal of the newest leaves the tree's
// slot stuck, so the pool is still stalled unless the scheduler checks again after each refusal.
test("stall: the pool is checked again after a refusal, so a tree with two queued children does not stay stalled", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 });
  // A starts last, so its tree is the newest and the victim.
  s.root("rB", B, "tb");
  s.root("rC", C, "tc");
  s.root("rA", A, "ta");
  await flush();
  for (const n of ["rB", "rC", "rA"]) await s.block(n);
  assert.deepEqual(s.tf.starts(), ["rB", "rC", "rA"]);
  s.child("cA", A, "ta");
  s.child("cA2", A, "ta");
  s.child("cB", B, "tb");
  await flush();
  assert.deepEqual(s.answered(["cA", "cA2", "cB"]), [], "refused before the stall was complete");
  s.child("cC", C, "tc"); // completes the stall
  await flush();
  stallRefusal(s.jobs.cA2, "the newest job of the newest tree");
  // One refusal does not end this stall: A's other child is still queued and A's slot is still stuck.
  const refused = s.answered(["cA", "cA2", "cB", "cC"]);
  assert.deepEqual(
    refused,
    ["cA", "cA2"],
    "the pool stayed stalled after the first refusal, or another tree lost the second child; refused at once: " +
      refused,
  );
  assert.equal(
    (s.stalls()[0] as { correlationId: string }).correlationId,
    "c-cA2",
    "the first refusal is the newest job of the newest tree",
  );
  for (const n of refused) stallRefusal(s.jobs[n], n);
  await s.clock.advance(29_999);
  assert.equal(s.answered(["cA", "cA2", "cB", "cC"]).length, 2, "a third child was refused");
  await finish(s.t, s.clock);
});

// ADR 0023 amendment 2026-12-13 (ruling 35), cases 17 to 22: in a full pool the last free executor goes to a queued child
// of a held tree ahead of roots, so a root cannot compose into the full pool and stall it again.

// Case 17's pool: roots of A and C run and B's root blocks in compose; the pool (maxWorkers 3) is full. A root of D, new
// to the scheduler and so first in the fair order, is queued next. The caller then queues what it tests.
async function fullPool(s: S) {
  s.root("rA", A, "ta");
  s.root("rB", B, "tb");
  s.root("rC", C, "tc");
  await flush();
  await s.block("rB"); // at size 2, rC starts now
  assert.deepEqual(s.tf.starts(), ["rA", "rB", "rC"], "the pool did not fill");
  s.root("rD", D, "td");
  await flush();
}

// Case 17.
test("full pool 17: a freed executor goes to the held tree's child ahead of a new root", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 });
  await fullPool(s);
  s.child("cB", B, "tb");
  await flush();
  assert.deepEqual(s.tf.starts(), ["rA", "rB", "rC"], "a queued job started in a full pool");
  await s.end("rC");
  assert.deepEqual(
    s.tf.starts(),
    ["rA", "rB", "rC", "cB"],
    "the new root took the last executor ahead of the held tree's child",
  );
  assert.equal(s.jobs.rD?.done, false);
  await s.end("rA");
  assert.deepEqual(
    s.tf.starts(),
    ["rA", "rB", "rC", "cB", "rD"],
    "D's root did not start after A's",
  );
  assert.deepEqual(s.stalls(), []);
  await finish(s.t, s.clock);
});

// Case 18.
test("full pool 18: with an executor to spare the fair pick holds: the new root goes first", async () => {
  const s = await setup({ size: 2, maxWorkers: 4 });
  await fullPool(s);
  s.child("cB", B, "tb");
  await flush();
  await s.end("rC"); // its idle executor and the free index make two free
  assert.deepEqual(
    s.tf.starts(),
    ["rA", "rB", "rC", "rD"],
    "the fair pick changed with a spare executor",
  );
  await s.end("rA");
  assert.deepEqual(s.tf.starts(), ["rA", "rB", "rC", "rD", "cB"]);
  await finish(s.t, s.clock);
});

// Case 19.
test("full pool 19: an executor that is not reusable frees the pool's last index, and B's child takes it", async () => {
  const s = await setup({ size: 2, maxWorkers: 3, reusable: false });
  await fullPool(s);
  s.child("cB", B, "tb");
  await flush();
  await s.end("rC"); // the executor ends after its job and frees its index
  assert.deepEqual(
    s.tf.starts(),
    ["rA", "rB", "rC", "cB"],
    "the new root took the freed index ahead of the held tree's child",
  );
  await s.end("rA");
  assert.deepEqual(s.tf.starts(), ["rA", "rB", "rC", "cB", "rD"]);
  await finish(s.t, s.clock);
});

test("full pool 19: a reusable executor ended at its deadline frees the last index, and B's child takes it", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 });
  s.root("rA", A, "ta");
  s.root("rB", B, "tb");
  s.root("rC", C, "tc", { deadlineMs: 1_000 });
  await flush();
  await s.block("rB");
  s.root("rD", D, "td");
  s.child("cB", B, "tb");
  await flush();
  assert.deepEqual(s.tf.starts(), ["rA", "rB", "rC"]);
  await s.clock.advance(1_001);
  assert.equal(code(s.jobs.rC?.value), "timeout");
  assert.deepEqual(
    s.tf.starts(),
    ["rA", "rB", "rC", "cB"],
    "the new root took the index that a deadline freed ahead of the held tree's child",
  );
  await finish(s.t, s.clock);
});

// Case 20.
test("full pool 20: two idle executors keep the fair pick until the last", async () => {
  const s = await setup({ size: 2, maxWorkers: 4 });
  s.root("rB", B, "tb");
  await flush();
  await s.block("rB");
  s.root("rP", P, "tp");
  await flush();
  await s.block("rP", "event");
  s.root("rX", X, "tx");
  s.root("rY", Y, "ty");
  await flush();
  await s.answer("rP"); // three roots run beside B's, above size: the pool is full
  assert.deepEqual(s.tf.starts(), ["rB", "rP", "rX", "rY"]);
  s.root("rD", D, "td");
  await flush();
  s.child("cB", B, "tb");
  await flush();
  await s.end("rX"); // its executor stays idle: the size bound holds the queue
  assert.deepEqual(s.tf.starts(), ["rB", "rP", "rX", "rY"], "a job started above size");
  await s.end("rY");
  assert.deepEqual(
    s.tf.starts(),
    ["rB", "rP", "rX", "rY", "rD"],
    "with two idle executors the held tree's child jumped the fair pick",
  );
  await s.end("rP");
  assert.deepEqual(s.tf.starts(), ["rB", "rP", "rX", "rY", "rD", "cB"]);
  await finish(s.t, s.clock);
});

// Case 21.
async function twoComposing(s: S) {
  s.root("rA", A, "ta");
  s.root("rB", B, "tb");
  await flush();
  await s.block("rB");
  s.root("rC", C, "tc");
  await flush();
  await s.block("rC");
  s.root("rE", E, "te");
  await flush();
  assert.deepEqual(s.tf.starts(), ["rA", "rB", "rC", "rE"], "the pool did not fill");
}
test("full pool 21: children follow the fair order among themselves", async () => {
  const s = await setup({ size: 2, maxWorkers: 4 });
  await twoComposing(s);
  s.child("cC", C, "tc");
  s.child("cB", B, "tb");
  await flush();
  await s.end("rE");
  assert.deepEqual(
    s.tf.starts().slice(4),
    ["cB"],
    "C's child started before B's, whose last start is older",
  );
  await s.end("rA");
  assert.deepEqual(s.tf.starts().slice(4), ["cB", "cC"]);
  await finish(s.t, s.clock);
});

// Case 21 as written has no root queued, so the fair pick passes it too; with a new root queued first, only the
// child-first rule gives this order.
test("full pool 21: children follow the fair order among themselves, and both go ahead of a new root", async () => {
  const s = await setup({ size: 2, maxWorkers: 4 });
  await twoComposing(s);
  s.root("rD", D, "td");
  await flush();
  s.child("cC", C, "tc");
  s.child("cB", B, "tb");
  await flush();
  await s.end("rE");
  assert.deepEqual(
    s.tf.starts().slice(4),
    ["cB"],
    "a root, or C's child, took the last executor first",
  );
  await s.end("rA");
  assert.deepEqual(s.tf.starts().slice(4), ["cB", "cC"]);
  await s.end("cB");
  assert.deepEqual(s.tf.starts().slice(4), ["cB", "cC", "rD"]);
  await finish(s.t, s.clock);
});

// Case 22.
test("full pool 22: a nested job whose token is not held here does not jump a root", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 });
  await fullPool(s);
  s.child("n", B, "tz"); // its root is on another scheduler: no job here holds tz
  await flush();
  await s.end("rC");
  assert.deepEqual(
    s.tf.starts(),
    ["rA", "rB", "rC", "rD"],
    "the unheld nested job went ahead of a root",
  );
  assert.equal(s.jobs.n?.done, false);
  await s.end("rA");
  assert.deepEqual(s.tf.starts().slice(4), ["n"]);
  await finish(s.t, s.clock);
});

test("full pool 22: a nested job that carries a held token goes first, as a cold build that B's child leads does", async () => {
  const s = await setup({ size: 2, maxWorkers: 3 });
  await fullPool(s);
  s.child("build", B, "tb");
  await flush();
  await s.end("rC");
  assert.deepEqual(
    s.tf.starts(),
    ["rA", "rB", "rC", "build"],
    "the nested job of a held token waited behind a root",
  );
  assert.equal(s.jobs.rD?.done, false);
  await finish(s.t, s.clock);
});

test("full pool: a capped root stays skipped while its key's held child takes the last executor", async () => {
  const s = await setup({ size: 2, maxWorkers: 3, maxRunningPerKey: 1 });
  await fullPool(s);
  s.root("rB2", B, "tb2"); // B holds its one share, so this root is capped; it is queued before B's child
  s.child("cB", B, "tb");
  await flush();
  await s.end("rC");
  assert.deepEqual(
    s.tf.starts(),
    ["rA", "rB", "rC", "cB"],
    "a root went ahead of the held tree's child, or the capped root started",
  );
  await s.end("rA");
  assert.deepEqual(
    s.tf.starts(),
    ["rA", "rB", "rC", "cB", "rD"],
    "the capped root started under B's share",
  );
  assert.equal(s.jobs.rB2?.done, false);
  await finish(s.t, s.clock);
});
