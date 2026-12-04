// In-process JSPI selection and options (ADR 0003, amendment of 2026-11-29): which build createRunner loads, what an
// invalid option does at construction, and what invokeSync and validate do in each mode.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  D,
  err,
  hasJspi,
  type JRunner,
  makeJ,
  okV,
  skipNoJspi,
  source,
} from "./inprocess-jspi-helpers.ts";
import { bytes, makeRunner, ok, text, verb, warm } from "./invoke-helpers.ts";

const here = dirname(fileURLToPath(import.meta.url));

test("createRunner reports asyncImports true where the engine has JSPI, and preempts false", async () => {
  const r = await makeJ();
  assert.equal(r.asyncImports, hasJspi);
  assert.equal(r.preempts, false);
  await r.close();
});

test("asyncImports: false forces the synchronous build, so an import that returns a promise is host-error", async () => {
  const r = await makeJ({ asyncImports: false });
  assert.equal(r.asyncImports, false);
  assert.equal(r.preempts, false);
  const e = err(
    await r.invoke(verb("publish('t', 'n', 'd')"), bytes(""), {
      deadlineMs: D,
      imports: { event: { publish: () => Promise.resolve() } },
    }),
  );
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
  await r.close();
});

// Removing the constructors in a child lets the absent-JSPI rows run on Node 24 as well as on Node 22.
for (const removed of ["suspending", "promising", "both"]) {
  test(`without WebAssembly.${removed === "both" ? "Suspending and promising" : removed}: the check picks the synchronous build and asyncImports: true throws`, () => {
    const run = spawnSync(
      process.execPath,
      [join(here, "inprocess-jspi-nojspi-child.ts"), removed],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout.trim().split("\n").pop() ?? "{}");
    // The removal took effect, or the rows below prove nothing.
    assert.ok(
      out.removed.suspending !== "function" || removed === "promising",
      "Suspending was not removed",
    );
    assert.ok(
      out.removed.promising !== "function" || removed === "suspending",
      "promising was not removed",
    );
    assert.deepEqual(out.omitted, { threw: false, asyncImports: false, preempts: false });
    assert.deepEqual(out.forcedFalse, { threw: false, asyncImports: false, preempts: false });
    assert.equal(out.forcedTrue.threw, true, "asyncImports: true must throw where JSPI is absent");
    assert.match(out.forcedTrue.message, /asyncImports/);
  });
}

for (const bad of ["true", "false", 1, 0, null, {}, []]) {
  test(`asyncImports: ${JSON.stringify(bad)} throws at construction`, async () => {
    await assert.rejects(() => makeJ({ asyncImports: bad }), /asyncImports/);
  });
}

test("asyncImports undefined is the same as omitted", async () => {
  const r = await makeJ({ asyncImports: undefined });
  assert.equal(r.asyncImports, hasJspi);
  await r.close();
});

for (const opt of ["maxSuspended", "maxQueue"]) {
  for (const bad of [0, -1, 1.5, Number.NaN, "2", Number.POSITIVE_INFINITY]) {
    // maxQueue 0 is the pool's own valid value, and the ADR does not say whether the runner takes it, so it is not tested.
    if (opt === "maxQueue" && bad === 0) continue;
    test(`${opt}: ${String(bad)} throws at construction in JSPI mode`, {
      skip: skipNoJspi,
    }, async () => {
      await assert.rejects(() => makeJ({ asyncImports: true, [opt]: bad }), new RegExp(opt));
    });
  }
  test(`${opt}: 1 is accepted`, { skip: skipNoJspi }, async () => {
    const r = await makeJ({ asyncImports: true, [opt]: 1 });
    assert.equal(r.asyncImports, true);
    await r.close();
  });
}

test("JSPI mode: invokeSync is host-error with a fixed message naming asyncImports: false, and instantiates nothing", {
  skip: skipNoJspi,
}, async () => {
  // Cold: nothing loads either, so the call is not RunnerNotReadyError and fetches no module.
  const src = source();
  const cold = await makeJ({ asyncImports: true, wasm: src.wasm });
  const secret = "MARKER-7731";
  const first = err(cold.invokeSync(verb(`return '${secret}'`), bytes(secret), { deadlineMs: D }));
  assert.equal(first.code, "host-error");
  assert.equal(first.minted, true);
  assert.match(first.message, /asyncImports: false/);
  assert.ok(!first.message.includes(secret), "the message is fixed, not built from the call");
  assert.deepEqual(src.fetched, [], "invokeSync loaded modules");
  await cold.close();

  // Warm: count instance constructions across the call. The control below shows the counter sees the sync build's.
  const warmed = await makeJ({ asyncImports: true });
  await warm(warmed as never);
  const built = countInstances(() => {
    const o = err(warmed.invokeSync(verb("return 1"), bytes(""), { deadlineMs: D }));
    assert.equal(o.message, first.message);
    assert.equal(o.code, "host-error");
  });
  assert.equal(built, 0, "invokeSync made an instance");
  await warmed.close();

  const sync = await makeJ({ asyncImports: false });
  await warm(sync as never);
  const control = countInstances(() => {
    okV(sync.invokeSync(verb("return 1"), bytes(""), { deadlineMs: D }));
  });
  assert.ok(control >= 1, "the instance counter never fired on the synchronous build");
  await sync.close();
});

function countInstances(body: () => void): number {
  const W = WebAssembly as unknown as { Instance: unknown };
  const orig = W.Instance as new (...a: never[]) => unknown;
  let n = 0;
  W.Instance = new Proxy(orig, {
    construct(t, a, nt) {
      n++;
      return Reflect.construct(t, a, nt);
    },
  });
  try {
    body();
  } finally {
    W.Instance = orig;
  }
  return n;
}

test("the synchronous build keeps invokeSync", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  assert.equal(
    text(ok(r.invokeSync(verb("return 'sync:' + input"), bytes("x"), { deadlineMs: D }))),
    "sync:x",
  );
});

test("JSPI mode: validate accepts good source and reports a syntax error as syntax-error", {
  skip: skipNoJspi,
}, async () => {
  const r = await makeJ({ asyncImports: true });
  const good = await r.validate(verb("return input"));
  assert.ok(good.ok, JSON.stringify(!good.ok && good.error));
  assert.equal(err(await r.validate("function invoke(i){\n  return +;\n}")).code, "syntax-error");
  // validate makes no import call, so it needs none: a run after it still works.
  assert.equal(okV(await r.invoke(verb("return 'after'"), bytes(""), { deadlineMs: D })), "after");
  await r.close();
});
