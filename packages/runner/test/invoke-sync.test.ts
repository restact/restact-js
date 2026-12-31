// CONTRACT (#20, ADR 0003 composition path), `invokeSync` on the in-process driver and `asyncImports`.
//  - `runner.invokeSync(source, input, {deadlineMs, imports?, onLog?})` returns the Outcome synchronously.
//  - It throws RunnerNotReadyError (src/index.ts) before the modules have loaded, instead of returning a
//    promise or an Outcome: a sync caller cannot wait.
//  - It runs nested inside a host import of another invocation (compose.invoke) on the same thread; the
//    outer call took the spare and its replacement is still building, so the instance is made synchronously.
//  - It enforces its own deadline at imports (as invoke does); the composer passes `remainingMs`.
//  - `asyncImports` is false on the in-process runner and true on the pool (the core's capability switch).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome, Runner } from "./contract.ts";
import { bytes, fail, makeRunner, notReadyError, ok, text, verb, warm } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const D = 30_000;
const BURN = "for (var i = 0; i < 3000000; i++) {}";

test("invokeSync before the modules are loaded throws RunnerNotReadyError", async () => {
  const r = await makeRunner({ asyncImports: false });
  const NotReady = await notReadyError();
  assert.throws(() => r.invokeSync(verb("return 'x'"), bytes(""), { deadlineMs: D }), NotReady);
});

test("invokeSync after the runner is warm returns the Outcome synchronously", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  const o = r.invokeSync(verb("return 'sync:' + input"), bytes("hi"), { deadlineMs: D });
  assert.ok(!(o instanceof Promise), "must not be a promise");
  assert.equal(text(ok(o)), "sync:hi");
});

test("invokeSync reports verb failures as structured errors, never throws them", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  const e = fail(r.invokeSync(verb("throw new Error('boom')"), bytes(""), { deadlineMs: D }));
  assert.equal(e.code, "script-error");
});

// The composition path: the outer verb's compose import runs a child with invokeSync on the same thread.
const composer = (r: Runner, child: string, log?: string[]) => ({
  compose: {
    invoke: (_v: string, input: Uint8Array, call: { remainingMs: number }) => {
      const o = r.invokeSync(child, input, {
        deadlineMs: call.remainingMs,
        onLog: (e) => log?.push(e.line),
      });
      if (!o.ok) throw { code: o.error.code, message: o.error.message };
      return o.value;
    },
  },
});

test("invokeSync runs nested inside another invocation's compose import", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  const out = await r.invoke(verb("return 'p(' + compose('c', 'x') + ')'"), bytes(""), {
    deadlineMs: D,
    imports: composer(r, verb("return 'c:' + input")),
  });
  assert.equal(text(ok(out)), "p(c:x)");
});

test("nested invokeSync logs reach the child's sink, the parent's reach the parent's", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  const child: string[] = [];
  const parent: string[] = [];
  ok(
    await r.invoke(verb("log('P1'); compose('c', ''); log('P2'); return 'ok'"), bytes(""), {
      deadlineMs: D,
      imports: composer(r, verb("log('C'); return 'c'"), child),
      onLog: (e) => parent.push(e.line),
    }),
  );
  assert.deepEqual(
    child.map((l) => JSON.parse(l)),
    ["C"],
  );
  assert.deepEqual(
    parent.map((l) => JSON.parse(l)),
    ["P1", "P2"],
  );
});

test("a nested child that outlives the tree's remaining time ends timeout itself", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  // Keep the child's own Outcome: the parent would end timeout from its post-import check whatever the
  // child did, so only the child's Outcome and the import flag show the child enforced its deadline.
  let childOut: Outcome<Uint8Array> | undefined;
  let reached = false;
  // The parent's budget leaves ample time to reach compose. The child would spin past the whole budget, so it
  // ends only at its own deadline, the remaining time compose passes it; with more time it would reach publish.
  const budgetMs = 250;
  const child = verb(
    `var t = Date.now(); while (Date.now() - t < ${budgetMs + 50}) {} publish('t','n','d'); return 'late'`,
  );
  await r.invoke(verb("compose('c', ''); return 'parent'"), bytes(""), {
    deadlineMs: budgetMs,
    imports: {
      compose: {
        invoke: (_v: string, input: Uint8Array, call: { remainingMs: number }) => {
          childOut = r.invokeSync(child, input, {
            deadlineMs: call.remainingMs,
            imports: {
              event: {
                publish: () => {
                  reached = true;
                },
              },
            },
          });
          return new Uint8Array();
        },
      },
    },
  });
  assert.ok(childOut, "the compose import must have run");
  const e = fail(childOut);
  assert.equal(e.code, "timeout");
  assert.equal(e.minted, true);
  assert.equal(reached, false, "the child's import must not run past its deadline");
});

test("invokeSync nests beyond depth 1: four invokeSyncs deep returns n(n(n(leaf)))", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  const imports: Record<string, Record<string, unknown>> = {
    compose: {
      invoke: (_v: string, input: Uint8Array, call: { remainingMs: number }) => {
        const o = r.invokeSync(
          verb("var d = +input; return d >= 4 ? 'leaf' : 'n(' + compose('c', String(d + 1)) + ')'"),
          input,
          { deadlineMs: call.remainingMs, imports },
        );
        if (!o.ok) throw { code: o.error.code, message: o.error.message };
        return o.value;
      },
    },
  };
  const out = await r.invoke(verb("return compose('c', '1')"), bytes(""), {
    deadlineMs: D,
    imports,
  });
  assert.equal(text(ok(out)), "n(n(n(leaf)))");
});

test("a throwing per-call sink in a nested child fails the child closed; the parent's sink is unaffected", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  let childOut: Outcome<Uint8Array> | undefined;
  const parent: string[] = [];
  const out = await r.invoke(
    verb("log('P1'); compose('c', ''); log('P2'); return 'ok'"),
    bytes(""),
    {
      deadlineMs: D,
      onLog: (e) => parent.push(e.line),
      imports: {
        compose: {
          invoke: (_v: string, input: Uint8Array, call: { remainingMs: number }) => {
            childOut = r.invokeSync(verb("log('C'); return 'c'"), input, {
              deadlineMs: call.remainingMs,
              onLog: () => {
                throw new Error("SECRET");
              },
            });
            return new Uint8Array();
          },
        },
      },
    },
  );
  assert.ok(childOut, "the compose import must have run");
  const e = fail(childOut);
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
  assert.ok(!e.message.includes("SECRET"));
  ok(out);
  assert.deepEqual(
    parent.map((l) => JSON.parse(l)),
    ["P1", "P2"],
  );
});

test("invokeSync checks its deadline at imports", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  let reached = false;
  const o = r.invokeSync(
    verb(`${BURN} ${BURN} ${BURN} publish('t','n','d'); return 'x'`),
    bytes(""),
    {
      deadlineMs: 5,
      imports: {
        event: {
          publish: () => {
            reached = true;
          },
        },
      },
    },
  );
  const e = fail(o);
  assert.equal(e.code, "timeout");
  assert.equal(e.minted, true);
  assert.equal(reached, false, "the import must not run past the deadline");
});

test("invokeSync with a bad deadline is host-error (minted), not a throw", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  const e = fail(r.invokeSync(verb("return 1"), bytes(""), { deadlineMs: Number.NaN }));
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
});

test("invokeSync after close is unavailable", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  await r.close();
  assert.equal(
    fail(r.invokeSync(verb("return 1"), bytes(""), { deadlineMs: D })).code,
    "unavailable",
  );
});

test("asyncImports is false in process and true on the pool; the pool has no invokeSync", async () => {
  const r = await makeRunner({ asyncImports: false });
  assert.equal(r.asyncImports, false);
  const p = await makePool();
  try {
    assert.equal(p.asyncImports, true);
    assert.equal((p as unknown as { invokeSync?: unknown }).invokeSync, undefined);
  } finally {
    await p.close();
  }
});

// Bounded poll: there is deliberately no public ready(); a sync caller retries until the load lands.
const syncWhenReady = async (r: Runner, src: string): Promise<Outcome<Uint8Array>> => {
  const NotReady = await notReadyError();
  for (const end = performance.now() + 5000; performance.now() < end; ) {
    try {
      return r.invokeSync(src, bytes(""), { deadlineMs: D });
    } catch (e) {
      if (!(e instanceof NotReady)) throw e;
      await new Promise((res) => setTimeout(res, 20));
    }
  }
  throw new Error("invokeSync was still not ready after 5s: it never started the load");
};

test("invokeSync before any load starts the load itself, so a later invokeSync succeeds", async () => {
  const r = await makeRunner({ asyncImports: false });
  const o = await syncWhenReady(r, verb("return 'lazy'"));
  assert.equal(text(ok(o)), "lazy");
});

test("invokeSync after a permanent integrity failure returns host-error like invoke, not NotReady", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { ensureGen } = await import("./helpers.ts");
  const { createRunner } = (await import("../src/index.ts")) as unknown as {
    createRunner: import("./contract.ts").CreateRunner;
  };
  let served = 0;
  const r = createRunner({
    wasm: {
      bytes: async (n) => {
        served++;
        const b = new Uint8Array(readFileSync(join(ensureGen(), n)));
        b[b.length - 1] = (b[b.length - 1] ?? 0) ^ 0xff;
        return b;
      },
    },
    asyncImports: false,
  });
  const viaInvoke = fail(await r.invoke(verb("return 1"), bytes(""), { deadlineMs: D }));
  assert.ok(served > 0, "the tampering source must have been used");
  assert.equal(viaInvoke.code, "host-error");
  const e = fail(r.invokeSync(verb("return 1"), bytes(""), { deadlineMs: D }));
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
  assert.match(e.message, /RunnerIntegrityError/);
});

test("unbounded self-composition through invokeSync ends memory-limit, never unavailable", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  const self = verb("return compose('self', input)");
  const codes: string[] = [];
  const imports = {
    compose: {
      invoke: (_v: string, input: Uint8Array) => {
        const o = r.invokeSync(self, input, { deadlineMs: D, imports });
        if (!o.ok) {
          codes.push(o.error.code);
          throw { code: o.error.code, message: o.error.message };
        }
        return o.value;
      },
    },
  };
  const o = await r.invoke(self, bytes(""), { deadlineMs: D, imports });
  assert.ok(codes.length > 0, "the recursion must have run");
  assert.ok(!codes.includes("unavailable"), `a child reported unavailable: ${codes.join(",")}`);
  assert.equal(fail(o).code, "memory-limit");
});
