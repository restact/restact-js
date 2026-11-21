// The Node pool's bridge never hands a call another call's reply (ADR 0003). A worker blocks in Atomics.wait while
// the main thread answers an import; these tests break the pairing on purpose and check that no principal ever
// sees a value that belongs to another, whatever happens to the worker.
// Internal seams of createPool, untyped and not public, like __crashFirstWorker:
//   __lateNotify  the first reply reaches the worker late: the worker is not yet waiting when the reply lands, and
//                 the main thread notifies long after it stored the flag.
//   __extraReply  the first reply is posted twice.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, fail, ok, text, verb } from "./invoke-helpers.ts";
import { makePool, type Pool } from "./pool-helpers.ts";

type Outcome = Awaited<ReturnType<Pool["invoke"]>>;

const D = 30_000;
const t = (val: string) => ({ tag: "text", val });
// A principal's imports: its own object value and its own subject, nothing else.
const as = (who: string) => ({
  object: { get: () => t(`${who}-object`) },
  identity: { subject: () => who },
});
const READ = verb(
  "obj.get('a'); obj.get('b'); return JSON.stringify(obj.get('p')) + '|' + caller.subject()",
);
const WHO = verb("return caller.subject()");
const NAMES = ["bob", "alice", "carol"];
const ONE = verb("return JSON.stringify(obj.get('p'))");

async function withPool(opts: Parameters<typeof makePool>[0], fn: (p: Pool) => Promise<void>) {
  const p = await makePool(opts);
  try {
    await fn(p);
  } finally {
    await p.close();
  }
}

// A call may fail closed; a 200 must carry the caller's own values and nobody else's.
function onlyOwn(o: Outcome, who: string, others: string[]) {
  if (!o.ok) return;
  const s = text(o.value);
  assert.ok(s.includes(who), `${who} got ${s}`);
  for (const other of others) assert.ok(!s.includes(other), `${who} saw ${other}: ${s}`);
}

// One import per call: a worker that is a reply behind answers with the previous call's value, not its own.
type Step = [who: string, src: string, want: string];
const steps = (): Step[] => [
  ["bob", READ, `"bob-object"|bob`],
  ["alice", ONE, `"alice-object"`],
  ["alice", WHO, "alice"],
  ["carol", ONE, `"carol-object"`],
  ["bob", WHO, "bob"],
  ["alice", ONE, `"alice-object"`],
];

async function runSteps(p: Pool, list: Step[]) {
  const outs: Outcome[] = [];
  for (const [who, src] of list)
    outs.push(await p.invoke(src, bytes(""), { deadlineMs: D, imports: as(who) }));
  // Every outcome is checked for a leak before any is required to succeed, so a leak shows as the leak.
  list.forEach(([who], i) => {
    onlyOwn(
      outs[i] as Outcome,
      who,
      NAMES.filter((n) => n !== who),
    );
  });
  return outs;
}

test("pool: a late notify never hands a principal another principal's reply", async () => {
  await withPool({ size: 1, maxWorkers: 1, __lateNotify: true }, async (p) => {
    const list = steps();
    const outs = await runSteps(p, list);
    list.forEach(([, , want], i) => {
      assert.equal(text(ok(outs[i] as Outcome)), want);
    });
  });
});

test("pool: a duplicate reply kills the worker; the next principal sees only its own values", async () => {
  await withPool({ size: 1, maxWorkers: 1, __extraReply: true }, async (p) => {
    // The duplicate stays queued on the first worker; a reused worker would answer alice with it.
    const list: Step[] = [["bob", ONE, `"bob-object"`], ...steps().slice(1)];
    const outs = await runSteps(p, list);
    list.forEach(([, , want], i) => {
      assert.equal(text(ok(outs[i] as Outcome)), want);
    });
  });
});

test("pool: a duplicate reply inside a call ends that call host-error, never a wrong value", async () => {
  await withPool({ size: 1, maxWorkers: 1, __extraReply: true }, async (p) => {
    // Each import answers with the key it was asked for, and the verb returns all of them: a reply paired with
    // the wrong request shows as a wrong value in a 200.
    const KEYS = verb("return [obj.get('a'), obj.get('b'), obj.get('c')].join(',')");
    const bob = await p.invoke(KEYS, bytes(""), {
      deadlineMs: D,
      imports: { object: { get: (k: string) => t(k) } },
    });
    if (bob.ok) assert.equal(text(bob.value), "a,b,c", `bob's call returned ${text(bob.value)}`);
    const list = steps().slice(1);
    const outs = await runSteps(p, list);
    list.forEach(([, , want], i) => {
      assert.equal(text(ok(outs[i] as Outcome)), want);
    });
    const e = fail(bob);
    assert.equal(e.code, "host-error");
    assert.equal(e.message, "the worker failed during the call");
  });
});

test("pool: a worker killed at its deadline with an import outstanding is never reused", async () => {
  await withPool({ size: 1, maxWorkers: 1 }, async (p) => {
    let release: (() => void) | undefined;
    const slow = new Promise<unknown>((r) => {
      release = () => r(t("bob-object"));
    });
    const bob = await p.invoke(ONE, bytes(""), {
      deadlineMs: 300,
      imports: { object: { get: () => slow } },
    });
    assert.equal(fail(bob).code, "timeout");
    release?.(); // the import settles after the kill: its reply has no worker to reach
    await new Promise((r) => setTimeout(r, 200));
    const alice = await p.invoke(ONE, bytes(""), { deadlineMs: D, imports: as("alice") });
    assert.equal(text(ok(alice)), `"alice-object"`);
  });
});
