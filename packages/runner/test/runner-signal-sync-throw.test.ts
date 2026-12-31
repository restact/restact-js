// An in-process import that aborts the call's own signal and then throws ends the call as timeout, like the
// async path (#332): the abort is the cause, not the import's Error or refusal.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "./contract.ts";
import { bytes, fail, makeRunner, ok, text, verb } from "./invoke-helpers.ts";

type Run = {
  invoke(
    s: string,
    i: Uint8Array,
    o: {
      deadlineMs: number;
      signal?: AbortSignal;
      imports?: Record<string, Record<string, unknown>>;
    },
  ): Promise<Outcome<Uint8Array>>;
};
const runner = async () => (await makeRunner()) as unknown as Run;
const refusal = { code: "invalid-input", message: "no" };

test("sync import: aborting the call's signal then throwing an Error is timeout, not host-error", async () => {
  const r = await runner();
  const ctl = new AbortController();
  let hits = 0;
  const e = fail(
    await r.invoke(verb("obj.get('k'); return 'after'"), bytes(""), {
      deadlineMs: 20_000,
      signal: ctl.signal,
      imports: {
        object: {
          get: () => {
            hits++;
            ctl.abort();
            throw new Error("aborted");
          },
        },
      },
    }),
  );
  assert.equal(hits, 1, "the import ran");
  assert.equal(e.code, "timeout");
  assert.equal(e.message, "deadline exceeded");
});

test("sync import: aborting the call's signal then refusing, rethrown by the verb, is timeout", async () => {
  const r = await runner();
  const ctl = new AbortController();
  let hits = 0;
  const e = fail(
    await r.invoke(
      verb("try { obj.set('k', 'v') } catch (e) { throw e } return 'after'"),
      bytes(""),
      {
        deadlineMs: 20_000,
        signal: ctl.signal,
        imports: {
          object: {
            set: () => {
              hits++;
              ctl.abort();
              throw refusal;
            },
          },
        },
      },
    ),
  );
  assert.equal(hits, 1, "the import ran");
  assert.equal(e.code, "timeout");
});

// No import runs after the abort: with the fix the verb's catch never runs; without it enter()'s guard stops the call.
test("sync import: after an aborting refusal the verb's catch reaches no further import", async () => {
  const r = await runner();
  const ctl = new AbortController();
  let later = 0;
  const e = fail(
    await r.invoke(
      verb("try { obj.set('k', 'v') } catch (e) { obj.get('k') } return 'after'"),
      bytes(""),
      {
        deadlineMs: 20_000,
        signal: ctl.signal,
        imports: {
          object: {
            set: () => {
              ctl.abort();
              throw refusal;
            },
            get: () => {
              later++;
              return { tag: "text", val: "x" };
            },
          },
        },
      },
    ),
  );
  assert.equal(e.code, "timeout");
  assert.equal(later, 0, "no import reached the embedder after the abort");
});

test("sync import control: an Error without an abort stays host-error", async () => {
  const r = await runner();
  const e = fail(
    await r.invoke(verb("obj.get('k'); return 'after'"), bytes(""), {
      deadlineMs: 20_000,
      signal: new AbortController().signal,
      imports: {
        object: {
          get: () => {
            throw new Error("boom");
          },
        },
      },
    }),
  );
  assert.equal(e.code, "host-error");
});

test("sync import control: a refusal without an abort stays the refusal's code", async () => {
  const r = await runner();
  const e = fail(
    await r.invoke(verb("obj.get('k'); return 'after'"), bytes(""), {
      deadlineMs: 20_000,
      signal: new AbortController().signal,
      imports: {
        object: {
          get: () => {
            throw refusal;
          },
        },
      },
    }),
  );
  assert.equal(e.code, "invalid-input");
});

test("sync import control: aborting then returning normally is timeout", async () => {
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

test("sync import control: a live signal and a returning import still succeed", async () => {
  const r = await runner();
  const o = await r.invoke(verb("obj.get('k'); return 'fine'"), bytes(""), {
    deadlineMs: 20_000,
    signal: new AbortController().signal,
    imports: { object: { get: () => ({ tag: "text", val: "x" }) } },
  });
  assert.equal(text(ok(o)), "fine");
});
