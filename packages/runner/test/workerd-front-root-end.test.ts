// #648: the root's end settles each descendant's bridge at once on the workerd front, as a nested frame's end does for
// its descendants (#593, workerd-front-late-frame.test.ts). A sent descendant ends timeout, an unsent one unavailable
// with nothing run; each releases its timer and its budget hold, so nothing outlives the tree. The root ends by its
// abort and by its deadline. The cases drive the public driver and the fake executor; the core's closure is played by
// the test, as in the late-frame cases.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compose,
  deferred,
  fakeBudgetNamespace,
  GRANT,
  grantAsked,
  IN,
  imports,
  isErr,
  isSettled,
  mk,
  NOTHING_RAN,
  nest,
  never,
  type Outcome,
  okRun,
  owner,
  SRC,
  sleep,
  TENANT,
  until,
  watchTimers,
} from "./workerd-front-helpers.ts";

type Out = Outcome<unknown>;
// How the root ends: its request's abort, or its own deadline.
const ENDS = ["abort", "deadline"] as const;

for (const end of ENDS) {
  test(`R1 (${end}): a root's end settles a sent descendant timeout at once and clears its timer`, {
    timeout: 15_000,
  }, async () => {
    const ctlR = new AbortController();
    const w = await mk({
      run: (rec) => {
        if (rec.opts.token === "f1") {
          void compose(rec, "c");
          return never();
        }
        if (rec.opts.token === "f2") {
          void compose(rec, "g");
          return never();
        }
        return never();
      },
    });
    const { raw, fake } = w;
    const timers = watchTimers(30_000);
    try {
      let c: Promise<Out> | undefined;
      let g: Promise<Out> | undefined;
      const root = owner(raw, {
        ...(end === "abort" ? { signal: ctlR.signal } : { deadlineMs: 1000 }),
        imports: imports({
          c: async () => {
            c = nest(raw, {
              deadlineMs: 40_000,
              imports: imports({
                g: async () => {
                  g = nest(raw, { deadlineMs: 50_000 });
                  await g;
                },
              }),
            });
            await c;
          },
        }),
      });
      await until(
        () => g !== undefined && (fake.sessions[0]?.runs.length ?? 0) === 3,
        "R, C, G sent",
      );
      // The root's own timer is under 30,000 ms, so only C's and G's are watched.
      assert.equal(timers.armed(), 2, "setup: C's and G's deadline timers are armed");
      if (end === "abort") ctlR.abort();
      assert.ok(isErr(await root, "timeout"), "the root");
      assert.equal(
        await isSettled(c as Promise<Out>, 200),
        true,
        "C's bridge is still open after the root ended",
      );
      assert.equal(
        await isSettled(g as Promise<Out>, 200),
        true,
        "G's bridge is still open after the root ended",
      );
      assert.ok(isErr(await (c as Promise<Out>), "timeout"), "C");
      assert.ok(isErr(await (g as Promise<Out>), "timeout"), "G");
      assert.equal(timers.armed(), 0, "a descendant's deadline timer outlives the tree");
      const s = fake.sessions[0];
      assert.ok(
        s?.cancels.includes("f2") && s.cancels.includes("f3"),
        "the frames were not cancelled",
      );
    } finally {
      timers.stop();
    }
  });

  test(`R2 (${end}): a root's end settles an unsent descendant unavailable and returns its hold whole`, {
    timeout: 15_000,
  }, async () => {
    // Figure 10,000 s makes the lease unit 10,000 ms; R and C (deadline 1000) each reserve 4000 of the first 14,000 leased.
    // G (deadline 8001) needs 11,001 against 6000 idle, so its lease is asked and held open here (late-frame F9). G is
    // queued, not held, so its hold leaves the queue at the root's end; R3 pins release() against settle() for a held one.
    const late = deferred<void>();
    const bud = fakeBudgetNamespace({
      lease: async (req, n) => {
        if (n >= 1) await late.promise;
        return grantAsked(req);
      },
    });
    const ctlR = new AbortController();
    let probing = false;
    const w = await mk(
      {
        run: (rec) => {
          if (probing) return okRun();
          if (rec.opts.token === "f1") {
            void compose(rec, "c");
            return never();
          }
          if (rec.opts.token === "f2") {
            void compose(rec, "g");
            return never();
          }
          return never();
        },
      },
      { budget: { childSecondsPerDay: 10_000, namespace: bud.ns } },
    );
    const { raw, fake } = w;
    try {
      let c: Promise<Out> | undefined;
      let g: Promise<Out> | undefined;
      const root = owner(raw, {
        deadlineMs: 1000,
        ...(end === "abort" ? { signal: ctlR.signal } : {}),
        imports: imports({
          c: async () => {
            // C outlives the root, so only the root's end can stop G.
            c = nest(raw, {
              deadlineMs: 3000,
              imports: imports({
                g: async () => {
                  g = nest(raw, { deadlineMs: 8001 });
                  await g;
                },
              }),
            });
            await c;
          },
        }),
      });
      await until(() => bud.leases.length === 2 && g !== undefined, "G's lease in the air");
      assert.equal(fake.sessions[0]?.runs.length, 2, "setup: G was sent before its lease was held");
      if (end === "abort") ctlR.abort();
      assert.ok(isErr(await root, "timeout"), "the root");
      assert.equal(
        await isSettled(g as Promise<Out>, 100),
        true,
        "G still waits for its lease after the root ended",
      );
      const o = await (g as Promise<Out>);
      assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
      assert.equal((o as { error: { message: string } }).error.message, NOTHING_RAN);
      assert.ok(isErr(await (c as Promise<Out>), "timeout"), "C is sent: timeout");
      assert.equal(fake.sessions[0]?.runs.length, 2, "G ran");
      // The lease lands late. Idle is then 6000 + 15,001; a probe needing 20,000 is covered only if G holds nothing.
      late.resolve();
      await sleep(50);
      probing = true;
      const probe = await raw.invoke(SRC, IN, {
        deadlineMs: 17_000,
        tree: { token: "P", tenant: TENANT },
      });
      assert.equal(probe.ok, true, `the probe was refused: ${JSON.stringify(probe)}`);
      assert.equal(bud.leases.length, 2, "the probe needed a lease: a hold was not returned whole");
    } finally {
      late.resolve();
    }
  });
}

// A descendant that holds time but was never sent (its root is still waiting for admission) returns the hold whole, not
// as a spent one: a settle("rejected") would charge it, and the probe below would then need a second lease.
for (const end of ENDS) {
  test(`R3 (${end}): a root's end returns the hold of a descendant that was never sent whole`, {
    timeout: 15_000,
  }, async () => {
    const bud = fakeBudgetNamespace({});
    const grant = deferred<unknown>();
    const ctlR = new AbortController();
    let admits = 0;
    const { raw, fake } = await mk(
      { tryAdmit: () => (admits++ === 0 ? grant.promise : GRANT) },
      { budget: { childSecondsPerDay: 10_000, namespace: bud.ns } },
    );
    const root = owner(raw, {
      deadlineMs: 1000,
      ...(end === "abort" ? { signal: ctlR.signal } : {}),
    });
    await until(() => fake.ops("tryAdmit").length === 1, "the root's admission");
    const child = nest(raw, { deadlineMs: 1000 });
    assert.equal(await isSettled(child, 20), false, "setup: the child waits");
    if (end === "abort") ctlR.abort();
    assert.ok(isErr(await root, "timeout") || isErr(await root, "unavailable"), "the root");
    const o = await child;
    assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
    assert.equal(fake.sessions[0]?.runs.length ?? 0, 0, "a frame was sent");
    assert.equal(bud.leases.length, 1, "setup: one lease covers both");
    // Idle is 14,000 with both holds returned whole; a probe needing 7,000 fits only then.
    await sleep(50);
    const probe = await raw.invoke(SRC, IN, {
      deadlineMs: 4000,
      tree: { token: "P", tenant: TENANT },
    });
    assert.equal(probe.ok, true, `the probe was refused: ${JSON.stringify(probe)}`);
    assert.equal(
      bud.leases.length,
      1,
      "the probe needed a lease: a hold was charged, not returned",
    );
  });
}
