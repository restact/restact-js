// A JavaScript verb's calls in in-process JSPI mode (ADR 0003 and 0013, amendments of 2026-11-29): an import may
// return a promise and the instance suspends at it, racing the call's deadline and signal.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  D,
  dec,
  enc,
  err,
  gate,
  type JImports,
  makeJ,
  okV,
  PENDING,
  settle,
  skipNoJspi,
  until,
  verb,
  within,
} from "./inprocess-jspi-helpers.ts";

type PV = { tag: "text"; val: string };
const text = (val: string): PV => ({ tag: "text", val });
const opts = { asyncImports: true };
const skip = skipNoJspi;

const GET = verb("return String(obj.get('k'))");

test("JSPI mode: compose, identity and object imports that return promises are awaited and the verb sees the values", {
  skip,
}, async () => {
  const r = await makeJ(opts);
  const seen: string[] = [];
  const out = await r.invoke(
    verb(
      "return [compose('child', 'in'), caller.subject(), obj.get('k'), new Date().getTime() > 0].join('|')",
    ),
    enc(""),
    {
      deadlineMs: D,
      imports: {
        compose: {
          invoke: async (v: string) => {
            seen.push(`compose:${v}`);
            return enc("OUT");
          },
        },
        identity: {
          subject: async () => {
            seen.push("subject");
            return "alice";
          },
        },
        object: {
          get: async () => {
            seen.push("get");
            return text("v-k");
          },
        },
      },
    },
  );
  assert.equal(okV(out), "OUT|alice|v-k|true");
  assert.deepEqual(seen, ["compose:child", "subject", "get"], "an import was never reached");
  await r.close();
});

test("JSPI mode: a rejection with a plain {code, message} is a catchable refusal where the function has a result", {
  skip,
}, async () => {
  const r = await makeJ(opts);
  const out = await r.invoke(
    verb("try { obj.set('k', 'v') } catch (e) { return 'caught:' + e.message } return 'ran'"),
    enc(""),
    {
      deadlineMs: D,
      imports: {
        object: {
          set: async () => {
            throw { code: "unsupported-feature", message: "no such store" };
          },
        },
      },
    },
  );
  assert.match(okV(out), /^caught:.*unsupported-feature/);
  await r.close();
});

test("JSPI mode: a rejection with an Error is host-error whose text never reaches the verb, and nothing later runs", {
  skip,
}, async () => {
  const SECRET = "secret-store-detail-9917";
  for (const call of ["obj.set('k', 'v')", "caller.isAnonymous()"]) {
    const r = await makeJ(opts);
    let after = 0;
    const logged: string[] = [];
    const e = err(
      await r.invoke(
        verb(
          `log(caller.subject()); try { ${call} } catch (e) {} publish('t', 'n', 'd'); return 'done'`,
        ),
        enc(""),
        {
          deadlineMs: D,
          onLog: (l) => void logged.push((l as { line: string }).line),
          imports: {
            object: {
              set: async () => {
                throw new Error(SECRET);
              },
            },
            identity: {
              // A resolved promise first, so a runner that cannot await never gets as far as the failing import.
              subject: async () => "alice",
              isAnonymous: async () => {
                throw new Error(SECRET);
              },
            },
            event: { publish: () => void after++ },
          },
        },
      ),
    );
    assert.deepEqual(logged, ['"alice"'], "the first awaited import did not resolve into the verb");
    assert.equal(e.code, "host-error", call);
    assert.equal(e.minted, true);
    assert.ok(!e.message.includes(SECRET), "the store's error text reached the answer");
    assert.equal(after, 0, "an import ran after a recorded failure");
    await r.close();
  }
});

test("JSPI mode: an import that never settles ends the call timeout at its deadline, and its late value changes nothing", {
  skip,
}, async () => {
  const r = await makeJ({ ...opts, maxSuspended: 1 });
  // One completed call first, so the 300 ms deadline does not pay the cold load.
  okV(
    await r.invoke(GET, enc(""), {
      deadlineMs: D,
      imports: { object: { get: async () => text("warm") } },
    }),
  );
  const g = gate<PV>();
  let entered = 0;
  let afterTimeout = 0;
  const t0 = performance.now();
  const e = err(
    await r.invoke(verb("var v = obj.get('k'); obj.set('late', v); return 'done'"), enc(""), {
      deadlineMs: 300,
      imports: {
        object: {
          get: () => {
            entered++;
            return g.wait;
          },
          set: () => void afterTimeout++,
        },
      },
    }),
  );
  const took = performance.now() - t0;
  assert.equal(entered, 1, "the import was never entered, so the timeout proves nothing");
  assert.equal(e.code, "timeout");
  assert.equal(e.minted, true);
  assert.ok(took >= 250 && took < 2_500, `answered after ${took} ms, not at the 300 ms deadline`);
  g.open(text("late")); // the store answers after the call is over
  await settle();
  assert.equal(afterTimeout, 0, "the verb ran on after its deadline");
  // The place under the cap is free: with maxSuspended 1 a later call runs.
  const next = await within(
    r.invoke(GET, enc(""), { deadlineMs: D, imports: { object: { get: async () => text("ok") } } }),
    5_000,
  );
  assert.notEqual(next, PENDING, "a hung store kept its place under the cap past the deadline");
  assert.equal(dec((next as { value: Uint8Array }).value), "ok");
  await r.close();
});

test("JSPI mode: a late rejection after the timeout is dropped, with no unhandled rejection", {
  skip,
}, async () => {
  const stray: unknown[] = [];
  const spy = (e: unknown) => void stray.push(e);
  process.on("unhandledRejection", spy);
  try {
    const r = await makeJ(opts);
    okV(
      await r.invoke(GET, enc(""), {
        deadlineMs: D,
        imports: { object: { get: async () => text("warm") } },
      }),
    );
    const g = gate<PV>();
    let entered = 0;
    const e = err(
      await r.invoke(GET, enc(""), {
        deadlineMs: 200,
        imports: {
          object: {
            get: () => {
              entered++;
              return g.wait;
            },
          },
        },
      }),
    );
    assert.equal(entered, 1);
    assert.equal(e.code, "timeout");
    g.fail(new Error("store went away"));
    await settle(200);
    assert.deepEqual(stray, []);
    await r.close();
  } finally {
    process.off("unhandledRejection", spy);
  }
});

test("JSPI mode: a signal aborted while the call is suspended in an import ends it as an abort answers, and the late value is dropped", {
  skip,
}, async () => {
  const r = await makeJ(opts);
  const g = gate<PV>();
  let entered = 0;
  let after = 0;
  const ac = new AbortController();
  const p = r.invoke(verb("var v = obj.get('k'); obj.set('late', v); return 'done'"), enc(""), {
    deadlineMs: D,
    signal: ac.signal,
    imports: {
      object: {
        get: () => {
          entered++;
          return g.wait;
        },
        set: () => void after++,
      },
    },
  });
  await until(() => entered === 1, "the import to be entered");
  const t0 = performance.now();
  ac.abort();
  const e = err((await within(p, 5_000)) as never);
  assert.ok(performance.now() - t0 < 3_000, "the abort did not end the wait");
  assert.equal(e.code, "timeout");
  assert.equal(e.minted, true);
  g.open(text("late"));
  await settle();
  assert.equal(after, 0, "the verb ran on after the abort");
  await r.close();
});

test("JSPI mode: two calls suspended at once each see only their own imports and get their own output", {
  skip,
}, async () => {
  const r = await makeJ(opts);
  const mk = (who: string) => {
    const g = gate<PV>();
    const seen: string[] = [];
    const imports: JImports = {
      identity: {
        subject: async () => {
          seen.push("subject");
          return who;
        },
      },
      object: {
        get: () => {
          seen.push("get");
          return g.wait;
        },
      },
    };
    return { g, seen, imports };
  };
  const a = mk("alice");
  const b = mk("bob");
  const src = verb("return caller.subject() + ':' + String(obj.get('k'))");
  const pa = r.invoke(src, enc(""), { deadlineMs: D, imports: a.imports });
  const pb = r.invoke(src, enc(""), { deadlineMs: D, imports: b.imports });
  await until(() => a.seen.includes("get") && b.seen.includes("get"), "both calls to suspend");
  // Released in the opposite order, so a crossed slot would show.
  b.g.open(text("kb"));
  assert.equal(okV(await pb), "bob:kb");
  assert.equal(await within(pa, 100), PENDING, "alice's call ended when bob's import returned");
  a.g.open(text("ka"));
  assert.equal(okV(await pa), "alice:ka");
  assert.deepEqual(a.seen, ["subject", "get"]);
  assert.deepEqual(b.seen, ["subject", "get"]);
  await r.close();
});
