// In-process JSPI mode (ADR 0003, amendment of 2026-11-29): the edges of the cap, close(), a build that fails or is
// in flight at close(), and a verb that swallows a timed-out import's error.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { jspiRunner } from "../gen/integrity.js";
import { createRunner } from "../src/index.ts";
import { ensureGen } from "./helpers.ts";
import {
  D,
  enc,
  err,
  gate,
  makeJ,
  okV,
  settle,
  skipNoJspi,
  source,
  until,
  verb,
  within,
} from "./inprocess-jspi-helpers.ts";

type PV = { tag: "text"; val: string };
const skip = skipNoJspi;
const GET = verb("return String(obj.get('k'))");
const text = (val: string): PV => ({ tag: "text", val });

// A call whose object.get stays pending until `release`.
function held(r: Awaited<ReturnType<typeof makeJ>>, entered: string[], id: string, deadlineMs = D) {
  const g = gate<PV>();
  const p = r.invoke(GET, enc(""), {
    deadlineMs,
    imports: {
      object: {
        get: () => {
          entered.push(id);
          return g.wait;
        },
      },
    },
  });
  return { p, release: () => g.open(text(id)) };
}

test("maxQueue 0 is accepted, and a call over the cap is unavailable at once", {
  skip,
}, async () => {
  const r = await makeJ({ asyncImports: true, maxSuspended: 1, maxQueue: 0 });
  const entered: string[] = [];
  const first = held(r, entered, "first");
  await until(() => entered.length === 1, "the first call to suspend");
  const t0 = performance.now();
  const e = err(await r.invoke(GET, enc(""), { deadlineMs: D, imports: {} }));
  assert.equal(e.code, "unavailable");
  assert.equal(e.minted, true);
  assert.ok(performance.now() - t0 < 1_000, "the refusal waited");
  first.release();
  assert.equal(okV(await first.p), "first");
  await r.close();
});

for (const opt of ["maxSuspended", "maxQueue"]) {
  test(`${opt}: a bad value throws at construction with asyncImports: false too`, async () => {
    await assert.rejects(() => makeJ({ asyncImports: false, [opt]: -1 }), new RegExp(opt));
    await assert.rejects(() => makeJ({ asyncImports: false, [opt]: 1.5 }), new RegExp(opt));
    const ok = await makeJ({ asyncImports: false, [opt]: 1 });
    assert.equal(ok.asyncImports, false);
    await ok.close();
  });
}

test("close() answers a queued call unavailable, ends a suspended one at its deadline, and refuses later calls", {
  skip,
}, async () => {
  const r = await makeJ({ asyncImports: true, maxSuspended: 1 });
  // One completed call first, so the suspended call's 600 ms deadline does not pay the cold load.
  okV(
    await r.invoke(GET, enc(""), {
      deadlineMs: D,
      imports: { object: { get: async () => text("warm") } },
    }),
  );
  const entered: string[] = [];
  const start = performance.now();
  const running = held(r, entered, "running", 600);
  await until(() => entered.length === 1, "the first call to suspend");
  const queued = held(r, entered, "queued");
  await settle();
  const t0 = performance.now();
  await r.close();
  const q = err((await within(queued.p, 2_000)) as never);
  assert.equal(q.code, "unavailable");
  assert.equal(q.minted, true);
  assert.ok(performance.now() - t0 < 1_500, "the queued call waited past close()");
  const e = err((await within(running.p, 5_000)) as never);
  assert.equal(e.code, "timeout");
  assert.ok(performance.now() - start >= 550, "the suspended call ended before its deadline");
  assert.deepEqual(entered, ["running"], "the queued call started");
  assert.equal(err(await r.invoke(GET, enc(""), { deadlineMs: D })).code, "unavailable");
  await r.close();
});

// The modules of the JSPI build, as a bundler would hand them; `armed` makes the next read throw once.
async function jspiModules() {
  const gen = ensureGen();
  const real = Object.fromEntries(
    await Promise.all(
      Object.keys(jspiRunner).map(async (n) => [
        n,
        await WebAssembly.compile(new Uint8Array(readFileSync(join(gen, n)))),
      ]),
    ),
  ) as Record<string, WebAssembly.Module>;
  const state = { armed: false, thrown: 0, reads: 0 };
  const modules = new Proxy(real, {
    get(t, k) {
      if (typeof k === "string" && k in t) {
        state.reads++;
        if (state.armed) {
          state.armed = false;
          state.thrown++;
          throw new Error("transient instantiate failure");
        }
      }
      return t[k as string];
    },
  });
  return { modules, state };
}

test("a JSPI call whose own build fails answers the load failure and frees its place", {
  skip,
}, async () => {
  const { modules, state } = await jspiModules();
  const r = await makeJ({ asyncImports: true, maxSuspended: 1, wasm: { modules } });
  // Armed before the first call, so that call's own take() hits the failure; the cold runner has no spare yet.
  state.armed = true;
  const first = err(await r.invoke(verb("return 'up'"), enc(""), { deadlineMs: 5_000 }));
  assert.equal(state.thrown, 1, "the injected failure was not hit by the call's own build");
  assert.equal(first.code, "unavailable");
  assert.equal(first.minted, true);
  // With one place, a leaked place would make this call wait out its deadline.
  const t0 = performance.now();
  assert.equal(okV(await r.invoke(verb("return 'up'"), enc(""), { deadlineMs: 5_000 })), "up");
  assert.ok(performance.now() - t0 < 4_000, "the next call waited for a place");
  assert.equal(state.thrown, 1);
  await r.close();
});

test("a JSPI build in flight at close() does not go on to instantiate", { skip }, async () => {
  const control = await jspiModules();
  const warm = await makeJ({ asyncImports: true, wasm: { modules: control.modules } });
  okV(await warm.invoke(verb("return 1"), enc(""), { deadlineMs: D }));
  assert.ok(control.state.reads > 0, "the proxy must observe instantiation");
  await warm.close();

  const shut = await jspiModules();
  const r = await makeJ({ asyncImports: true, wasm: { modules: shut.modules } });
  const pending = r.invoke(verb("return 1"), enc(""), { deadlineMs: D }); // starts the call's build and the spare
  await r.close();
  assert.equal(err(await pending).code, "unavailable");
  await settle(1_000);
  assert.equal(
    shut.state.reads,
    0,
    "neither the call's build nor the spare may instantiate after close",
  );
});

test("a verb that swallows a timed-out import's error runs no more code and still answers timeout", {
  skip,
}, async () => {
  const r = await makeJ({ asyncImports: true });
  const g = gate<PV>();
  let after = 0;
  const logged: string[] = [];
  const e = err(
    await r.invoke(
      verb(
        "try { obj.set('k', 'v') } catch (e) {} try { obj.get('k') } catch (e) {} log('after'); publish('t', 'n', 'd'); return 'done'",
      ),
      enc(""),
      {
        deadlineMs: 300,
        onLog: (l) => void logged.push((l as { line: string }).line),
        imports: {
          object: { set: () => g.wait as never, get: () => void after++ },
          event: { publish: () => void after++ },
        },
      },
    ),
  );
  assert.equal(e.code, "timeout");
  assert.equal(e.minted, true);
  g.open(text("late"));
  await settle();
  assert.equal(after, 0, "an import ran after the call timed out");
  assert.deepEqual(logged, [], "the verb logged after its deadline");
  await r.close();
});

// Only the type is under test: invoke takes imports that return promises without a cast. The synchronous build refuses one.
test("invoke's imports type admits a function that returns a promise", async () => {
  const r = createRunner({ wasm: source().wasm, asyncImports: false });
  const o = await r.invoke(GET, enc(""), {
    deadlineMs: D,
    imports: { object: { get: async () => text("x") } },
  });
  assert.equal(err(o).code, "host-error");
  await r.close();
});
