// Review tests (#314): the rejected-run class, the cross-tenant guard, child frames of a tree, the wire-mismatch
// classification, the wasm memory clamp and the shape of untrustedHead.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deferred,
  GRANT,
  IN,
  isErr,
  isSettled,
  MiB,
  mk,
  okRun,
  SRC,
  TENANT,
  until,
  wasmCall,
} from "./workerd-front-helpers.ts";

const opts = (o: Record<string, unknown> = {}) => ({ deadlineMs: 5000, ...o });
const FIX = "deploy the front and the executor script from one @restact/runner version";

test("a rejected session.run is a host-error, never 'nothing ran' (I1)", async () => {
  const rejecting = await mk({
    run: () => Promise.reject(new Error("boom")),
  });
  const a = await rejecting.driver.invoke(SRC, IN, opts());
  assert.ok(isErr(a, "host-error"), JSON.stringify(a));
  assert.equal(rejecting.fake.sessions[0]?.runs.length, 1, "the frame must have been sent");

  // A synchronous throw needs a hand-made session: the fake's run is async and would turn it into a rejection.
  let runs = 0;
  const session = {
    run() {
      runs++;
      throw new Error("sync boom");
    },
    cancel() {},
    release() {},
    [Symbol.dispose]() {},
  };
  const executor = {
    idFromName: (name: string) => ({ name }),
    get: () => ({
      tryAdmit: async () => ({ status: "admitted", session }),
      admit: async () => ({ status: "admitted", session }),
      cancelAdmit() {},
    }),
  };
  const sync = await mk({}, { executor });
  const b = await sync.driver.invoke(SRC, IN, opts());
  assert.equal(runs, 1, "the throwing run must have been reached");
  assert.ok(isErr(b, "host-error"), JSON.stringify(b));
});

test("a token reused under another tenant is refused and touches nothing of the first tree (I2)", async () => {
  const hold = deferred<unknown>();
  const { driver, fake } = await mk({ run: () => hold.promise });
  const root = driver.invoke(SRC, IN, opts({ tree: { token: "t", tenant: TENANT } }));
  await until(() => fake.sessions[0]?.runs.length === 1, "the root frame");
  const other = "cd34".repeat(4);
  const o = await driver.invoke(SRC, IN, opts({ tree: { token: "t", tenant: other } }));
  assert.ok(isErr(o, "host-error"), JSON.stringify(o));
  assert.equal(fake.sessions.length, 1, "a second session was admitted");
  assert.equal(fake.sessions[0]?.runs.length, 1, "a frame ran on the first tenant's session");
  assert.equal(fake.sessions[0]?.released, 0, "the first tenant's session was released");
  hold.resolve(okRun());
  assert.equal((await root).ok, true);
});

test("a child waiting for its root's admission ends with the root: timeout once sent, else unavailable (m3)", async () => {
  // The root ends k microtasks after the grant lands. Some k falls between the grant and the root taking its session,
  // and there the child must still be finished, not left to its own deadline.
  for (let k = 0; k < 12; k++) {
    const grant = deferred<unknown>();
    const { driver, fake } = await mk({ tryAdmit: () => grant.promise });
    const ac = new AbortController();
    const tree = { token: "t", tenant: TENANT };
    const root = driver.invoke(SRC, IN, opts({ tree, signal: ac.signal }));
    await until(() => fake.ops("tryAdmit").length === 1, "the root's admission");
    const child = driver.invoke(
      SRC,
      IN,
      opts({ tree: { ...tree, nested: true }, deadlineMs: 20_000 }),
    );
    grant.resolve(GRANT);
    let p: Promise<void> = Promise.resolve();
    for (let i = 0; i < k; i++) p = p.then(() => {});
    await p;
    ac.abort();
    await root;
    assert.ok(await isSettled(child, 1000), `k=${k}: the child waits for its own deadline`);
    const o = await child;
    // The root's end settles the child at once: a sent child ends timeout, one never sent unavailable.
    const sent = (fake.sessions[0]?.runs.length ?? 0) > 1;
    assert.ok(
      isErr(o, sent ? "timeout" : "unavailable"),
      `k=${k} sent=${sent}: ${JSON.stringify(o)}`,
    );
  }
});

test("a child that settles has only its own frame cancelled (M7)", async () => {
  const hold = deferred<unknown>();
  const { driver, fake } = await mk({ run: () => hold.promise });
  const tree = { token: "t", tenant: TENANT };
  const root = driver.invoke(SRC, IN, opts({ tree }));
  await until(() => fake.sessions[0]?.runs.length === 1, "the root frame");
  const child = driver.invoke(SRC, IN, opts({ tree: { ...tree, nested: true }, deadlineMs: 60 }));
  assert.ok(isErr(await child, "timeout"));
  const s = fake.sessions[0];
  await until(() => (s?.cancels.length ?? 0) >= 1, "the child's cancel");
  assert.deepEqual(s?.cancels, [s?.runs[1]?.opts.token]);
  assert.equal(s?.released, 0);
  hold.resolve(okRun());
  await root;
});

test("a child that settled while waiting never runs once the grant arrives (M11)", async () => {
  const grant = deferred<unknown>();
  const { driver, fake } = await mk({ tryAdmit: () => grant.promise });
  const tree = { token: "t", tenant: TENANT };
  const root = driver.invoke(SRC, IN, opts({ tree }));
  await until(() => fake.ops("tryAdmit").length === 1, "the root's admission");
  const child = driver.invoke(SRC, IN, opts({ tree: { ...tree, nested: true }, deadlineMs: 40 }));
  assert.ok(isErr(await child, "timeout"));
  grant.resolve(GRANT);
  assert.equal((await root).ok, true);
  assert.equal(fake.sessions[0]?.runs.length, 1, "the settled child's frame was sent");
});

test("the root's end cancels its live children before the session is released (M28)", async () => {
  const slow = deferred<unknown>();
  const hold = deferred<unknown>();
  const { driver, fake } = await mk({
    run: (_r, ses) => (ses.runs.length === 1 ? slow.promise : hold.promise),
  });
  const tree = { token: "t", tenant: TENANT };
  const root = driver.invoke(SRC, IN, opts({ tree }));
  await until(() => fake.sessions[0]?.runs.length === 1, "the root frame");
  const child = driver.invoke(
    SRC,
    IN,
    opts({ tree: { ...tree, nested: true }, deadlineMs: 20_000 }),
  );
  await until(() => fake.sessions[0]?.runs.length === 2, "the child frame");
  slow.resolve(okRun());
  await root;
  const ses = fake.sessions[0];
  await until(() => (ses?.released ?? 0) === 1, "release");
  const order = ses?.order ?? [];
  assert.ok(order.includes("cancel"), JSON.stringify(order));
  assert.ok(order.indexOf("cancel") < order.indexOf("release"), JSON.stringify(order));
  hold.resolve(okRun());
  await child;
});

test("a wire mismatch and another refusal are told apart in the start-failed event (m5)", async () => {
  // The executor marks a mismatch with a reason field; the front reads that, not the text.
  const w = await mk({
    tryAdmit: () => ({ status: "unavailable", reason: "wire-mismatch", message: FIX }),
  });
  const ow = await w.driver.invoke(SRC, IN, opts());
  assert.ok(isErr(ow, "unavailable"));
  const ew = w.events.find((e) => e.kind === "start-failed");
  assert.equal(ew?.classification, "wire-mismatch");
  assert.ok(ew?.fix?.includes(FIX), JSON.stringify(ew));

  const x = await mk({ tryAdmit: () => ({ status: "unavailable", message: "no capacity" }) });
  await x.driver.invoke(SRC, IN, opts());
  const ex = x.events.find((e) => e.kind === "start-failed");
  assert.equal(ex?.classification, "executor-unavailable");
  assert.equal(ex?.fix, undefined);
});

test("untrustedHead carries the executor's text without surrounding quotes (m8)", async () => {
  const { driver, events } = await mk({
    tryAdmit: () => ({ status: "unavailable", message: "hello" }),
  });
  await driver.invoke(SRC, IN, opts());
  const e = events.find((x) => x.kind === "start-failed");
  assert.equal(e?.untrustedHead, "hello");
});

test("the wasm memory ask is clamped to wasmMaxMemoryBytes and a smaller ask is kept (m6, M13)", async () => {
  const sent = async (ceiling: number, ask: number) => {
    const { driver, fake } = await mk({}, { wasmMaxMemoryBytes: ceiling });
    const o = await driver.wasmVerbs.invoke(new Uint8Array(8), IN, wasmCall({ memoryBytes: ask }));
    assert.equal(o.ok, true, JSON.stringify(o));
    const frame = fake.sessions[0]?.runs[0]?.frame;
    assert.ok(frame, "no frame sent");
    return Buffer.from(frame).toString("hex");
  };
  const clamped = await sent(8 * MiB, 16 * MiB);
  assert.equal(clamped, await sent(8 * MiB, 8 * MiB), "an ask above the ceiling was not clamped");
  assert.notEqual(clamped, await sent(8 * MiB, 4 * MiB), "a smaller ask was raised to the ceiling");
});

test("the front reads an executor's own admission status getter once", async () => {
  // Return the answer directly. The usual fake's structuredClone would consume the getter first.
  let reads = 0;
  const executor = {
    idFromName: (name: string) => ({ name }),
    get: () => ({
      tryAdmit: async () => ({
        get status() {
          reads++;
          return "unavailable";
        },
        reason: "wire-mismatch",
      }),
    }),
  };
  const { driver, events } = await mk({}, { executor });
  const outcome = await driver.invoke(SRC, IN, opts());
  assert.equal(reads, 1);
  assert.ok(isErr(outcome, "unavailable"));
  assert.equal(events.find((e) => e.kind === "start-failed")?.classification, "wire-mismatch");
});
