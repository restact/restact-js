// An async verb with imports that return real promises, on the in-process JSPI build: promise jobs run inside the
// call, so an import reached after an await, in a then() or in a microtask still suspends and answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { D, enc, err, makeJ, okV, skipNoJspi } from "./inprocess-jspi-helpers.ts";

const skip = skipNoJspi;
const opts = { asyncImports: true };
const tick = () => new Promise((r) => setTimeout(r, 20));

// Every import resolves after a real timer, so the instance must suspend and resume each time.
function imports(seen: string[]) {
  return {
    object: {
      get: async (k: string) => {
        seen.push(`get:${k}`);
        await tick();
        return { tag: "text", val: `V-${k}` };
      },
      set: async (k: string) => {
        seen.push(`set:${k}`);
        await tick();
      },
    },
    compose: {
      invoke: async (v: string) => {
        seen.push(`compose:${v}`);
        await tick();
        return enc(`C-${v}`);
      },
    },
    identity: {
      subject: async () => {
        seen.push("subject");
        return "alice";
      },
    },
  };
}

async function run(src: string) {
  const r = await makeJ(opts);
  const seen: string[] = [];
  try {
    const out = await r.invoke(src, enc("in"), { deadlineMs: D, imports: imports(seen) });
    return { value: okV(out), seen };
  } finally {
    await r.close();
  }
}

test("async verb: an import before an await and one after it answer in order", {
  skip,
}, async () => {
  const { value, seen } = await run(
    "async function invoke(i) { const a = obj.get('x'); await null; return a + '|' + caller.subject(); }",
  );
  assert.equal(value, "V-x|alice");
  assert.deepEqual(seen, ["get:x", "subject"]);
});

test("async verb: imports reached after an await answer in order", { skip }, async () => {
  const { value, seen } = await run(
    "async function invoke(i) { await null; obj.set('y','z'); return obj.get('k') + '|' + compose('child','in'); }",
  );
  assert.equal(value, "V-k|C-child");
  assert.deepEqual(seen, ["set:y", "get:k", "compose:child"]);
});

test("async verb: imports inside a then() callback answer", { skip }, async () => {
  const { value, seen } = await run(
    "function invoke(i) { return Promise.resolve().then(() => obj.get('t') + '|' + compose('c2','in')); }",
  );
  assert.equal(value, "V-t|C-c2");
  assert.deepEqual(seen, ["get:t", "compose:c2"]);
});

test("async verb: an import inside queueMicrotask runs before the call returns", {
  skip,
}, async () => {
  const { value, seen } = await run(
    "function invoke(i) { queueMicrotask(() => obj.set('m','1')); return 'sync'; }",
  );
  assert.equal(value, "sync");
  assert.deepEqual(seen, ["set:m"]);
});

test("async verb: five await+import cycles answer in order", { skip }, async () => {
  const { value, seen } = await run(
    "async function invoke(i) { let s=''; for (let n=0;n<5;n++){ await null; s += obj.get('k'+n); } return s; }",
  );
  assert.equal(value, "V-k0V-k1V-k2V-k3V-k4");
  assert.deepEqual(seen, ["get:k0", "get:k1", "get:k2", "get:k3", "get:k4"]);
});

test("async verb: a hanging import reached after an await ends timeout at the deadline and the runner serves the next call", {
  skip,
}, async () => {
  const r = await makeJ(opts);
  try {
    const t0 = Date.now();
    const out = await r.invoke(
      "async function invoke(i) { await null; return obj.get('hang'); }",
      enc("in"),
      { deadlineMs: 300, imports: { object: { get: () => new Promise(() => {}) } } },
    );
    const took = Date.now() - t0;
    assert.equal(err(out).code, "timeout");
    assert.ok(took >= 250 && took < 2_500, `ended after ${took} ms, deadline was 300`);
    const seen: string[] = [];
    const next = await r.invoke(
      "async function invoke(i) { await null; return obj.get('z'); }",
      enc("in"),
      { deadlineMs: D, imports: imports(seen) },
    );
    assert.equal(okV(next), "V-z");
  } finally {
    await r.close();
  }
});
