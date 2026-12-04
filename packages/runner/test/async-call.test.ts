// Call behind an import adapter under which an import may suspend (ADR 0026 section 2 step 5). The JSPI glue
// does not exist yet, so runOnAsync is driven with a fake instance whose invoke is the guest. The accessors below
// are the only coupling to the seam: runOnAsync (the async twin of the in-process runOn), call.dispatchAsync
// (what an async import stub awaits) and call.log (one line to the call's sink, refused once the call has failed).
// Scenarios that have a real-runner twin are pinned against the in-process wasm runner with the same table.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AsyncImports } from "../src/runner.ts";
import type { Imports, Outcome, RunnerError } from "./contract.ts";
import { bytes, fail, forge, makeRunner, ok, refuse, verb, warm } from "./invoke-helpers.ts";

type Slot = { call?: AsyncCall };
type AsyncCall = {
  dispatchAsync(iface: string, fn: string, args: unknown[]): Promise<unknown>;
  dispatch(iface: string, fn: string, args: unknown[]): unknown;
  fail(code: string, message: string): never;
  log(entry: unknown): void;
  failure?: { code: string; message: string };
};
type FakeInst = { invoke(b: Uint8Array): Uint8Array | Promise<Uint8Array>; end(): void };
type RunOnAsync = (
  spare: { inst: FakeInst; slot: Slot },
  bytes: Uint8Array,
  imports: AsyncImports | undefined,
  deadlineAt: number,
  sink: ((e: unknown) => void) | undefined,
  attested?: ReadonlySet<string>,
  signal?: AbortSignal,
) => Promise<Outcome<Uint8Array>>;

const loadSeam = async () => {
  const ns = (await import("../src/runner.ts")) as unknown as { runOnAsync?: RunOnAsync };
  assert.equal(typeof ns.runOnAsync, "function", "src/runner.ts must export runOnAsync");
  return ns.runOnAsync as RunOnAsync;
};

const D = 30_000;
const tick = () => new Promise((res) => setTimeout(res, 5));

// What a guest sees when its pending import is cut off by a host failure: an abort, not a catchable refusal.
const assertAbort = (e: unknown) => {
  assert.ok(e instanceof Error, `expected an abort, got ${JSON.stringify(e)}`);
  assert.equal(
    (e as { payload?: unknown }).payload,
    undefined,
    "no payload: jco cannot lower it to err",
  );
};

// Runs `body` as the guest: it gets the attached call, as the async import stubs do through the slot.
async function drive(
  body: (call: AsyncCall) => Promise<Uint8Array> | Uint8Array,
  imports: AsyncImports,
  o: { ms?: number; sink?: (e: unknown) => void; signal?: AbortSignal } = {},
) {
  const runOnAsync = await loadSeam();
  const slot: Slot = {};
  let ended = 0;
  const inst: FakeInst = {
    invoke: () => {
      assert.ok(slot.call, "runOnAsync must attach the call before invoke");
      return body(slot.call);
    },
    end: () => void ended++,
  };
  const out = await runOnAsync(
    { inst, slot },
    bytes(""),
    imports,
    performance.now() + (o.ms ?? D),
    o.sink,
    undefined,
    o.signal,
  );
  assert.equal(slot.call, undefined, "the call is detached when the run ends");
  assert.equal(ended, 1, "end() runs once, to flush the trailing line");
  return out;
}

const OK = new Uint8Array([1, 2, 3]);
const publish = (c: AsyncCall) => c.dispatchAsync("event", "publish", ["t", "n", "d"]);

// Each scenario: the async fake and the real verb on the sync path must give this outcome.
type Row = {
  name: string;
  imports: () => Imports;
  asyncImports: () => AsyncImports;
  guest: (c: AsyncCall) => Promise<Uint8Array>;
  source: string;
  want: (o: Outcome<Uint8Array>) => void;
};
const rows: Row[] = [
  {
    name: "ok",
    imports: () => ({ event: { publish: () => undefined } }),
    asyncImports: () => ({ event: { publish: async () => undefined } }),
    guest: async (c) => {
      await publish(c);
      return OK;
    },
    source: verb("publish('t', 'n', 'd'); return 'fine'"),
    want: (o) => assert.ok(o.ok),
  },
  {
    name: "a verb error that is its own, not minted",
    imports: () => ({}),
    asyncImports: () => ({}),
    guest: async () => {
      throw Object.assign(new Error("m"), { payload: { code: "my-error", message: "m" } });
    },
    source: verb(forge("my-error", "m")),
    want: (o) => assert.deepEqual(fail(o), { code: "my-error", message: "m", minted: false }),
  },
  {
    name: "a refusal the verb rethrows, minted",
    imports: () => ({ event: { publish: () => refuse("quota", "over") } }),
    asyncImports: () => ({
      event: {
        publish: async () => {
          throw { code: "quota", message: "over" };
        },
      },
    }),
    guest: async (c) => {
      try {
        await publish(c);
      } catch (e) {
        throw Object.assign(new Error("over"), { payload: (e as { payload: object }).payload });
      }
      return OK;
    },
    source: verb("try { publish('t', 'n', 'd') } catch (e) { throw e } return 'unreachable'"),
    want: (o) => assert.deepEqual(fail(o), { code: "quota", message: "over", minted: true }),
  },
  {
    name: "a host error",
    imports: () => ({
      event: {
        publish: () => {
          throw new Error("boom");
        },
      },
    }),
    asyncImports: () => ({
      event: {
        publish: async () => {
          throw new Error("boom");
        },
      },
    }),
    guest: async (c) => {
      await publish(c);
      return OK;
    },
    source: verb("publish('t', 'n', 'd'); return 'x'"),
    want: (o) =>
      assert.deepEqual(fail(o), {
        code: "host-error",
        message: "event.publish failed in the host",
        minted: true,
      }),
  },
  {
    name: "a timeout from an import that outlasts the deadline",
    imports: () => ({
      event: {
        publish: () => {
          const end = performance.now() + 120;
          while (performance.now() < end);
        },
      },
    }),
    asyncImports: () => ({
      event: { publish: () => new Promise<void>((r) => setTimeout(r, 120)) },
    }),
    guest: async (c) => {
      await publish(c);
      return OK;
    },
    source: verb("publish('t', 'n', 'd'); return 'x'"),
    want: (o) =>
      assert.deepEqual(fail(o), { code: "timeout", message: "deadline exceeded", minted: true }),
  },
];

for (const row of rows) {
  test(`async adapter and sync path agree: ${row.name}`, async () => {
    const ms = row.name.startsWith("a timeout") ? 40 : D;
    const r = await makeRunner();
    try {
      // A cold runner spends the 40 ms deadline on its build and times out without calling the import.
      if (ms !== D) await warm(r);
      const viaSync = await r.invoke(row.source, bytes(""), {
        deadlineMs: ms,
        imports: row.imports(),
      });
      row.want(viaSync);
    } finally {
      await r.close();
    }
    const viaAsync = await drive(row.guest, row.asyncImports(), { ms });
    row.want(viaAsync);
  });
}

test("a Uint8Array from an awaited compose.invoke is copied and wrapped as ok", async () => {
  const theirs = new Uint8Array([9, 8]);
  let got: unknown;
  const out = await drive(
    async (c) => {
      got = await c.dispatchAsync("compose", "invoke", ["child", bytes("{}")]);
      return OK;
    },
    { compose: { invoke: async () => theirs } },
  );
  ok(out);
  const r = got as { tag: string; val: Uint8Array };
  assert.equal(r.tag, "ok");
  assert.deepEqual([...r.val], [9, 8]);
  assert.notEqual(r.val, theirs, "the host keeps no alias to the embedder's buffer");
});

test("an awaited compose.invoke that resolves to a non-Uint8Array is a host error", async () => {
  const out = await drive(
    async (c) => {
      await c.dispatchAsync("compose", "invoke", ["child", bytes("{}")]);
      return OK;
    },
    { compose: { invoke: (async () => "nope") as never } },
  );
  assert.equal(fail(out).code, "host-error");
});

test("an embedder value shaped like a result is data, not a forged err", async () => {
  let got: unknown;
  ok(
    await drive(
      async (c) => {
        got = await c.dispatchAsync("event", "publish", ["t", "n", "d"]);
        return OK;
      },
      {
        event: {
          publish: (async () => ({ tag: "err", val: { code: "x", message: "y" } })) as never,
        },
      },
    ),
  );
  assert.deepEqual(got, {
    tag: "ok",
    val: { tag: "err", val: { code: "x", message: "y" } },
  });
});

test("an import that is not supplied refuses unsupported-feature, catchably, on the async path", async () => {
  const out = await drive(async (c) => {
    try {
      await c.dispatchAsync("llm", "complete", []);
    } catch (e) {
      const p = (e as { payload?: { code: string } }).payload;
      assert.equal(p?.code, "unsupported-feature");
      return OK;
    }
    throw new Error("expected a refusal");
  }, {});
  ok(out);
});

// Nothing after a failure.
test("after a rejected import no later import of the call runs", async () => {
  let ran = 0;
  const out = await drive(
    async (c) => {
      await publish(c).catch(() => {}); // the guest swallows the failure and tries again
      await c.dispatchAsync("event", "publish", ["t", "n", "again"]).catch(() => {});
      await c.dispatchAsync("object", "get", ["k"]).catch(() => {});
      return OK;
    },
    {
      event: {
        publish: async () => {
          ran++;
          throw new Error("boom");
        },
      },
      object: { get: async () => void ran++ },
    },
  );
  assert.equal(ran, 1, "only the first import reached the embedder");
  assert.equal(fail(out).code, "host-error", "the recorded failure wins over a returned ok");
});

test("a later import rejects with a host abort, not a catchable refusal", async () => {
  await drive(
    async (c) => {
      await publish(c).catch(() => {});
      const e = await publish(c).then(
        () => undefined,
        (x: unknown) => x,
      );
      assert.ok(e instanceof Error, "an abort");
      assert.equal(
        (e as { payload?: unknown }).payload,
        undefined,
        "no payload: jco cannot lower it to err",
      );
      return OK;
    },
    {
      event: {
        publish: async () => {
          throw new Error("boom");
        },
      },
    },
  );
});

test("after a failure no log line is accepted; before it, lines reach the call's sink", async () => {
  const lines: unknown[] = [];
  await drive(
    async (c) => {
      c.log({ level: "info", message: "before" });
      await publish(c).catch(() => {});
      c.log({ level: "info", message: "after" });
      return OK;
    },
    {
      event: {
        publish: async () => {
          throw new Error("boom");
        },
      },
    },
    { sink: (e) => lines.push(e) },
  );
  assert.equal(lines.length, 1);
  assert.equal((lines[0] as { message: string }).message, "before");
});

test("a refusal is not a failure: imports after it still run", async () => {
  let ran = 0;
  ok(
    await drive(
      async (c) => {
        await c.dispatchAsync("event", "publish", ["t", "n", "d"]).catch(() => {});
        await c.dispatchAsync("object", "get", ["k"]);
        return OK;
      },
      {
        event: {
          publish: async () => {
            throw { code: "quota", message: "over" };
          },
        },
        object: { get: async () => void ran++ },
      },
    ),
  );
  assert.equal(ran, 1);
});

// HostAbort from a resumed import: the poll's stop.
test("a call failed by the poll's stop (fail('timeout')) after a resume ends as timeout", async () => {
  let ran = 0;
  const out = await drive(
    async (c) => {
      await publish(c); // resumes
      c.fail("timeout", "deadline exceeded"); // the tick hook's stop; throws a host abort
      return OK;
    },
    { event: { publish: async () => void ran++ } },
  );
  assert.deepEqual(fail(out), { code: "timeout", message: "deadline exceeded", minted: true });
  assert.equal(ran, 1);
});

test("a stop the guest swallows still ends the call as timeout and later imports do not run", async () => {
  let ran = 0;
  const out = await drive(
    async (c) => {
      try {
        c.fail("timeout", "deadline exceeded");
      } catch {}
      await publish(c).catch(() => {});
      return OK;
    },
    { event: { publish: async () => void ran++ } },
  );
  assert.equal(fail(out).code, "timeout");
  assert.equal(ran, 0);
});

test("the deadline passing while an import is pending ends the call as timeout", async () => {
  let ran = 0;
  const out = await drive(
    async (c) => {
      await publish(c).catch(() => {});
      await publish(c).catch(() => {});
      return OK;
    },
    {
      event: {
        publish: async () => {
          ran++;
          await new Promise((r) => setTimeout(r, 80));
        },
      },
    },
    { ms: 30 },
  );
  assert.deepEqual(fail(out), { code: "timeout", message: "deadline exceeded", minted: true });
  assert.equal(ran, 1, "the second import is refused after the deadline");
});

test("an abort signal raised while an import is pending ends the call as timeout", async () => {
  const ac = new AbortController();
  let ran = 0;
  const out = await drive(
    async (c) => {
      await publish(c).catch(() => {});
      await publish(c).catch(() => {});
      return OK;
    },
    {
      event: {
        publish: async () => {
          ran++;
          ac.abort();
          await tick();
        },
      },
    },
    { signal: ac.signal },
  );
  assert.equal(fail(out).code, "timeout");
  assert.equal(ran, 1);
});

test("the first failure wins: a later rejection does not replace a recorded timeout", async () => {
  let ran = 0;
  const out = await drive(
    async (c) => {
      const p = publish(c);
      try {
        c.fail("timeout", "deadline exceeded"); // recorded while the import is pending
      } catch {}
      await p.catch(() => {});
      return OK;
    },
    {
      event: {
        publish: async () => {
          ran++;
          await tick();
          throw new Error("late");
        },
      },
    },
  );
  assert.equal(ran, 1, "the import was pending when the failure was recorded");
  assert.deepEqual(fail(out), { code: "timeout", message: "deadline exceeded", minted: true });
});

// Each of the next three tests kills one after-await guard: the guest swallowed no result before the import
// settled, so enter()'s own check cannot be what refuses it.
test("a failure recorded while an import is pending turns its resolved result into an abort", async () => {
  let seen: unknown = "unset";
  const out = await drive(
    async (c) => {
      const p = publish(c);
      try {
        c.fail("timeout", "deadline exceeded");
      } catch {}
      seen = await p.then(
        () => "resolved",
        (x: unknown) => x,
      );
      return OK;
    },
    { event: { publish: async () => void (await tick()) } },
  );
  assertAbort(seen);
  assert.equal(fail(out).code, "timeout");
});

test("a failure recorded while an import is pending turns its refusal into an abort, not a catchable err", async () => {
  let seen: unknown = "unset";
  const out = await drive(
    async (c) => {
      const p = publish(c);
      try {
        c.fail("timeout", "deadline exceeded");
      } catch {}
      seen = await p.then(
        () => "resolved",
        (x: unknown) => x,
      );
      return OK;
    },
    {
      event: {
        publish: async () => {
          await tick();
          throw { code: "quota", message: "over" };
        },
      },
    },
  );
  assertAbort(seen);
  assert.equal(fail(out).code, "timeout");
});

test("the deadline passing while an import is pending turns its resolved result into an abort", async () => {
  let seen: unknown = "unset";
  const out = await drive(
    async (c) => {
      seen = await publish(c).then(
        () => "resolved",
        (x: unknown) => x,
      );
      return OK;
    },
    {
      event: {
        publish: async () => {
          await new Promise((r) => setTimeout(r, 80));
        },
      },
    },
    { ms: 30 },
  );
  assertAbort(seen);
  assert.equal(fail(out).code, "timeout");
});

// ADR 0026 section 4: the signal stays in the front. If one is ever passed, an import that honours it rejects
// after the abort, and the caller is owed the timeout, not a minted host-error or a refusal code.
test("an abort raised while an import is pending, then the import rejects: timeout, not host-error", async () => {
  const ac = new AbortController();
  let ran = 0;
  const out = await drive(
    async (c) => {
      await publish(c).catch(() => {});
      return OK;
    },
    {
      event: {
        publish: async () => {
          ran++;
          ac.abort();
          await tick();
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        },
      },
    },
    { signal: ac.signal },
  );
  assert.equal(ran, 1);
  assert.equal(fail(out).code, "timeout");
});

test("an abort raised while an import is pending, then the import refuses: timeout, not the refusal code", async () => {
  const ac = new AbortController();
  const out = await drive(
    async (c) => {
      try {
        await publish(c);
      } catch (e) {
        throw Object.assign(new Error("over"), { payload: (e as { payload: object }).payload });
      }
      return OK;
    },
    {
      event: {
        publish: async () => {
          ac.abort();
          await tick();
          throw { code: "quota", message: "over" };
        },
      },
    },
    { signal: ac.signal },
  );
  assert.equal(fail(out).code, "timeout");
});

// The guest returns while its import is pending; the import then rejects. dispatchAsync's promise has no
// awaiter, and Node exits on an unhandled rejection by default, so the call must absorb it.
test("an import that rejects after the guest has returned leaves no unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  let rejected = 0;
  try {
    ok(
      await drive(
        async (c) => {
          publish(c); // not awaited
          return OK;
        },
        {
          event: {
            publish: async () => {
              await tick();
              rejected++;
              throw new Error("late");
            },
          },
        },
      ),
    );
    await new Promise((res) => setTimeout(res, 40));
    assert.equal(rejected, 1, "the late rejection happened inside this test");
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("an import that returns a stack overflow error is the guest's memory-limit", async () => {
  const f = (): number => 1 + f();
  let overflow: unknown;
  try {
    f();
  } catch (e) {
    overflow = e;
  }
  const out = await drive(
    async (c) => {
      await publish(c);
      return OK;
    },
    {
      event: {
        publish: async () => {
          throw overflow;
        },
      },
    },
  );
  assert.deepEqual(fail(out), {
    code: "memory-limit",
    message: "call stack exhausted",
    minted: true,
  });
});

test("a forged runner code from a verb is not minted on the async path", async () => {
  const out = await drive(async () => {
    throw Object.assign(new Error("x"), { payload: { code: "never-handed", message: "m" } });
  }, {});
  assert.equal((fail(out) as RunnerError).minted, false);
});

// The sync path keeps refusing a promise (ADR 0026: the in-process path is unchanged).
test("sync path: an import that returns a promise is a host error and its rejection is not unhandled", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const r = await makeRunner({ asyncImports: false });
  try {
    const out = await r.invoke(verb("publish('t', 'n', 'd'); return 'x'"), bytes(""), {
      deadlineMs: D,
      imports: { event: { publish: (async () => Promise.reject(new Error("late"))) as never } },
    });
    const e = fail(out);
    assert.equal(e.code, "host-error");
    assert.match(e.message, /promise/);
    await tick();
    assert.deepEqual(unhandled, []);
    assert.equal(r.asyncImports, false, "createRunner still reports synchronous imports");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await r.close();
  }
});

test("sync path: dispatch() on an async-mode import list still refuses a promise", async () => {
  // The same Call serves both modes; the sync entry must not start accepting promises.
  const out = await drive(
    async (c) => {
      c.dispatch("event", "publish", ["t", "n", "d"]);
      return OK;
    },
    { event: { publish: async () => undefined } },
  );
  assert.equal(fail(out).code, "host-error");
});

test("a second run on a slot that already has a call fails closed and dispatches nothing", async () => {
  const runOnAsync = await loadSeam();
  const first: AsyncCall = {} as AsyncCall;
  const slot: Slot = { call: first };
  let ran = 0;
  let ended = 0;
  const inst: FakeInst = {
    invoke: () => {
      ran++;
      return OK;
    },
    end: () => void ended++,
  };
  const out = await runOnAsync(
    { inst, slot },
    bytes(""),
    { event: { publish: async () => void ran++ } },
    performance.now() + D,
    undefined,
  );
  assert.equal(fail(out).code, "host-error");
  assert.equal(ran, 0, "neither the guest nor an import ran");
  assert.equal(slot.call, first, "the call already attached is left in place");
  assert.equal(ended, 0, "the attached call's instance is not ended");
});
