// ADR 0023 amendment 2026-12-13 (ruling 34), cases 23 to 25, on the real pool: each call's compose import calls the same
// pool's invoke for a nested child, as the core does. A deadline of 20 s and every assertion made by 10 s, so a loaded
// machine does not fail them. Without the refusal the trees wait for their deadlines, so these fail at 10 s.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createPool } from "../src/node/index.ts";
import type { Outcome } from "./contract.ts";
import { ensureGen } from "./helpers.ts";
import { bytes, text, verb } from "./invoke-helpers.ts";
import { makePool, type Pool, type PoolImports } from "./pool-helpers.ts";

const MESSAGE = "the pool is at capacity: every executor waits on a composed call";
const DEADLINE_MS = 20_000;
const ASSERT_BY_MS = 10_000;
const hex = (n: number) => n.toString(16).padStart(16, "0");

type Call = Parameters<Pool["invoke"]>[2];
const withTree = (o: object) => o as Call;

// Settles within ms, or fails the test: a stall that nothing refuses ends only at the 20 s deadline.
async function within<T>(ms: number, p: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(what + ": not settled within " + ms + " ms")), ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

const failure = (o: Outcome<Uint8Array>) => {
  assert.equal(o.ok, false, "expected a failure");
  return (o as { error: { code: string; message: string; minted?: boolean } }).error;
};
const isStallRefusal = (o: Outcome<Uint8Array>) => {
  if (o.ok) return false;
  const e = o.error as { code: string; message: string; minted?: boolean };
  return e.code === "unavailable" && e.message === MESSAGE && e.minted === true;
};

// A compose import that runs the child on the same pool, in the parent's tree, and raises a refusal as a core would.
function composeInto(
  p: Pool,
  tree: { token: string; tenant: string },
  seen: Outcome<Uint8Array>[],
) {
  return {
    compose: {
      invoke: async (_v: string, _i: Uint8Array, call: { remainingMs: number }) => {
        const o = await p.invoke(
          verb("return 'leaf'"),
          bytes(""),
          withTree({ deadlineMs: call.remainingMs, tree: { ...tree, nested: true } }),
        );
        seen.push(o);
        if (!o.ok) throw o.error; // a plain {code, message} is a refusal, not a host-error
        return o.value;
      },
    },
  } as PoolImports;
}

// Case 23: four trees of four callers, each composing once, on four executors.
async function fourTrees(p: Pool, catches: boolean) {
  const src = catches
    ? verb("try { return compose('v', '') } catch (e) { return 'caught' }")
    : verb("return compose('v', '')");
  const seen: Outcome<Uint8Array>[] = [];
  const outs = await within(
    ASSERT_BY_MS,
    Promise.all(
      [1, 2, 3, 4].map((i) =>
        p.invoke(
          src,
          bytes(""),
          withTree({
            deadlineMs: DEADLINE_MS,
            tree: { token: "tok" + i, tenant: hex(i) },
            imports: composeInto(p, { token: "tok" + i, tenant: hex(i) }, seen),
          }),
        ),
      ),
    ),
    "four trees that each compose once on four executors",
  );
  // The refusal reached exactly one parent's compose import, and the child it names never ran.
  const refusals = seen.filter(isStallRefusal);
  assert.equal(refusals.length, 1, "refusals seen by the compose imports: " + JSON.stringify(seen));
  assert.equal(seen.length, 4, "every parent composed once");
  if (catches) {
    for (const o of outs) assert.ok(o.ok, JSON.stringify(o));
    assert.equal(
      outs.map((o) => (o.ok ? text(o.value) : "")).filter((t) => t === "caught").length,
      1,
    );
  } else {
    assert.equal(outs.filter((o) => o.ok).length, 3, JSON.stringify(outs));
    const bad = outs.filter((o) => !o.ok);
    assert.equal(bad.length, 1);
    assert.ok(
      isStallRefusal(bad[0] as Outcome<Uint8Array>),
      "the parent that passed it up: " + JSON.stringify(bad[0]),
    );
  }
}

const THREADS = { size: 4, maxWorkers: 4 };
test("pool stall 23: four trees that each compose once on four executors settle by 10 s, one compose import is refused", {
  timeout: 60_000,
}, async () => {
  const p = await makePool(THREADS);
  try {
    await fourTrees(p, false);
  } finally {
    await p.close();
  }
});
test("pool stall 23: a parent that catches the refusal ends ok, so all four do", {
  timeout: 60_000,
}, async () => {
  const p = await makePool(THREADS);
  try {
    await fourTrees(p, true);
  } finally {
    await p.close();
  }
});

// The control for 9a.11: createPool's option is maxWorkers, so its fix keeps that name.
test("9a.11 createPool's compose-stalled event keeps the fix that names maxWorkers", {
  timeout: 60_000,
}, async () => {
  const events: { kind: string; fix?: string }[] = [];
  const p = await makePool({
    ...THREADS,
    onEvent: (e: { kind: string; fix?: string }) => void events.push(e),
  });
  try {
    await fourTrees(p, true);
  } finally {
    await p.close();
  }
  const stalls = events.filter((e) => e.kind === "compose-stalled");
  assert.equal(stalls.length, 1, JSON.stringify(events));
  assert.equal(stalls[0]?.fix, "raise maxWorkers: every executor waits on a composed call");
});

// Case 24: the same on child-process slots, skipped where child-pool.test.ts skips (no JSPI, or not Linux). The Deno and
// Bun smokes (test/smoke/pool.ts) run it on their own runtimes.
const linux = existsSync("/proc/self/task");
const jspi = typeof (WebAssembly as { Suspending?: unknown }).Suspending === "function";
test("pool stall 24: four trees that each compose once on four child-process slots settle by 10 s, one is refused", {
  skip: !linux || !jspi,
  timeout: 60_000,
}, async () => {
  const gen = ensureGen();
  const p = createPool({
    ...THREADS,
    wasm: { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) },
    __childSlots: true,
  } as never) as unknown as Pool;
  try {
    await fourTrees(p, false);
  } finally {
    await p.close();
  }
});

// Case 25: depth. At maxWorkers 3 a chain of four frames needs a fourth executor that no frame will free.
test("pool stall 25: at maxWorkers 3 the fourth frame of a chain is refused by 10 s and the refusal is passed up", {
  timeout: 60_000,
}, async () => {
  const p = await makePool({ size: 3, maxWorkers: 3 });
  try {
    const seen: { frame: number; o: Outcome<Uint8Array> }[] = [];
    const level = (n: number): PoolImports => ({
      compose: {
        invoke: async (_v: string, _i: Uint8Array, call: { remainingMs: number }) => {
          const o = await p.invoke(
            verb(n < 3 ? "return compose('v', '')" : "return 'leaf'"),
            bytes(""),
            withTree({
              deadlineMs: call.remainingMs,
              tree: { token: "chain", tenant: hex(9), nested: true },
              ...(n < 3 ? { imports: level(n + 1) } : {}),
            }),
          );
          seen.push({ frame: n, o });
          if (!o.ok) throw o.error;
          return o.value;
        },
      },
    });
    const root = await within(
      ASSERT_BY_MS,
      p.invoke(
        verb("return compose('v', '')"),
        bytes(""),
        withTree({
          deadlineMs: DEADLINE_MS,
          tree: { token: "chain", tenant: hex(9) },
          imports: level(1),
        }),
      ),
      "a chain of four frames on three executors",
    );
    const fourth = seen.find((s) => s.frame === 3);
    assert.ok(fourth, "frame 3 was never submitted: " + JSON.stringify(seen));
    assert.ok(isStallRefusal(fourth.o), "frame 3: " + JSON.stringify(fourth.o));
    assert.equal(failure(root).code, "unavailable", "the refusal passed up to the root");
    assert.equal(failure(root).message, MESSAGE);
  } finally {
    await p.close();
  }
});
