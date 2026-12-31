// #593 (ADR 0023 composition, ADR 0026 sections 8 and 9): a job's descendants never outlive that job's own end, so two
// uploaded invocations of one tree never run at once. Three rules:
//   E: when a job settles, every job of its tree that started after it ends inside that settle, last first, before the
//      job's own outcome is delivered (a queued one ends unavailable, nothing ran; a running one is killed).
//   R: while a settled job's compose import still runs, a nested submit of its tree is refused unavailable, nothing ran.
//   H: a nested job's outcome is delivered only once its own compose import has returned; a root answers at once.
// A child's deadline is its submit time plus the time its parent had left when it composed, so a child submitted after
// the import's hops ends later than its parent: the scheduler cannot tell it is late from its deadline alone.
// Fake executor and fake clock; a job is named by its source. Every import awaits and returns its child's promise, as the
// core's composeImport.invoke does, so a held outcome is not a hang the test made.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "./contract.ts";
import { bytes } from "./invoke-helpers.ts";
import {
  code,
  FakeClock,
  flush,
  type JobSpec,
  kinds,
  makeSched,
  tracedFactory,
} from "./scheduler-helpers.ts";

const TOKEN = "token-late-grandchild";
const root = { token: TOKEN, tenant: "tenant-a" };
const nested = { token: TOKEN, tenant: "tenant-a", nested: true };
const R_MS = 60_000;
const C_MS = 10_000;
// The wire text, written out here so a wrong constant in the scheduler cannot pass.
const PARENT_ENDED = "the frame that composed this call has ended and nothing ran";

type Imports = NonNullable<JobSpec["imports"]>;
type Call = { remainingMs: number };
type Tree = { token: string; tenant: string; nested?: boolean };
type Compose = (call: Call, n: number) => unknown;

async function setup(size = 4, shared?: FakeClock) {
  const clock = shared ?? new FakeClock();
  const tf = tracedFactory();
  const t = await makeSched({ size, maxWorkers: size, factory: tf.f, clock });
  const outcome = new Map<string, Outcome<Uint8Array>>();
  const calls = new Map<string, number>();
  // The raw promise, so an import can await a child the way the core does; n counts this job's compose calls from 1.
  const go = (
    name: string,
    tree: Tree,
    deadlineMs: number,
    compose?: Compose,
    kind: "run" | "validate" = "run",
    signal?: AbortSignal,
  ) => {
    const imports = {
      compose: {
        invoke: async (_r: string, _b: unknown, call: Call) => {
          const n = (calls.get(name) ?? 0) + 1;
          calls.set(name, n);
          return compose ? compose(call, n) : bytes("v");
        },
      },
    } as unknown as Imports;
    const p = t.s.submit({
      kind,
      source: name,
      input: bytes(""),
      deadlineMs,
      tree,
      imports,
      signal,
    } as never);
    void p.then((o) => outcome.set(name, o));
    return p;
  };
  const exec = (name: string) =>
    tf.f.execs.find((e) => e.sent.some((j) => (j as { source: string }).source === name));
  // Handed to an executor and not ended: it is, or may be, running.
  const running = (name: string) => {
    const e = exec(name);
    return e !== undefined && !e.gone && e.endCalls === 0 && e.busy;
  };
  const bridge = async (name: string, id = 1) => {
    const e = exec(name);
    assert.ok(e, name + " was never handed to an executor");
    e.bridge(id, "compose");
    await flush();
  };
  // A gate an import awaits, so the test decides when the import returns.
  const gate = () => {
    let open!: () => void;
    const p = new Promise<void>((r) => (open = r));
    return {
      p,
      open: () => {
        open();
        return flush();
      },
    };
  };
  const refused = (name: string, what: string) => {
    const o = outcome.get(name);
    assert.equal(code(o), "unavailable", what + ": refused unavailable");
    assert.equal(
      o && !o.ok && o.error.message,
      PARENT_ENDED,
      what + ": the refusal says the composer ended",
    );
    assert.equal(exec(name), undefined, what + ": nothing was handed to an executor");
  };
  return { clock, tf, t, go, exec, running, bridge, gate, refused, outcome };
}
type S = Awaited<ReturnType<typeof setup>>;

// R composes C; C's import is importOfC. R's later composes run onNext (the parent's next child). Returns once C's
// executor is up and has asked to compose.
// onResume runs in R's continuation after its first import's child has answered: the instant R "resumes", before any
// later timer callback.
async function composedChild(s: S, importOfC: Compose, onNext?: Compose, onResume?: () => void) {
  s.go("R", root, R_MS, async (call, n) => {
    if (n > 1) {
      onNext?.(call, n);
      return bytes("v");
    }
    const o = await s.go("C", nested, C_MS, importOfC);
    onResume?.();
    return o;
  });
  await flush();
  await s.bridge("R");
  await s.bridge("C");
}

test("late grandchild 1: G submitted a tick after C's timer is ended with C, so it is not running when R resumes", async () => {
  const s = await setup();
  const hop = s.gate();
  const seen: boolean[] = [];
  const resumed: boolean[] = [];
  await composedChild(
    s,
    async (call) => {
      await hop.p; // the hops between the import and the child's submit
      return s.go("G", nested, call.remainingMs);
    },
    () => {
      s.go("C2", nested, R_MS);
      seen.push(s.running("C2"));
    },
    () => resumed.push(s.running("G")),
  );
  await s.clock.advance(1);
  await hop.open();
  assert.equal(s.running("G"), true, "setup: G should be running before C ends");
  await s.clock.advance(C_MS - 1); // C's deadline is C_MS from t=0; G's is C_MS + 1
  assert.equal(s.exec("C")?.endCalls, 1, "setup: C should have been ended at its deadline");
  assert.deepEqual(
    resumed,
    [false],
    "G was still running when R resumed: two uploaded frames at once",
  );
  await s.bridge("R", 2); // R composes its next child
  assert.deepEqual(seen, [true], "R's next child C2 should run");
  assert.equal(
    code(s.outcome.get("G")),
    "timeout",
    "G ends with its composer, timeout, not at its own later deadline",
  );
});

test("late grandchild 2: G ending with C at one tick is ended by C's end, so it is not running when R resumes", async () => {
  const s = await setup();
  const seen: boolean[] = [];
  const resumed: boolean[] = [];
  await composedChild(
    s,
    async (call) => s.go("G", nested, call.remainingMs), // same instant: same deadline as C, its timer queued after C's
    () => {
      s.go("C2", nested, R_MS);
      seen.push(s.running("C2"));
    },
    () => resumed.push(s.running("G")),
  );
  assert.equal(s.running("G"), true, "setup: G should be running before C ends");
  await s.clock.advance(C_MS);
  await s.bridge("R", 2);
  assert.deepEqual(
    resumed,
    [false],
    "G was still running when R resumed at the tick C ended: two uploaded frames at once",
  );
  assert.deepEqual(seen, [true], "R's next child C2 should run");
});

test("late grandchild 3: a child submitted within a millisecond after its parent's timer is refused and never reaches an executor", async () => {
  const s = await setup();
  const hop = s.gate();
  await composedChild(s, async () => {
    await hop.p;
    return s.go("G", nested, 1);
  });
  await s.clock.advance(C_MS);
  assert.equal(s.exec("C")?.endCalls, 1, "setup: C should have been ended at its deadline");
  const execs = s.tf.f.execs.length;
  const evs = kinds(s.t.events);
  await hop.open();
  s.refused("G", "G");
  assert.equal(s.tf.f.execs.length, execs, "G took an executor start");
  assert.deepEqual(kinds(s.t.events), evs, "G's refusal emitted an event");
  assert.equal(s.running("R"), true, "R must not be touched by the refusal of its grandchild");
});

test("late grandchild 3b: a child submitted well after its parent was ended by a breach is refused", async () => {
  const s = await setup();
  const hop = s.gate();
  await composedChild(s, async (call) => {
    await hop.p;
    return s.go("G", nested, call.remainingMs); // seconds left: nothing here depends on timer slack
  });
  s.exec("C")?.bridge(2, "compose"); // a second request while the first is outstanding: a protocol breach
  await flush();
  assert.ok(kinds(s.t.events).includes("protocol-breach"), "setup: the breach should have ended C");
  const execs = s.tf.f.execs.length;
  const evs = kinds(s.t.events);
  await s.clock.advance(100);
  await hop.open();
  s.refused("G", "G");
  assert.equal(s.tf.f.execs.length, execs, "G took an executor start");
  assert.deepEqual(kinds(s.t.events), evs, "G's refusal emitted an event");
});

test("late grandchild 4: an import answered after the caller expired reaches no executor, and a dead executor's import never runs", async () => {
  const s = await setup();
  let calls = 0;
  const g = s.gate();
  s.go("C", nested, C_MS, async () => {
    calls++;
    await g.p;
    return bytes("v");
  });
  await flush();
  await s.bridge("C");
  assert.equal(calls, 1, "setup: the import should have run");
  await s.clock.advance(C_MS);
  const e = s.exec("C");
  assert.ok(e && e.endCalls > 0, "setup: C's executor should have been ended at its deadline");
  await g.open();
  assert.deepEqual(e.replies, [], "a reply reached the executor of a job that had expired");
  e.bridge(2, "compose"); // a message the killed executor had queued
  await flush();
  assert.equal(calls, 1, "a killed executor's queued import ran");
});

test("late grandchild 4b: a nested job's outcome waits for its compose import", async () => {
  const s = await setup();
  const g = s.gate();
  s.go("C", nested, C_MS, async () => {
    await g.p;
    return bytes("v");
  });
  await flush();
  await s.bridge("C");
  await s.clock.advance(C_MS);
  assert.ok(
    (s.exec("C")?.endCalls ?? 0) > 0,
    "setup: C's executor should have been ended at its deadline",
  );
  assert.equal(
    s.outcome.has("C"),
    false,
    "C's outcome was delivered while its compose import still ran",
  );
  await g.open();
  assert.equal(code(s.outcome.get("C")), "timeout", "C ends timeout once its import has returned");
});

test("late grandchild 4c: a job that opens a tree answers at once, not after its compose import", async () => {
  const s = await setup();
  const g = s.gate();
  s.go("R", root, C_MS, async () => {
    await g.p;
    return bytes("v");
  });
  await flush();
  await s.bridge("R");
  await s.clock.advance(C_MS);
  assert.equal(code(s.outcome.get("R")), "timeout", "a root's outcome is not held by its import");
  await g.open();
});

test("late grandchild 5: a queued grandchild leaves the queue unavailable when its composer is ended, with no stall event", async () => {
  const s = await setup(3);
  // X, another tree, keeps a slot busy and unblocked, so the pool is full without being stalled.
  s.go("X", { token: "token-x", tenant: "tenant-b" }, R_MS);
  await composedChild(s, async (call) => s.go("G", nested, call.remainingMs));
  assert.equal(s.exec("G"), undefined, "setup: G should be waiting for an executor");
  assert.equal(
    s.t.events.some((e) => e.kind === "compose-stalled"),
    false,
    "setup: this pool must not be stalled",
  );
  s.exec("C")?.bridge(2, "compose"); // a breach ends C with its whole deadline left
  await flush();
  assert.ok(kinds(s.t.events).includes("protocol-breach"), "setup: the breach should have ended C");
  s.refused("G", "the queued G");
  assert.equal(
    s.t.events.some((e) => e.kind === "compose-stalled"),
    false,
    "no stall event for a child that left",
  );
});

test("late grandchild 6: after the import has returned, the parent's next child is admitted and runs", async () => {
  const s = await setup();
  const hop = s.gate();
  await composedChild(
    s,
    async () => {
      await hop.p;
      return s.go("G", nested, 1);
    },
    () => void s.go("C2", nested, R_MS),
  );
  await s.clock.advance(C_MS);
  await hop.open(); // the orphaned import has returned: that is what lets the next child in
  await s.bridge("R", 2);
  assert.equal(s.running("C2"), true, "R's next child was refused or never started");
  s.exec("C2")?.done();
  await flush();
  assert.equal(s.outcome.get("C2")?.ok, true);
});

test("late grandchild 7: a build is exempt: a nested validate job submitted after its composer ended runs, and one running is not killed", async () => {
  const s = await setup();
  const g = s.gate();
  await composedChild(s, async () => {
    await g.p;
    return bytes("v");
  });
  void s.go("V1", nested, R_MS, undefined, "validate"); // started after C, still running when C ends
  await flush();
  assert.equal(s.running("V1"), true, "setup: V1 should be running");
  await s.clock.advance(C_MS);
  assert.ok((s.exec("C")?.endCalls ?? 0) > 0, "setup: C should have been ended at its deadline");
  assert.equal(s.running("V1"), true, "a build running beside its composer's end was killed");
  void s.go("V2", nested, R_MS, undefined, "validate"); // submitted while C's import still runs
  await flush();
  assert.equal(s.running("V2"), true, "a build was refused as a late frame");
  await g.open();
});

test("late grandchild 8: a nested job whose tree has no record on this scheduler is admitted", async () => {
  const s = await setup();
  // The root of this token runs on another scheduler behind the same core (ADR 0023, two pools).
  void s.go("N", { token: "token-elsewhere", tenant: "tenant-a", nested: true }, C_MS);
  await flush();
  assert.equal(s.running("N"), true);
});

test("late grandchild 9: an executor exit of C while composing ends G with it", async () => {
  const s = await setup();
  await composedChild(s, async (call) => s.go("G", nested, call.remainingMs));
  assert.equal(s.running("G"), true, "setup: G should be running before C's executor exits");
  s.exec("C")?.crash("exit");
  await flush();
  assert.ok(
    (s.exec("G")?.endCalls ?? 0) > 0,
    "G's executor was not ended when its composer's executor exited",
  );
  assert.equal(code(s.outcome.get("G")), "timeout");
  assert.equal(s.running("R"), true, "R is not the composer: it stays");
});

// R composes C, C composes G, G composes H (each import returns its child's promise); R's second compose runs onNext.
// Returns once H is running. order lists the outcomes in delivery order.
async function chainOfFour(s: S, onNext: Compose, order: string[] = []) {
  const track = (name: string, p: Promise<Outcome<Uint8Array>>) => {
    void p.then(() => order.push(name));
    return p;
  };
  s.go("R", root, R_MS, async (call, n) => {
    if (n > 1) return onNext(call, n);
    return track(
      "C",
      s.go("C", nested, C_MS, async (c1) =>
        track(
          "G",
          s.go("G", nested, c1.remainingMs, async (c2) =>
            track("H", s.go("H", nested, c2.remainingMs)),
          ),
        ),
      ),
    );
  });
  await flush();
  await s.bridge("R");
  await s.bridge("C");
  await s.bridge("G");
  assert.equal(s.running("H"), true, "setup: H should be running");
}

test("late grandchild 10: with R, C, G and H, ending C ends H then G before C's outcome, and R's next child runs", async () => {
  const s = await setup(6);
  const order: string[] = [];
  await chainOfFour(s, () => s.go("C2", nested, R_MS), order);
  await s.clock.advance(C_MS);
  assert.ok((s.exec("H")?.endCalls ?? 0) > 0, "H's executor was not ended with its ancestor");
  assert.ok((s.exec("G")?.endCalls ?? 0) > 0, "G's executor was not ended with its ancestor");
  assert.deepEqual(order, ["H", "G", "C"], "H, then G, were delivered before C's outcome");
  assert.equal(code(s.outcome.get("C")), "timeout");
  assert.equal(code(s.outcome.get("G")), "timeout");
  assert.equal(code(s.outcome.get("H")), "timeout");
  assert.equal(s.running("R"), true, "R is not the composer: it stays");
  await s.bridge("R", 2);
  assert.equal(s.running("C2"), true, "R's next child was refused or never started");
});

test("late grandchild 11: after an end at depth 4, a late frame of the parent's next child is still refused", async () => {
  const s = await setup(6);
  const hop = s.gate();
  await chainOfFour(s, () =>
    s.go("C2", nested, C_MS, async () => {
      await hop.p;
      return s.go("G2", nested, 5000);
    }),
  );
  await s.clock.advance(C_MS); // C's timer ends G and H with it
  assert.equal(code(s.outcome.get("C")), "timeout", "setup: C's outcome is delivered");
  await s.bridge("R", 2);
  assert.equal(s.running("C2"), true, "setup: R's next child is admitted");
  await s.bridge("C2");
  s.exec("C2")?.bridge(2, "compose"); // a second request while the first is outstanding: C2 ends, its import runs on
  await flush();
  assert.ok(
    kinds(s.t.events).includes("protocol-breach"),
    "setup: the breach should have ended C2",
  );
  await hop.open(); // C2's orphaned import composes G2 after C2 ended
  s.refused("G2", "G2, a late frame of C2, after an earlier end at depth 4");
});

test("late grandchild 12: a root that ends while its child composes keeps refusing until its own import returns", async () => {
  const s = await setup();
  const hop = s.gate();
  s.go("R", root, C_MS, async () => {
    await s.go("C", nested, C_MS, async (call) => s.go("G", nested, call.remainingMs));
    await hop.p; // R's import is still running after C's has returned
    return s.go("X", nested, 5000);
  });
  await flush();
  await s.bridge("R");
  await s.bridge("C");
  assert.equal(s.running("G"), true, "setup: G should be running before R ends");
  await s.clock.advance(C_MS); // R's timer ends C and G with it
  assert.equal(code(s.outcome.get("R")), "timeout", "setup: a root answers at once");
  await hop.open();
  s.refused("X", "X, composed by the import of a root that ended");
});

test("late grandchild 13: a nested job's outcome stays held while its import awaits a child on another scheduler", async () => {
  // ADR 0023, two pools behind one core: pool A's scheduler cannot end what runs on pool B, so only H keeps R waiting.
  const a = await setup();
  const b = await setup(4, a.clock);
  const resumed: boolean[] = [];
  a.go("R", root, R_MS, async () => {
    const o = await b.go("C", nested, C_MS, async (call) => a.go("G", nested, call.remainingMs));
    resumed.push(a.running("G"));
    return o;
  });
  await flush();
  await a.bridge("R");
  await b.bridge("C");
  assert.equal(a.running("G"), true, "setup: G should be running on pool A");
  b.exec("C")?.bridge(2, "compose"); // C ends on pool B with seconds left
  await flush();
  assert.ok(kinds(b.t.events).includes("protocol-breach"), "setup: the breach should have ended C");
  await a.clock.advance(5000);
  assert.deepEqual(resumed, [], "R resumed on pool A while its grandchild G still runs there");
  assert.equal(a.running("G"), true, "setup: G runs to its own deadline");
  await a.clock.advance(C_MS - 5000); // G's own deadline
  assert.deepEqual(resumed, [false], "R resumes once G has ended");
});

test("late grandchild 14: a nested job's outcome stays held while its import runs, however long", async () => {
  const s = await setup();
  const slow = s.gate();
  await composedChild(s, async () => {
    await slow.p;
    return bytes("v");
  });
  await s.clock.advance(C_MS);
  await s.clock.advance(5000); // well past the executors' own end bound
  assert.equal(
    s.outcome.has("C"),
    false,
    "C's outcome was delivered while its compose import still ran",
  );
  await slow.open();
  assert.equal(code(s.outcome.get("C")), "timeout", "C ends timeout once its import has returned");
});

test("late grandchild 15: the parent's next child is admitted once the import has returned, however long it ran", async () => {
  const s = await setup();
  const slow = s.gate();
  s.go("R", root, R_MS, async () => {
    await s.go("C", nested, C_MS, async () => {
      await slow.p;
      return bytes("v");
    });
    return s.go("C2", nested, R_MS); // R resumed: its next child
  });
  await flush();
  await s.bridge("R");
  await s.bridge("C");
  await s.clock.advance(C_MS);
  await s.clock.advance(5000);
  await slow.open();
  assert.notEqual(
    code(s.outcome.get("C2")),
    "unavailable",
    "R's next child was refused as a late frame",
  );
  assert.equal(s.running("C2"), true, "R's next child should run");
});

test("late grandchild 16: a request abort of C ends its running child before C's outcome", async () => {
  const s = await setup();
  const ctl = new AbortController();
  const order: string[] = [];
  s.go("R", root, R_MS, async () =>
    s.go(
      "C",
      nested,
      C_MS,
      async (call) => {
        const g = s.go("G", nested, call.remainingMs);
        void g.then(() => order.push("G"));
        return g;
      },
      "run",
      ctl.signal,
    ),
  );
  await flush();
  await s.bridge("R");
  await s.bridge("C");
  assert.equal(s.running("G"), true, "setup: G should be running before the abort");
  ctl.abort();
  await flush();
  assert.ok(
    (s.exec("G")?.endCalls ?? 0) > 0,
    "G's executor was not ended when C's request aborted",
  );
  assert.equal(code(s.outcome.get("G")), "timeout");
  assert.deepEqual(order, ["G"], "G ended before C's outcome");
  assert.equal(s.outcome.get("C")?.ok, false, "C ends with the abort");
  assert.equal(s.running("R"), true, "R is not the composer: it stays");
});

test("late grandchild 17: a held nested outcome is delivered after close() once its import returns", async () => {
  const s = await setup();
  const g = s.gate();
  s.go("C", nested, C_MS, async () => {
    await g.p;
    return bytes("v");
  });
  await flush();
  await s.bridge("C");
  await s.clock.advance(C_MS);
  assert.equal(s.outcome.has("C"), false, "setup: C's outcome is held by its import");
  const closing = s.t.close();
  await g.open();
  await s.clock.advance(5000); // the executors' end bound
  await closing;
  assert.equal(
    code(s.outcome.get("C")),
    "timeout",
    "the held outcome was not delivered when its import returned",
  );
});

test("late grandchild 17b: close() resolves while a held nested outcome's import never returns, and the outcome stays undelivered", async () => {
  // close() waits for each job's executor to end, not for the held outcome: a stuck import in the core
  // must not make shutdown unbounded. The hold itself stays (rule 3) and is delivered if the import returns later.
  const s = await setup();
  const g = s.gate();
  s.go("C", nested, C_MS, async () => {
    await g.p;
    return bytes("v");
  });
  await flush();
  await s.bridge("C");
  await s.clock.advance(C_MS);
  assert.equal(s.outcome.has("C"), false, "setup: C's outcome is held by its import");
  let closed = false;
  void s.t.close().then(() => (closed = true));
  // A bounded check on the fake clock: far past the executors' end bound, never an await that could hang.
  for (let i = 0; i < 12; i++) await s.clock.advance(5000);
  await flush();
  const resolved = closed;
  const delivered = s.outcome.has("C");
  await g.open(); // lets a red run finish: the import returns, so nothing is left pending
  for (let i = 0; i < 3; i++) await s.clock.advance(5000);
  await flush();
  assert.equal(resolved, true, "close() is still pending while the held import runs");
  assert.equal(delivered, false, "close() delivered the held outcome before its import returned");
  assert.equal(
    code(s.outcome.get("C")),
    "timeout",
    "the held outcome is delivered once the import returns",
  );
});

test("late grandchild 18: a queued grandchild whose own deadline is the instant its composer ends is a timeout", async () => {
  // A queued job whose own deadline has come ends timeout, as its own timer would end it at that instant; before its
  // deadline the composer's end makes it unavailable (case 5).
  const s = await setup(3);
  s.go("X", { token: "token-x", tenant: "tenant-b" }, R_MS);
  await composedChild(s, async (call) => s.go("G", nested, call.remainingMs)); // G's deadline is C's
  assert.equal(s.exec("G"), undefined, "setup: G should be waiting for an executor");
  await s.clock.advance(C_MS); // C's timer fires first, at G's deadline
  assert.equal(code(s.outcome.get("G")), "timeout", "the queued G at its own deadline");
  assert.equal(s.exec("G"), undefined, "G never took an executor");
});
