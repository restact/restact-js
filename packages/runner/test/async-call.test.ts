// W1 of #314 (ADR 0026 section 2 step 5): runner.ts's Call behind an import adapter under which an import may
// suspend. The JSPI glue does not exist yet, so the seam is driven with a fake instance. Names below are the seam
// this file asks for; the implementer may rename them and change only the two accessors at the top:
//   runOnAsync(spare, bytes, imports, deadlineAt, sink, attested?, signal?): Promise<Outcome<Uint8Array>>
//     the async twin of the in-process runOn. It attaches a Call to spare.slot before spare.inst.invoke(bytes) and
//     awaits that invoke's result (which may be a promise).
//   call.dispatchAsync(iface, fn, args): Promise<unknown>
//     what an async import stub awaits; same checks, mapping and result wrapping as dispatch(), but the embedder's
//     function may return a promise. Failures reject (HostAbort or a handed PluginAbort).
//   call.log(entry): void
//     the sink path of one log line; refused once the call has failed.
// The in-process sync path is pinned against the real wasm runner with the same scenario table.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Imports, Outcome, RunnerError } from "./contract.ts";
import { bytes, fail, forge, makeRunner, ok, refuse, text, verb } from "./invoke-helpers.ts";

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
  imports: Record<string, Record<string, unknown>> | undefined,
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

// Runs `body` as the guest: it gets the attached call, as the async import stubs do through the slot.
async function drive(
  body: (call: AsyncCall) => Promise<Uint8Array> | Uint8Array,
  imports: Imports,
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
    imports as never,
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
  asyncImports: () => Imports;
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
    { compose: { invoke: (async () => theirs) as never } },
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
      { event: { publish: async () => ({ tag: "err", val: { code: "x", message: "y" } }) } },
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
    } as never,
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
      } as never,
    ),
  );
  assert.equal(ran, 1);
});

// HostAbort from a resumed import: the poll's stop.
test("a call failed by the poll's stop (fail('timeout')) after a resume ends as timeout and blocks later imports", async () => {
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
  const out = await drive(
    async (c) => {
      const p = publish(c);
      c.fail("timeout", "deadline exceeded");
      await p.catch(() => {});
      return OK;
    },
    {
      event: {
        publish: async () => {
          await tick();
          throw new Error("late");
        },
      },
    },
  );
  assert.equal(fail(out).code, "timeout");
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
  const r = await makeRunner();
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
  const runOnAsync = await loadSeam();
  void runOnAsync;
  const out = await drive(
    async (c) => {
      c.dispatch("event", "publish", ["t", "n", "d"]);
      return OK;
    },
    { event: { publish: (async () => undefined) as never } },
  );
  assert.equal(fail(out).code, "host-error");
});

void text;
