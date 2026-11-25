// An abort that lands while the in-process runner is still loading its first instance stops the call before the guest
// runs (#240). The entry check has passed by then, and the guest's own checks make the outcome `timeout` either way,
// so the cell watches where the signal is read: a read from inside a wasm frame is the guest calling back into the
// host, which only a guest that was started can do.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "./contract.ts";

type Fresh = {
  invoke(
    s: string,
    i: Uint8Array,
    o: { deadlineMs: number; signal: AbortSignal; imports?: Record<string, unknown> },
  ): Promise<Outcome<Uint8Array>>;
  validate(s: string, o: { signal: AbortSignal }): Promise<Outcome<void>>;
};
const desc = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted");
const nativeAborted = desc?.get;
// The runner reads `aborted` through the prototype's getter taken at its load, so the recorder replaces that getter
// before the runner is imported; a hook on the signal's own property would never be called.
const recorders = new WeakMap<object, boolean[]>();
Object.defineProperty(AbortSignal.prototype, "aborted", {
  ...desc,
  get(this: AbortSignal) {
    const v = nativeAborted?.call(this) as boolean;
    const reads = recorders.get(this);
    if (v && reads) {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 200;
      reads.push(/wasm:\/\//.test(new Error().stack ?? ""));
      Error.stackTraceLimit = limit;
    }
    return v;
  },
});
const { bytes, fail, makeRunner, verb } = await import("./invoke-helpers.ts");

// A signal that records, for each read after the abort, whether a wasm frame is on the stack.
function watched() {
  const ctl = new AbortController();
  const reads: boolean[] = [];
  recorders.set(ctl.signal, reads);
  return { ctl, guestRead: () => reads.some(Boolean) };
}

test("runner signal: an abort during the cold load ends invoke as timeout before the guest runs", async () => {
  const r = (await makeRunner()) as unknown as Fresh; // no module is loaded yet
  const { ctl, guestRead } = watched();
  let imported = 0;
  const call = r.invoke(verb("obj.get('k'); return 'after'"), bytes(""), {
    deadlineMs: 20_000,
    signal: ctl.signal,
    imports: {
      object: {
        get: () => {
          imported++;
          return { tag: "text", val: "x" };
        },
      },
    },
  });
  ctl.abort(); // the entry check has passed; the load is still running
  assert.equal(fail(await call).code, "timeout");
  assert.equal(imported, 0, "no import ran");
  assert.equal(guestRead(), false, "the guest started and called back into the host");
});

test("runner signal: an abort during the cold load ends validate as timeout before the guest runs", async () => {
  const r = (await makeRunner()) as unknown as Fresh;
  const { ctl, guestRead } = watched();
  const call = r.validate("function invoke(i) { return i }", { signal: ctl.signal });
  ctl.abort();
  assert.equal(fail(await call).code, "timeout");
  assert.equal(guestRead(), false, "the guest started and called back into the host");
});
