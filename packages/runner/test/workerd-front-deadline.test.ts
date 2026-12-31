// W5c (ADR 0026 section 4; W5 decisions section 4, #314): the front's deadline, signal, cancel and cpuMs, over a fake
// namespace. The front's clock alone ends a call, wherever it is: admission, the executor queue, the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUSY,
  deferred,
  GRANT,
  IN,
  isErr,
  mk,
  okRun,
  SRC,
  sleep,
  until,
  wasmCall,
} from "./workerd-front-helpers.ts";

const never = () => new Promise<never>(() => {});
const boom = () => {
  throw new Error("fake failed");
};
const reject = () => Promise.reject(new Error("fake rejected"));

// A late rejection or a throw from a fake must never surface as an unhandled rejection.
function watchRejections() {
  const seen: unknown[] = [];
  const h = (e: unknown) => seen.push(e);
  process.on("unhandledRejection", h);
  return {
    async done() {
      await sleep(60);
      process.off("unhandledRejection", h);
      assert.deepEqual(seen, [], "an unhandled rejection reached the host");
    },
  };
}

test("a run that never answers ends as timeout within 1 s of deadlineMs, and the front pushes cancel", async () => {
  const { driver, fake } = await mk({ run: never });
  const t0 = performance.now();
  const o = await driver.invoke(SRC, IN, { deadlineMs: 300 });
  const took = performance.now() - t0;
  assert.ok(isErr(o, "timeout"), JSON.stringify(o));
  assert.ok(took >= 280 && took < 1300, "ended after " + took + " ms");
  const s = fake.sessions[0];
  await until(() => (s?.cancels.length ?? 0) === 1, "cancel");
  assert.equal(s?.cancels[0], s?.runs[0]?.opts.token, "cancel names the frame's token");
});

test("at the root's settle the front cancels each live frame, then releases and disposes without awaiting", async () => {
  // release and dispose never answer: the call must still resolve.
  const { driver, fake } = await mk({ run: never, release: never, dispose: never });
  const o = await driver.invoke(SRC, IN, { deadlineMs: 150 });
  assert.ok(isErr(o, "timeout"));
  const s = fake.sessions[0];
  await until(() => s?.released === 1 && s?.disposed === 1, "release and dispose");
  assert.deepEqual(s?.order, ["run", "cancel", "release", "dispose"]);
});

test("a normal result releases and disposes once, after the run", async () => {
  const { driver, fake } = await mk();
  const o = await driver.invoke(SRC, IN, { deadlineMs: 5000 });
  assert.equal(o.ok, true);
  const s = fake.sessions[0];
  await until(() => s?.released === 1 && s?.disposed === 1, "release and dispose");
  assert.deepEqual(s?.order, ["run", "release", "dispose"]);
});

test("a signal already aborted at entry settles timeout before anything is sent", async () => {
  const { driver, fake } = await mk();
  const o = await driver.invoke(SRC, IN, { deadlineMs: 5000, signal: AbortSignal.abort() });
  assert.ok(isErr(o, "timeout"), JSON.stringify(o));
  const v = await driver.validate(SRC, { signal: AbortSignal.abort() });
  assert.ok(isErr(v, "timeout"), JSON.stringify(v));
  const w = await driver.wasmVerbs.invoke(
    new Uint8Array(8),
    IN,
    wasmCall({ signal: AbortSignal.abort() }),
  );
  assert.ok(isErr(w, "timeout"), JSON.stringify(w));
  const c = await driver.wasmVerbs.compile(new Uint8Array(8), {
    recompile: false,
    signal: AbortSignal.abort(),
  });
  assert.ok(isErr(c, "timeout"), JSON.stringify(c));
  assert.deepEqual(fake.log, [], "an aborted call reached the namespace");
});

test("a signal while admission waits settles timeout and cancels the admit", async () => {
  const { driver, fake } = await mk({ tryAdmit: () => BUSY, admit: never });
  const ctl = new AbortController();
  const call = driver.invoke(SRC, IN, { deadlineMs: 60_000, signal: ctl.signal });
  await until(() => fake.ops("admit").length === 1, "admit");
  const t0 = performance.now();
  ctl.abort();
  const o = await call;
  assert.ok(isErr(o, "timeout"), JSON.stringify(o));
  assert.ok(performance.now() - t0 < 1000, "the abort took too long to settle the call");
  await until(() => fake.ops("cancelAdmit").length === 1, "cancelAdmit");
});

test("the deadline while admission waits settles timeout and cancels the admit", async () => {
  const { driver, fake } = await mk({ tryAdmit: () => BUSY, admit: never });
  const t0 = performance.now();
  const o = await driver.invoke(SRC, IN, { deadlineMs: 250 });
  assert.ok(isErr(o, "timeout"), JSON.stringify(o));
  assert.ok(performance.now() - t0 < 1250);
  await until(() => fake.ops("cancelAdmit").length === 1, "cancelAdmit");
  assert.equal(fake.sessions.length, 0);
});

test("a signal while the frame waits in the executor's queue settles timeout and cancels the frame", async () => {
  // The fake never reaches the bridge: the frame is queued behind others, as when the executor's ids are leased.
  const { driver, fake } = await mk({ run: never });
  const ctl = new AbortController();
  const call = driver.invoke(SRC, IN, { deadlineMs: 60_000, signal: ctl.signal });
  await until(() => fake.sessions[0]?.runs.length === 1, "the queued frame");
  ctl.abort();
  const o = await call;
  assert.ok(isErr(o, "timeout"), JSON.stringify(o));
  const s = fake.sessions[0];
  await until(() => (s?.cancels.length ?? 0) === 1, "cancel");
  assert.equal(s?.cancels[0], s?.runs[0]?.opts.token);
});

test("a signal while the child runs settles timeout, and the bridge then refuses everything", async () => {
  let imported = 0;
  const { driver, fake } = await mk({
    run: async (r) => {
      // The child is running: it has polled once.
      await r.bridge.poll(1);
      return never();
    },
  });
  const ctl = new AbortController();
  const call = driver.invoke(SRC, IN, {
    deadlineMs: 60_000,
    signal: ctl.signal,
    imports: {
      compose: {
        invoke: () => {
          imported++;
          return IN;
        },
      },
    },
  });
  await until(() => fake.sessions[0]?.runs.length === 1, "the running frame");
  await sleep(20);
  ctl.abort();
  const o = await call;
  assert.ok(isErr(o, "timeout"), JSON.stringify(o));
  const bridge = fake.sessions[0]?.runs[0]?.bridge;
  assert.ok(bridge);
  assert.deepEqual(await bridge.poll(2), { stop: true }, "a poll after settle must answer stop");
  const r = (await bridge.call("compose", "invoke", ["v", IN])) as { k: string };
  assert.equal(r.k, "host", "an import after settle must answer host");
  assert.equal(imported, 0, "the import ran after the call settled");
});

test("a late run result or rejection after the call settled is dropped", async () => {
  const late = deferred<unknown>();
  const { driver, fake } = await mk({ run: () => late.promise });
  const rej = watchRejections();
  const o = await driver.invoke(SRC, IN, { deadlineMs: 100 });
  assert.ok(isErr(o, "timeout"));
  late.resolve(okRun());
  await sleep(30);
  assert.equal(fake.sessions[0]?.released, 1, "a late result released the session again");
  const late2 = deferred<unknown>();
  const second = await mk({ run: () => late2.promise });
  const o2 = await second.driver.invoke(SRC, IN, { deadlineMs: 100 });
  assert.ok(isErr(o2, "timeout"));
  late2.reject(new Error("late failure"));
  await rej.done();
});

test("cpuMs is the time left when the run is sent, never lower than it (section 4)", async () => {
  const gate = deferred<unknown>();
  const { driver, fake } = await mk(
    { tryAdmit: () => BUSY, admit: () => gate.promise },
    { slots: { anonymous: 1 } },
  );
  const t0 = performance.now();
  const call = driver.invoke(SRC, IN, { deadlineMs: 3000 });
  await until(() => fake.ops("admit").length === 1, "admit");
  await sleep(400);
  gate.resolve(GRANT);
  const o = await call;
  assert.equal(o.ok, true, JSON.stringify(o));
  const r = fake.sessions[0]?.runs[0];
  assert.ok(r);
  assert.ok(Number.isSafeInteger(r.cpuMs), "cpuMs must be a safe integer");
  // Waiting for the slot used time, so the limit left for the child is lower than the deadline.
  assert.ok(r.cpuMs <= 3000 - 390, "cpuMs " + r.cpuMs + " ignores the 400 ms spent in admission");
  // The limit is rounded up, so it is never below what was left when the frame reached the executor.
  assert.ok(
    r.cpuMs >= Math.ceil(3000 - (r.sentAt - t0)),
    "cpuMs " + r.cpuMs + " is below the time left",
  );
});

test("validate and compile get the driver's 10 s limit as cpuMs", async () => {
  const { driver, fake } = await mk({
    run: (r) => (r.kind === "cc" ? { kind: "error", code: "host-error", message: "x" } : okRun()),
  });
  await driver.validate(SRC);
  await driver.wasmVerbs.compile(new Uint8Array(8), { recompile: false });
  for (const s of fake.sessions) {
    const r = s.runs[0];
    assert.ok(r);
    assert.ok(
      Number.isSafeInteger(r.cpuMs) && r.cpuMs <= 10_000 && r.cpuMs >= 9_900,
      "cpuMs " + r.cpuMs + " for " + r.kind,
    );
  }
  assert.equal(fake.sessions.length, 2);
});

test("a fake that throws on every method never makes a call reject", async () => {
  const rej = watchRejections();
  const everyThrow = (kind: "sync" | "async") => {
    const f = kind === "sync" ? boom : reject;
    return {
      tryAdmit: f,
      admit: f,
      cancelAdmit: f,
      run: f,
      cancel: f,
      release: f,
      dispose: f,
    };
  };
  for (const kind of ["sync", "async"] as const) {
    // tryAdmit throws: nothing started
    const a = await mk(everyThrow(kind));
    const oa = await a.driver.invoke(SRC, IN, { deadlineMs: 500 });
    assert.ok(!oa.ok, kind + ": tryAdmit failing");
    // admitted, then run, cancel, release and dispose throw
    const b = await mk({ ...everyThrow(kind), tryAdmit: () => GRANT });
    const ob = await b.driver.invoke(SRC, IN, { deadlineMs: 500 });
    assert.ok(
      !ob.ok && ["host-error", "unavailable"].includes(ob.error.code),
      kind + ": " + JSON.stringify(ob),
    );
    assert.equal(ob.error.minted, true);
    // admit throws and cancelAdmit throws under a deadline
    const c = await mk({ ...everyThrow(kind), tryAdmit: () => BUSY });
    const oc = await c.driver.invoke(SRC, IN, { deadlineMs: 200 });
    assert.ok(!oc.ok, kind + ": admit failing");
    // the same through cancel: a timeout whose cancel throws
    const d = await mk({ run: never, cancel: f(kind), release: f(kind), dispose: f(kind) });
    const od = await d.driver.invoke(SRC, IN, { deadlineMs: 120 });
    assert.ok(isErr(od, "timeout"), kind + ": " + JSON.stringify(od));
  }
  await rej.done();
});

function f(kind: "sync" | "async") {
  return kind === "sync" ? boom : reject;
}
