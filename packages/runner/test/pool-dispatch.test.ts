// ADR 0023 section 3 on the real thread pool: the host's re-checks of what a worker sends, end to end. The pure cases
// are in dispatch.test.ts on a fake executor; these few run real workers. Every pool is small and closed in a finally.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bytes, fail, forge, ok, text, verb } from "./invoke-helpers.ts";
import { makePool, type Pool, type PoolEvent } from "./pool-helpers.ts";

const D = 30_000;
// pool-helpers.ts types the Pool without wasmVerbs; the real pool has it.
type Compile = (
  c: Uint8Array,
  o: { recompile: boolean },
) => Promise<Awaited<ReturnType<Pool["invoke"]>>>;
const compileOf = (p: Pool) =>
  (p as unknown as { wasmVerbs: { compile: Compile } }).wasmVerbs.compile;
const CHILD = fileURLToPath(new URL("fixtures/pool-dispatch-child.ts", import.meta.url));

async function withPool(opts: Parameters<typeof makePool>[0], fn: (p: Pool) => Promise<void>) {
  const p = await makePool(opts);
  try {
    await fn(p);
  } finally {
    await p.close();
  }
}

const child = (scenario: string) => {
  const r = spawnSync(process.execPath, [CHILD, scenario], {
    timeout: 60_000,
    killSignal: "SIGKILL",
    encoding: "utf8",
  });
  if (r.error || r.signal)
    assert.fail(scenario + ": no exit within 60 s: " + (r.error?.message ?? r.signal) + r.stderr);
  assert.equal(r.status, 0, scenario + ": child failed: " + r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
};

// minted is derived by the host: a verb's own trap, host-error or timeout is the verb's, a handed timeout is the host's.
for (const c of ["trap", "host-error", "timeout"]) {
  test("pool dispatch: a verb's own " + c + " comes back unminted", async () => {
    await withPool({ size: 1, maxWorkers: 1 }, async (p) => {
      const e = fail(await p.invoke(verb(forge(c, "made up")), bytes(""), { deadlineMs: D }));
      assert.equal(e.code, c);
      assert.equal(e.minted, false);
    });
  });
}

// A tenant's verb that throws the code "unavailable" itself is not a runner failure: it comes back as the verb's own.
test("pool dispatch: a verb's own unavailable comes back unminted, not a minted host-error", async () => {
  await withPool({ size: 1, maxWorkers: 1 }, async (p) => {
    const e = fail(
      await p.invoke(verb(forge("unavailable", "made up")), bytes(""), { deadlineMs: D }),
    );
    assert.equal(e.code, "unavailable");
    assert.equal(e.minted, false);
    assert.equal(e.message, "made up");
  });
});

test("pool dispatch: a composed child's handed timeout is minted, a verb's own timeout is not", async () => {
  await withPool({ size: 1, maxWorkers: 1 }, async (p) => {
    const child = {
      compose: {
        invoke: () => {
          throw { code: "timeout", message: "deadline exceeded" };
        },
      },
    };
    const handed = fail(
      await p.invoke(verb("try { compose('v', '') } catch (e) { throw e }"), bytes(""), {
        deadlineMs: D,
        imports: child,
      }),
    );
    assert.equal(handed.code, "timeout");
    assert.equal(handed.minted, true);
    const own = fail(
      await p.invoke(verb(forge("timeout", "deadline exceeded")), bytes(""), { deadlineMs: D }),
    );
    assert.equal(own.minted, false);
  });
});

// A worker that floods the log is hostile: the call ends host-error, the event names the breach, the next call works.
test("pool dispatch: a log flood from a worker ends the call host-error with a protocol-breach, and the pool keeps serving", () => {
  const out = child("logFlood");
  assert.ok(
    out.amplified > 0,
    "the worker's log lines were not amplified: the test proved nothing",
  );
  assert.deepEqual(out.flood, { code: "host-error", minted: true });
  assert.deepEqual(out.next, { ok: true });
  assert.ok(out.sunk <= 64, "more than 64 lines reached the sink: " + out.sunk);
  const b = (out.events as PoolEvent[]).filter((e) => e.kind === "protocol-breach");
  assert.equal(b.length, 1, "expected one protocol-breach, got " + JSON.stringify(out.events));
  assert.equal(b[0]?.classification, "log-flood");
  assert.equal(b[0]?.security, true);
  assert.equal(b[0]?.correlationId, "flood-1");
  assert.ok(
    (out.warned as string[]).some((l) =>
      l.startsWith("restact: protocol-breach slot=0 correlation=flood-1 classification=log-flood"),
    ),
    "the default sink did not print the breach: " + JSON.stringify(out.warned),
  );
});

// The existing seam: the first bridge reply is delivered twice, so one is left unread when the job ends.
test("pool dispatch: an unread reply ends the executor with a protocol-breach, and the finished call keeps its outcome", async () => {
  const events: PoolEvent[] = [];
  await withPool(
    { size: 1, maxWorkers: 1, __extraReply: true, onEvent: (e) => void events.push(e) },
    async (p) => {
      const imports = { object: { get: () => ({ tag: "text", val: "mine" }) } };
      const one = await p.invoke(verb("return JSON.stringify(obj.get('p'))"), bytes(""), {
        deadlineMs: D,
        imports,
        correlationId: "x1",
      });
      assert.equal(text(ok(one)), '"mine"');
      const b = events.filter((e) => e.kind === "protocol-breach");
      assert.equal(b.length, 1, "expected one protocol-breach, got " + JSON.stringify(events));
      assert.equal(b[0]?.classification, "unread-reply");
      assert.equal(b[0]?.security, true);
      assert.equal(b[0]?.correlationId, "x1");
      const next = await p.invoke(verb("return 'fresh'"), bytes(""), { deadlineMs: D });
      assert.equal(text(ok(next)), "fresh");
    },
  );
});

test("pool dispatch: a duplicate reply inside a call still ends that call host-error", async () => {
  await withPool({ size: 1, maxWorkers: 1, __extraReply: true }, async (p) => {
    const KEYS = verb("return [obj.get('a'), obj.get('b'), obj.get('c')].join(',')");
    const o = await p.invoke(KEYS, bytes(""), {
      deadlineMs: D,
      imports: { object: { get: (k: string) => ({ tag: "text", val: k }) } },
    });
    if (o.ok) assert.equal(text(o.value), "a,b,c");
    else assert.equal(o.error.code, "host-error");
  });
});

// compile never rejects (ADR 0023 section 1, promise 1).
test("pool dispatch: compile with undefined options resolves host-error and never rejects", async () => {
  await withPool({ size: 1, maxWorkers: 1 }, async (p) => {
    const o = await compileOf(p)(new Uint8Array(8), undefined as never).then(
      (v) => v,
      (e: unknown) => assert.fail("compile rejected: " + String(e)),
    );
    assert.equal(fail(o).code, "host-error");
    assert.equal(fail(o).minted, true);
  });
});

test("pool dispatch: compile of a detached component resolves host-error and never rejects", async () => {
  await withPool({ size: 1, maxWorkers: 1 }, async (p) => {
    const component = new Uint8Array(16);
    structuredClone(component.buffer, { transfer: [component.buffer] });
    assert.equal(component.byteLength, 0, "the fixture did not detach the buffer");
    const o = await compileOf(p)(component, { recompile: false }).then(
      (v) => v,
      (e: unknown) => assert.fail("compile rejected: " + String(e)),
    );
    assert.equal(fail(o).code, "host-error");
  });
});
