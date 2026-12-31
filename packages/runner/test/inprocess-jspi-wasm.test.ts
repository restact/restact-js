// A component's imports in in-process JSPI mode (ADR 0003, amendment of 2026-11-29, Q15-1 option a): they suspend
// through the same path as a script's, under the same cap and the same deadline.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  D,
  enc,
  err,
  gate,
  type JImports,
  type JRunner,
  makeJ,
  okV,
  PENDING,
  settle,
  skipNoJspi,
  until,
  within,
} from "./inprocess-jspi-helpers.ts";
import { fixture } from "./wasm-contract.ts";

type PV = { tag: "text"; val: string };
const skip = skipNoJspi;

async function compiled(r: JRunner, name: string) {
  const c = await r.wasmVerbs.compile(fixture(name), { recompile: false });
  assert.ok(c.ok, JSON.stringify(!c.ok && c.error));
  return c.value;
}
const run = (
  r: JRunner,
  e: { artifact: Uint8Array; artifactSha256: string },
  input: string,
  imports: JImports,
  extra: { deadlineMs?: number; signal?: AbortSignal } = {},
) =>
  r.wasmVerbs.invoke(e.artifact, enc(input), {
    expectedSha256: e.artifactSha256,
    fuel: 100_000_000,
    memoryBytes: 32 * 1024 * 1024,
    deadlineMs: extra.deadlineMs ?? D,
    signal: extra.signal,
    imports,
  });

test("a component's object import that returns a promise gets the resolved value", {
  skip,
}, async () => {
  const r = await makeJ({ asyncImports: true });
  const e = await compiled(r, "objects");
  let asked = "";
  const o = await run(r, e, "k", {
    object: {
      get: async (name: string) => {
        asked = name;
        return { tag: "text", val: "v-k" } satisfies PV;
      },
    },
  });
  assert.equal(asked, "k", "the import was never reached");
  assert.equal(okV(o), "v-k");
  await r.close();
});

test("a component's identity import that returns a promise gets the resolved value", {
  skip,
}, async () => {
  const r = await makeJ({ asyncImports: true });
  const e = await compiled(r, "identity");
  let called = 0;
  const o = await run(r, e, "", {
    identity: {
      subject: async () => {
        called++;
        return "alice";
      },
    },
  });
  assert.equal(called, 1, "the import was never reached");
  assert.equal(okV(o), "alice");
  await r.close();
});

test("a component's rejected import is a refusal, and its error text never reaches the answer", {
  skip,
}, async () => {
  const SECRET = "secret-store-detail-4410";
  const r = await makeJ({ asyncImports: true });
  const e = await compiled(r, "objects");
  let called = 0;
  const o = await run(r, e, "k", {
    object: {
      get: async () => {
        called++;
        throw new Error(SECRET);
      },
    },
  });
  assert.equal(called, 1);
  const f = err(o);
  assert.equal(f.minted, true);
  assert.ok(!f.message.includes(SECRET), "the store's error text reached the answer");
  await r.close();
});

test("a component's import that never settles ends the call timeout at its deadline and frees its place", {
  skip,
}, async () => {
  const r = await makeJ({ asyncImports: true, maxSuspended: 1 });
  const e = await compiled(r, "objects");
  // One completed run first, so the 300 ms deadline does not pay the runner's cold load.
  okV(await run(r, e, "k", { object: { get: async () => ({ tag: "text", val: "warm" }) } }));
  const g = gate<PV>();
  let entered = 0;
  const t0 = performance.now();
  const f = err(
    await run(
      r,
      e,
      "k",
      {
        object: {
          get: () => {
            entered++;
            return g.wait;
          },
        },
      },
      { deadlineMs: 300 },
    ),
  );
  const took = performance.now() - t0;
  assert.equal(entered, 1, "the import was never entered, so the timeout proves nothing");
  assert.equal(f.code, "timeout");
  assert.equal(f.minted, true);
  assert.ok(took >= 250 && took < 2_500, `answered after ${took} ms, not at the 300 ms deadline`);
  g.open({ tag: "text", val: "late" });
  await settle();
  // The place is free again.
  const next = await within(
    run(r, e, "k", { object: { get: async () => ({ tag: "text", val: "ok" }) } }),
    5_000,
  );
  assert.notEqual(next, PENDING, "a hung store kept its place under the cap past the deadline");
  assert.equal(okV(next as never), "ok");
  await r.close();
});

// One cap per runner: a component and a script count against the same maxSuspended.
for (const [holder, waiter] of [
  ["component", "script"],
  ["script", "component"],
] as const) {
  test(`the cap is shared: a held ${holder} call keeps a ${waiter} call from starting`, {
    skip,
  }, async () => {
    const r = await makeJ({ asyncImports: true, maxSuspended: 1 });
    const e = await compiled(r, "objects");
    const entered: string[] = [];
    const mk = (id: string) => {
      const g = gate<PV>();
      const imports: JImports = {
        object: {
          get: () => {
            entered.push(id);
            return g.wait;
          },
        },
      };
      return { g, imports };
    };
    const call = (kind: string, imports: JImports) =>
      kind === "component"
        ? run(r, e, "k", imports)
        : r.invoke("function invoke(i){ return String(obj.get('k')) }", enc(""), {
            deadlineMs: D,
            imports,
          });
    const a = mk("first");
    const b = mk("second");
    const pa = call(holder, a.imports);
    await until(() => entered.length === 1, "the first call to suspend");
    const pb = call(waiter, b.imports);
    await settle(300);
    assert.deepEqual(entered, ["first"], `the ${waiter} call started past the shared cap`);
    a.g.open({ tag: "text", val: "a" });
    assert.equal(okV(await pa), "a");
    await until(() => entered.length === 2, "the queued call to start");
    b.g.open({ tag: "text", val: "b" });
    assert.equal(okV(await pb), "b");
    await r.close();
  });
}
