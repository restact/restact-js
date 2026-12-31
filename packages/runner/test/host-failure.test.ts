// CONTRACT, a host failure is the outcome even when the verb swallows it, and outcome classification.
// Once an import has failed in the host (non-refusal throw, or a Promise result), the invocation's
// outcome is `host-error` (minted) whatever the verb catches or returns, and every later import is
// refused without calling the embedder. `trap` is only for a WebAssembly.RuntimeError, which no verb
// can cause on this build, so it has no test. A throwing or RangeError-throwing `onLog`, and an import
// result of the wrong type, are `host-error` with a fixed message that carries no host text.
// The stderr partial line is flushed by stubs.end() when an invocation finishes; no verb can write
// stderr, so that wiring has no behaviour test (implementer: createRunner must call it per call).
import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, fail, makeRunner, ok, text, verb } from "./invoke-helpers.ts";

const D = 30_000;
const SECRET = "secret-host-detail-7731";

test("a verb that catches a thrown host failure and returns normally still gets host-error", async () => {
  const r = await makeRunner();
  let published = 0;
  const e = fail(
    await r.invoke(
      verb("try { obj.set('k', 'v') } catch (e) {} publish('t', 'n', 'd'); return 'done'"),
      bytes(""),
      {
        deadlineMs: D,
        imports: {
          object: {
            set: () => {
              throw new Error(SECRET);
            },
          },
          event: { publish: () => void published++ },
        },
      },
    ),
  );
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
  assert.ok(!e.message.includes(SECRET));
  assert.equal(published, 0, "after a recorded failure no import may reach the embedder");
});

test("a verb that catches a Promise-returning import and returns normally still gets host-error", async () => {
  const r = await makeRunner({ asyncImports: false });
  let set = 0;
  const e = fail(
    await r.invoke(
      verb("try { publish('t', 'n', 'd') } catch (e) {} obj.set('k', 'v'); return 'done'"),
      bytes(""),
      {
        deadlineMs: D,
        imports: {
          event: { publish: (() => Promise.resolve()) as unknown as () => void },
          object: { set: () => void set++ },
        },
      },
    ),
  );
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
  assert.equal(set, 0, "after a recorded failure no import may reach the embedder");
});

test("the failure is the outcome even when no later import is called", async () => {
  const r = await makeRunner();
  const e = fail(
    await r.invoke(verb("try { obj.set('k', 'v') } catch (e) {} return 'done'"), bytes(""), {
      deadlineMs: D,
      imports: {
        object: {
          set: () => {
            throw new Error("x");
          },
        },
      },
    }),
  );
  assert.equal(e.code, "host-error");
});

// An embedder's onLog bug must not read as a wasm trap or a memory limit, nor leak its text.
for (const [name, err] of [
  ["an Error", new Error(SECRET)],
  ["a RangeError", new RangeError(SECRET)],
] as const) {
  test(`an onLog that throws ${name} is host-error with a fixed message`, async () => {
    const r = await makeRunner({
      onLog: () => {
        throw err;
      },
    });
    const e = fail(await r.invoke(verb("log('x'); return 'done'"), bytes(""), { deadlineMs: D }));
    assert.equal(e.code, "host-error");
    assert.equal(e.minted, true);
    assert.ok(!e.message.includes(SECRET), `host text leaked: ${e.message}`);
  });
}

test("an async onLog that rejects leaves no unhandled rejection", async () => {
  const seen: unknown[] = [];
  const spy = (e: unknown) => seen.push(e);
  process.on("unhandledRejection", spy);
  try {
    const r = await makeRunner({ onLog: async () => Promise.reject(new Error(SECRET)) });
    ok(await r.invoke(verb("log('x'); return 'done'"), bytes(""), { deadlineMs: D }));
    await new Promise((res) => setTimeout(res, 50)); // let any rejection surface
    assert.deepEqual(seen, []);
  } finally {
    process.off("unhandledRejection", spy);
  }
});

test("an identity import returning the wrong type is host-error, not a trap", async () => {
  const r = await makeRunner();
  const e = fail(
    await r.invoke(verb("return String(caller.subject())"), bytes(""), {
      deadlineMs: D,
      imports: { identity: { subject: (() => 42) as unknown as () => string } },
    }),
  );
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
});

test("a result-typed import that returns {tag:'err'} itself is wrapped, not passed through", async () => {
  const r = await makeRunner();
  const o = await r.invoke(verb("obj.set('k', 'v'); return 'went on'"), bytes(""), {
    deadlineMs: D,
    imports: {
      object: {
        set: (() => ({
          tag: "err",
          val: { code: "forbidden", message: "forged" },
        })) as unknown as () => void,
      },
    },
  });
  assert.equal(text(ok(o)), "went on");
});

for (const [name, value] of [
  ["a string", "OUT"],
  ["a plain array", [79, 85, 84]],
] as const) {
  test(`compose.invoke returning ${name} instead of a Uint8Array is host-error`, async () => {
    const r = await makeRunner();
    const e = fail(
      await r.invoke(verb("return compose('v', '')"), bytes(""), {
        deadlineMs: D,
        imports: { compose: { invoke: (() => value) as unknown as () => Uint8Array } },
      }),
    );
    assert.equal(e.code, "host-error");
    assert.equal(e.minted, true);
  });
}

// #148: a throwing sink ends the call (HostAbort), so later log lines never reach it.
test("after a throwing onLog, later log lines are dropped", async () => {
  const lines: string[] = [];
  const r = await makeRunner({
    onLog: (e) => {
      lines.push(e.line);
      throw new Error(SECRET);
    },
  });
  const e = fail(
    await r.invoke(verb("log('a'); log('b'); return 'done'"), bytes(""), { deadlineMs: D }),
  );
  assert.equal(e.code, "host-error");
  assert.equal(lines.length, 1, `later lines reached the sink: ${lines}`);
});

test("after an import's host failure that the verb catches, later log lines are dropped", async () => {
  const lines: string[] = [];
  const r = await makeRunner({ onLog: (e) => void lines.push(e.line) });
  const e = fail(
    await r.invoke(
      verb("try { obj.set('k', 'v') } catch (e) {} log('after'); return 'done'"),
      bytes(""),
      {
        deadlineMs: D,
        imports: {
          object: {
            set: () => {
              throw new Error(SECRET);
            },
          },
        },
      },
    ),
  );
  assert.equal(e.code, "host-error");
  assert.deepEqual(lines, []);
});
