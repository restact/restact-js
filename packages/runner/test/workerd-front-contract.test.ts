// W5c (ADR 0026 section 13; W5 decisions section 10 "W5c" item 4, #314): the driver contract suite against the front, with
// W4's Executor behind it and a fake loader that runs the real children in process. Every value between the front and
// the executor, and between the executor and a child, crosses structuredClone, as RPC does. Needs JSPI (Node 24+).
//
// What cannot pass in process, and why. The executor's cpuMs limit is what ends code that never polls the front, and a
// loader that runs the child inside the test's own thread has no such limit. Two checks hand the child exactly that
// code, and running either here would block this process with no timer able to fire, so they are NOT RUN and are
// listed with the reason. W8 runs the whole suite on hosted Cloudflare, where cpuMs exists.
//   p1-invoke-builtin    a catastrophic regex is one native builtin call: no tick hook, so no poll; only cpuMs ends it
//   p1-wasm-invoke-loop  the wasm runner reads no clock and never polls (ADR 0026 section 6): fuel and cpuMs end it
// This split was derived from the checks' guests and the decisions, not measured: the driver did not exist when the
// tests were written. If a third check cannot pass in process, the implementer lists it here with its reason; the
// set below is asserted, so a change is a visible edit.
//
// The suite skips a driver whose preempts is not true. On Node the front reports preempts: false (the clock advances),
// which is correct, so the wrapper below reports true to the suite and the test asserts the front
// itself said false. The checks then measure the deadline behaviour, which is what this file is for.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { type ContractDriver, contractChecks } from "../src/contract/index.ts";
import { encodeFrame, FRAME_RUN } from "../src/frame.ts";
import { createFrameBridge } from "../src/workerd/bridge.ts";
import { WIRE_VERSION } from "../src/workerd/wireVersion.ts";
import { skipNoJspi } from "./workerd-child-helpers.ts";
import { addTree, executorNamespace, ran } from "./workerd-front-fakes.ts";
import {
  type Driver,
  type FakeBudget,
  FakeRpcTarget,
  fakeBudgetNamespace,
  loadFront,
} from "./workerd-front-helpers.ts";

const EXCLUDED: Readonly<Record<string, string>> = {
  "p1-invoke-builtin":
    "a native regex builtin has no tick hook, so nothing polls; only the executor's cpuMs ends it",
  "p1-wasm-invoke-loop":
    "the wasm runner never polls the front (no clock, ADR 0026 section 6); fuel and cpuMs end it",
};

const fronts: Driver[] = [];
// The budget variant (ADR 0026 section 10, #317): a figure no check can spend, so the suite measures the same
// behaviour with the breaker on. The fakes are kept so a test can see the front leased from them.
const budgets: FakeBudget[] = [];
async function makeFront(gate?: Promise<void>, withBudget = false): Promise<ContractDriver> {
  const create = await loadFront();
  const bud = fakeBudgetNamespace();
  if (withBudget) budgets.push(bud);
  // Two anonymous slots match the suite's concurrency of 2, so a full set of fillers leaves the next call queued.
  const d = create({
    executor: executorNamespace(gate),
    RpcTarget: FakeRpcTarget,
    waitUntil: () => {},
    uncontained: true,
    budget: withBudget ? { childSecondsPerDay: 2 ** 31 - 1, namespace: bud.ns } : false,
    slots: { identified: 2, anonymous: 2 },
    onEvent: () => {},
  });
  fronts.push(d);
  return {
    preempts: true,
    asyncImports: d.asyncImports,
    validate: (s, o) => d.validate(s, o),
    // The front refuses an invoke with no tree; the suite's calls carry none, so each gets a root of its own.
    // Options the suite leaves out stay out, so the missing-options case still reaches the front as it is.
    invoke: (s, i, o) => d.invoke(s, i, addTree(o) as never),
    wasmVerbs: {
      maxMemoryBytes: d.wasmVerbs.maxMemoryBytes,
      compile: (c, o) => d.wasmVerbs.compile(c, o) as never,
      invoke: (a, i, o) => d.wasmVerbs.invoke(a, i, addTree(o) as never),
    },
    close: () => d.close(),
  };
}

// Anything still spinning in this process after the last test would hold the file open until the harness kills it.
after(() => {
  setTimeout(() => process.exit(process.exitCode ?? 0), 2000).unref();
});

test("the checks left out of the in-process run exist in the suite", () => {
  const ids = new Set(contractChecks.map((c) => c.id));
  for (const id of Object.keys(EXCLUDED)) assert.ok(ids.has(id), id + " is not a contract check");
  assert.equal(
    Object.keys(EXCLUDED).length,
    2,
    "the in-process gap is exactly the two cpuMs checks",
  );
});

// Green today: it pins that the harness itself works, so a red contract check below is the front's doing.
test("harness: the fake loader runs the real js child behind the executor and a bridge", {
  skip: skipNoJspi,
  timeout: 60_000,
}, async () => {
  const ns = executorNamespace();
  const stub = ns.get(ns.idFromName("anon:L1:0"));
  const r = (await stub.tryAdmit({
    slot: "anon:L1:0",
    level: "L1",
    wire: WIRE_VERSION,
    kind: "js",
  })) as {
    status: string;
    session: { run(...a: unknown[]): Promise<unknown>; release(): void };
  };
  assert.equal(r.status, "admitted");
  const bridge = createFrameBridge({
    RpcTarget: FakeRpcTarget,
    kind: "js",
    deadlineAt: performance.now() + 20_000,
    now: () => performance.now(),
    emit: () => {},
  });
  const frame = encodeFrame(
    FRAME_RUN,
    new TextEncoder().encode("function invoke(input) { return input; }"),
    Uint8Array.of(4, 5),
  );
  bridge.markSent();
  const res = await r.session.run(frame, bridge.target, 20_000, "js", { token: "t1", log: false });
  await bridge.finish(res);
  const out = await bridge.outcome;
  assert.ok(out.ok, JSON.stringify(out));
  assert.deepEqual([...(out.value as Uint8Array)], [4, 5]);
  assert.equal(ran.js, 1);
  r.session.release();
});

test("the front reports preempts false on Node: the suite's wrapper, not the driver, says true", {
  skip: skipNoJspi,
}, async () => {
  await makeFront();
  const d = fronts.at(-1) as Driver;
  assert.equal(d.preempts, false);
  await d.close();
});

for (const check of contractChecks) {
  if (check.id in EXCLUDED) continue;
  test("contract " + check.id, { skip: skipNoJspi, timeout: 180_000 }, async () => {
    const r = await check.run(() => makeFront(), {
      concurrency: 2,
      makeGated: (gate) => makeFront(gate),
    });
    assert.equal(r.status, "pass", r.message);
  });
}

// The same suite with the breaker on and a figure it cannot reach.
for (const check of contractChecks) {
  if (check.id in EXCLUDED) continue;
  test("contract with a budget: " + check.id, { skip: skipNoJspi, timeout: 180_000 }, async () => {
    const r = await check.run(() => makeFront(undefined, true), {
      concurrency: 2,
      makeGated: (gate) => makeFront(gate, true),
    });
    assert.equal(r.status, "pass", r.message);
  });
}

test("the budget variant leased from its BUDGET namespace", { skip: skipNoJspi }, () => {
  // The intercept fired: a front that ignored the namespace would pass every check above without a lease.
  assert.ok(budgets.length > 0, "no budget front was built");
  assert.ok(
    budgets.some((b) => b.leases.length > 0),
    "no front leased from its budget namespace",
  );
});

test("the checks ran real children of every kind behind the executor", { skip: skipNoJspi }, () => {
  // The intercept fired: a front that never reached the loader would pass nothing above.
  assert.ok(ran.js > 0, "no js child ran");
  assert.ok(ran.wr > 0, "no wr child ran");
  assert.ok(ran.cc > 0, "no cc child ran");
});
