// The in-process Call.log must tolerate what workerd's fwd.log returns: an RPC promise whose then() throws unless both
// arguments are functions. This pins Call itself, apart from the child's own sink (workerd-child-guards.test.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogEntry } from "./contract.ts";
import { bytes, makeRunner, ok, verb } from "./invoke-helpers.ts";

const D = 30_000;

function strictThenable(seen: { thenCalls: number; handled: number }) {
  return {
    // biome-ignore lint/suspicious/noThenProperty: a thenable that checks its arguments is the thing under test
    then(onFulfilled: unknown, onRejected: unknown) {
      seen.thenCalls++;
      if (typeof onFulfilled !== "function" || typeof onRejected !== "function")
        throw new TypeError(
          "Failed to execute 'then' on 'JsRpcPromise': parameter 1 is not of type 'Function'.",
        );
      seen.handled++;
    },
  };
}

test("in process: a sink returning a thenable that rejects non-function arguments does not fail the call", async () => {
  const r = await makeRunner();
  const seen = { thenCalls: 0, handled: 0 };
  const got: LogEntry[] = [];
  const out = await r.invoke(verb("log('x'); return 'done'"), bytes(""), {
    deadlineMs: D,
    onLog: (e) => {
      got.push(e);
      return strictThenable(seen) as never;
    },
  });
  // The intercept fired: the sink ran and its thenable was consumed, so ok below is about how its return is handled.
  assert.ok(got.length >= 1, "the sink never ran");
  assert.ok(seen.thenCalls >= 1, "Call.log never called then() on the sink's return");
  ok(out);
  assert.equal(seen.handled, seen.thenCalls, "then() was called without two functions");
});

test("in process: a sink whose promise rejects does not fail the call", async () => {
  const r = await makeRunner();
  let sunk = 0;
  const out = await r.invoke(verb("log('x'); return 'done'"), bytes(""), {
    deadlineMs: D,
    onLog: () => {
      sunk++;
      return Promise.reject(new Error("late sink failure")) as never;
    },
  });
  assert.ok(sunk >= 1, "the sink never ran");
  ok(out);
});
