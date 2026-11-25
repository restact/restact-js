// The in-process runner and the signal (ADR 0022 section 6, choice 10): it cannot preempt, but it checks the
// signal where it checks the deadline, so an aborted call is `timeout`.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "./contract.ts";
import { bytes, fail, makeRunner, ok, text, verb } from "./invoke-helpers.ts";

type Sig = {
  deadlineMs: number;
  signal?: AbortSignal;
  imports?: Record<string, Record<string, unknown>>;
};
type SigRunner = { invoke(s: string, i: Uint8Array, o: Sig): Promise<Outcome<Uint8Array>> };
const runner = async () => (await makeRunner()) as unknown as SigRunner;

test("runner signal: an aborted signal is timeout and the verb does not run", async () => {
  const r = await runner();
  let ran = false;
  const e = fail(
    await r.invoke(verb("return String(obj.get('k').val)"), bytes(""), {
      deadlineMs: 20_000,
      signal: AbortSignal.abort(),
      imports: {
        object: {
          get: () => {
            ran = true;
            return { tag: "text", val: "x" };
          },
        },
      },
    }),
  );
  assert.equal(e.code, "timeout");
  assert.equal(ran, false);
});

test("runner signal: a signal aborted during an import ends the call timeout when the import returns", async () => {
  const r = await runner();
  const ctl = new AbortController();
  const e = fail(
    await r.invoke(verb("obj.get('k'); return 'after'"), bytes(""), {
      deadlineMs: 20_000,
      signal: ctl.signal,
      imports: {
        object: {
          get: () => {
            ctl.abort();
            return { tag: "text", val: "x" };
          },
        },
      },
    }),
  );
  assert.equal(e.code, "timeout");
});

test("runner signal: a live signal changes nothing", async () => {
  const r = await runner();
  const o = await r.invoke(verb("return 'fine'"), bytes(""), {
    deadlineMs: 20_000,
    signal: new AbortController().signal,
  });
  assert.equal(text(ok(o)), "fine");
});

test("runner signal: a signal that is not an AbortSignal is a host-error", async () => {
  const r = await runner();
  const e = fail(
    await r.invoke(verb("return 1"), bytes(""), {
      deadlineMs: 20_000,
      signal: {} as unknown as AbortSignal,
    }),
  );
  assert.equal(e.code, "host-error");
});
