// The external executor and the compose import's signal (#646): the front holds a nested frame's outcome until the
// frame's compose import returned. That the server does not hold it is 7b.06. A scripted server and fake time.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { WORKER_FAILED } from "../src/dispatch.ts";
import type { PendingEvent } from "../src/events.ts";
import { runCall } from "../src/external/call.ts";
import { pinnedOf } from "../src/external/wire.ts";
import { HELLO, type ServerConn, type ServerScript, scriptedServer } from "./external-helpers.ts";
import { FakeClock, flush, watch } from "./scheduler-helpers.ts";

const LIMIT = 60_000;
const hostFailed = {
  ok: false,
  error: { code: "host-error", message: WORKER_FAILED, minted: true },
};
const timedOut = {
  ok: false,
  error: { code: "timeout", message: "deadline exceeded", minted: true },
};
const NESTED = { token: "tok-signal", tenant: "ab".repeat(8), nested: true };

const servers: ReturnType<typeof scriptedServer>[] = [];
const releases: (() => void)[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const s of servers.splice(0)) {
    await s.settled();
    assert.equal(s.openCount, 0, "the server's open connections returned to zero");
  }
});

// One call whose frame asks for `iface` and stays in that import until release(); with `again`, in its second compose;
// with `limited`, in compose.invokeLimited.
async function front(o: {
  nested: boolean;
  iface?: "compose" | "object";
  again?: boolean;
  limited?: boolean;
}) {
  const iface = o.iface ?? "compose";
  const clock = new FakeClock();
  const events: PendingEvent[] = [];
  const ac = new AbortController();
  let conn: ServerConn | undefined;
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  releases.push(() => release());
  let entered!: () => void;
  const inImport = new Promise<void>((r) => (entered = r));
  let given: unknown;
  let first = o.again === true;
  const script: ServerScript = {
    onJob: async (c) => {
      conn = c;
      if (o.again) await c.call("compose", "invoke", ["a", new Uint8Array(0)]);
      void c.call(
        iface === "compose" ? "compose" : "object",
        iface === "compose" ? (o.limited ? "invokeLimited" : "invoke") : "get",
        iface === "compose"
          ? ["a", new Uint8Array(0), ...(o.limited ? [{ fuel: 5n, wallMs: 100 }] : [])]
          : ["k"],
      );
    },
  };
  const server = scriptedServer(script, clock);
  servers.push(server);
  const p = runCall(
    {
      op: { k: "invoke", source: "src", input: new Uint8Array(0) },
      limitMs: LIMIT,
      http: false,
      tree: { ...NESTED, nested: o.nested },
      signal: ac.signal,
      imports: {
        compose: {
          invoke: async (_v: string, _i: Uint8Array, call: { signal?: unknown }) => {
            if (first) {
              first = false;
              return new Uint8Array(0);
            }
            given = call.signal;
            entered();
            await held;
            return new Uint8Array(0);
          },
          invokeLimited: async (
            _v: string,
            _i: Uint8Array,
            _l: unknown,
            call: { signal?: unknown },
          ) => {
            given = call.signal;
            entered();
            await held;
            return new Uint8Array(0);
          },
        },
        object: {
          get: async () => {
            entered();
            await held;
            return { tag: "text", val: "v" };
          },
        },
      },
    } as never,
    {
      open: server.upgrade,
      clock,
      pinned: pinnedOf(HELLO),
      emit: (e: PendingEvent) => void events.push(e),
      backoff: { admit: () => ({ k: "go", token: 1 }), failed: () => 1000, connected: () => {} },
    } as never,
  );
  const w = watch(p);
  await inImport;
  assert.ok(conn);
  const c = conn;
  return {
    w,
    p,
    c,
    clock,
    ac,
    events,
    release,
    signal(): AbortSignal {
      assert.ok(given instanceof AbortSignal, "compose was given no signal");
      return given;
    },
  };
}

type Front = Awaited<ReturnType<typeof front>>;
const ENDS: [string, unknown, (f: Front) => unknown][] = [
  ["the server closes the socket", hostFailed, (f) => f.c.close()],
  ["the front's timer fires", timedOut, (f) => f.clock.advance(LIMIT)],
  ["the request's signal aborts", timedOut, (f) => f.ac.abort()],
  ["the server breaks the protocol", hostFailed, (f) => f.c.sendRaw("text")],
];

for (const [name, want, lose] of ENDS) {
  test(`external compose: ${name}: a nested frame's outcome is held until compose returned`, async () => {
    const f = await front({ nested: true });
    await lose(f);
    await flush();
    assert.equal(f.w.done, false, "the outcome was delivered while compose ran");
    f.release();
    assert.deepEqual(await f.p, want);
  });

  test(`external compose: ${name}: the signal aborts`, async () => {
    const f = await front({ nested: true });
    const signal = f.signal();
    assert.equal(signal.aborted, false);
    await lose(f);
    await flush();
    assert.equal(signal.aborted, true);
    f.release();
    await f.p;
  });

  test(`external composeLimited: ${name}: the signal aborts and the nested outcome is held`, async () => {
    const f = await front({ nested: true, limited: true });
    const signal = f.signal();
    assert.equal(signal.aborted, false);
    await lose(f);
    await flush();
    assert.equal(signal.aborted, true);
    assert.equal(f.w.done, false, "the outcome was delivered while composeLimited ran");
    f.release();
    assert.deepEqual(await f.p, want);
  });
}

test("external compose: a nested frame lost in its second compose is held until that one returned", async () => {
  const f = await front({ nested: true, again: true });
  await f.c.close();
  await flush();
  assert.equal(f.w.done, false, "the outcome was delivered while the second compose ran");
  assert.equal(f.signal().aborted, true);
  f.release();
  assert.deepEqual(await f.p, hostFailed);
});

test("external compose: a lost nested frame emits one executor-lost event", async () => {
  const f = await front({ nested: true });
  await f.c.close();
  await flush();
  assert.equal(f.w.done, false, "the outcome was delivered while compose ran");
  f.release();
  assert.deepEqual(await f.p, hostFailed);
  await flush();
  assert.deepEqual(
    f.events.map((e) => [e.kind, e.classification]),
    [["executor-lost", "import-served"]],
  );
});

test("external compose: a root frame's outcome is not held, and its signal aborts", async () => {
  const f = await front({ nested: false });
  await f.c.close();
  await flush();
  assert.equal(f.w.done, true, "a root is not held");
  assert.deepEqual(f.w.value, hostFailed);
  assert.equal(f.signal().aborted, true);
  f.release();
});

test("external compose: a nested frame whose compose returned is delivered at once and aborts nothing", async () => {
  const f = await front({ nested: true });
  const signal = f.signal();
  f.release();
  await flush();
  await f.c.close();
  await flush();
  assert.deepEqual(f.w.value, hostFailed);
  assert.equal(signal.aborted, false);
});

test("control: a nested frame in an import other than compose is not held", async () => {
  const f = await front({ nested: true, iface: "object" });
  await f.c.close();
  await flush();
  assert.equal(f.w.done, true);
  f.release();
});
