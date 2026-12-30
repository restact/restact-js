// ADR 0042 slice X4b: the executor server joined to the shipped external front, over real sockets with a fake pool. The
// one seam is frontBinding. Time bounds are real time.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { createExternalDriver, type ExternalDriver } from "../src/external/driver.ts";
import type { ForwardingPool } from "../src/external/pool.ts";
import { REFUSED_TEXT, SERVER_FULL } from "../src/external/texts.ts";
import { heapCapToSend } from "../src/frame.ts";
import {
  defaultServerDeps,
  type ExecutorServer,
  type ServerDeps,
  startServerWith,
} from "../src/node/external/server.ts";
import { encodeResult } from "../src/process/frames.ts";
import { escapeAndCut } from "../src/stubs.ts";
import { tenantNamer } from "../src/workerd/slots.ts";
import {
  fakePool,
  frontBinding,
  jobFrame,
  maskedFrame,
  type PoolCall,
  type RawClient,
  rawClient,
  until,
  upgradeText,
  withFetch,
  within,
} from "./external-server-helpers.ts";
import { plain } from "./process-helpers.ts";

const XDG = process.env.XDG_RUNTIME_DIR;
const SKIP =
  process.platform !== "linux"
    ? "the socket checks run on Linux"
    : XDG === undefined || XDG === ""
      ? "XDG_RUNTIME_DIR is unset; sockets never go under /tmp"
      : false;
const LIMIT = { timeout: 60_000 };
const KEY = "k".repeat(32);
const MIB = 1_048_576;
const BINARY = 2;

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const ok = (value: unknown) => ({ ok: true as const, value });
const closedError = {
  ok: false as const,
  error: { code: "unavailable", message: "closed", minted: true, reason: "closed" as const },
};

type Seen = { kind: string; classification: string; security: boolean };
const eventsOf = (list: Seen[]) =>
  list.map((e) => ({ kind: e.kind, classification: e.classification, security: e.security }));

type StartOptions = {
  pool?: Partial<ForwardingPool>;
  maxConnections?: number;
  maxBufferedBytes?: number;
  loopback?: boolean;
  listen?: ServerDeps["listen"];
};

async function start(t: TestContext, over: StartOptions = {}) {
  const pool = fakePool(over.pool);
  const events: Seen[] = [];
  const bindings: ReturnType<typeof frontBinding>[] = [];
  const clients: RawClient[] = [];
  const drivers: ExternalDriver[] = [];
  let dir: string | undefined;
  let server: ExecutorServer | undefined;
  t.after(async () => {
    for (const c of clients) c.destroy();
    for (const b of bindings) b.destroy();
    for (const d of drivers) await d.close();
    for (const c of pool.calls) if (!c.done) c.resolve(closedError);
    try {
      if (server) {
        await within(
          "the server to close",
          server.close().catch(() => {}),
          12_000,
        );
      }
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });
  let listen: object;
  if (over.loopback) {
    listen = { loopback: { host: "127.0.0.1", port: 0 }, trustedLocalUsers: true };
  } else {
    dir = mkdtempSync(join(XDG as string, "restact-x4-"));
    chmodSync(dir, 0o700);
    listen = { socketPath: join(dir, "x.sock") };
  }
  server = await startServerWith(
    {
      ...listen,
      onEvent: (e: Seen) => void events.push(e),
      ...(over.maxConnections === undefined ? {} : { maxConnections: over.maxConnections }),
      ...(over.maxBufferedBytes === undefined ? {} : { maxBufferedBytes: over.maxBufferedBytes }),
    },
    {
      ...defaultServerDeps,
      startPool: async () => pool,
      ...(over.listen === undefined ? {} : { listen: over.listen }),
    },
  );
  const s = server;
  const binding = () => {
    const b = frontBinding(s.address);
    bindings.push(b);
    return b;
  };
  return {
    s,
    pool,
    events,
    binding,
    async driver(o: { trustedLocalUsers?: boolean } = {}) {
      const front: Seen[] = [];
      const d = await createExternalDriver({
        binding: binding(),
        waitUntil: () => {},
        tenantKey: KEY,
        onEvent: (e) => void front.push(e),
        ...o,
      });
      drivers.push(d);
      return { d, events: front };
    },
    raw(headers: Record<string, string> = {}) {
      const c = rawClient(typeof s.address === "string" ? { path: s.address } : s.address);
      clients.push(c);
      c.write(upgradeText(headers));
      return c;
    },
    async call(i = 0): Promise<PoolCall> {
      await until("pool call " + i, () => pool.calls.length > i);
      return pool.calls[i] as PoolCall;
    },
  };
}
type Started = Awaited<ReturnType<typeof start>>;

const idle = (s: Started) => until("open to return to 0", () => s.s.connections.open === 0, 1_000);
const aborted = (call: PoolCall) => until("the call to abort", () => call.o.signal.aborted, 1_000);
const resultOf = (o: unknown) => plain(o) as { ok: boolean; value?: unknown; error?: unknown };
const errorOf = (o: unknown) =>
  (o as { error?: { code: string; message: string } }).error ?? { code: "none", message: "none" };
const run = (d: ExternalDriver, o: object = {}) =>
  d.invoke("source", enc("input"), { deadlineMs: 20_000, ...o });
const connects = (path: string) =>
  new Promise<boolean>((res) => {
    const c = connect(path);
    c.setTimeout(2_000, () => c.destroy());
    c.on("connect", () => {
      c.destroy();
      res(true);
    });
    c.on("error", () => res(false));
  });
const JOB = jobFrame({ k: "invoke", source: "src", input: enc("in"), ms: 2_000 });
const refusedClosed = (c: RawClient) =>
  c.frames.some((f) => f.k === "refused" && f.reason === "closed");

describe("X4b5 the executor server with the shipped front (live)", { skip: SKIP }, () => {
  test("X4b5.06 the driver reads the pool's limits and containment", LIMIT, async (t) => {
    const containment = {
      preset: "uid" as const,
      presetVersion: "2.40",
      reach: "test" as const,
      uncontained: false,
      notContained: ["signals"],
    };
    const s = await start(t, {
      pool: {
        containment,
        memoryLimitBytes: 1_006_632_960,
        wasmVerbs: {
          ...fakePool().wasmVerbs,
          maxComponentBytes: 1_048_576,
          maxMemoryBytes: 268_435_456,
        },
      },
    });
    const { d } = await s.driver();
    assert.deepEqual(plain(d.containment), containment);
    assert.equal(d.memoryLimitBytes, 1_006_632_960);
    assert.equal(d.maxOutputBytes, 67_108_850);
    assert.equal(d.wasmVerbs.maxComponentBytes, 1_048_576);
    assert.equal(d.wasmVerbs.maxMemoryBytes, 268_435_456);
  });

  test("X4b5.07 the four operations reach the pool and return its outcomes", LIMIT, async (t) => {
    const s = await start(t);
    const { d } = await s.driver();
    // The core names a tenant in hex; the front keys it again.
    const core = "0123456789abcdef";
    const tree = { token: "tok-1", tenant: core };
    const tenant = await tenantNamer(new TextEncoder().encode(KEY))(core);
    assert.notEqual(tenant, core);
    // The server's limit is 250 ms past the front's time left, so above what is left here and within the call's limit.
    const bounded = (call: PoolCall, limit: number, from: number) => {
      const ms = (call.o as { deadlineMs?: number }).deadlineMs as number;
      const left = limit - (performance.now() - from);
      assert.ok(ms > left, "deadlineMs " + ms + " is not above the " + left + " ms left");
      assert.ok(ms <= limit + 250, "deadlineMs " + ms + " is past " + limit + " + 250");
    };
    const shared = (call: PoolCall, id: string) => {
      assert.equal(call.o.correlationId, id);
      assert.equal(call.o.tree?.token, "tok-1");
      assert.equal(call.o.tree?.tenant, tenant);
    };

    let from = performance.now();
    const invoked = run(d, { correlationId: "c-invoke", tree, http: true, heapBytes: 16 * MIB });
    const a = await s.call(0);
    bounded(a, 20_000, from);
    assert.equal(a.kind, "invoke");
    assert.equal(a.source, "source");
    assert.deepEqual(plain(a.input), enc("input"));
    assert.equal(a.o.http, true);
    assert.equal(a.o.heapBytes, heapCapToSend(16 * MIB));
    shared(a, "c-invoke");
    a.resolve(ok(enc("output")));
    assert.deepEqual(resultOf(await invoked), ok(enc("output")));
    await idle(s);

    const validated = d.validate("checked", { correlationId: "c-validate", tree });
    const b = await s.call(1);
    assert.equal(b.kind, "validate");
    assert.equal(b.source, "checked");
    shared(b, "c-validate");
    b.resolve({ ok: false, error: { code: "trap", message: "bad source", minted: false } });
    const refused = await validated;
    assert.equal(errorOf(refused).code, "trap");
    assert.equal(errorOf(refused).message, "bad source");
    await idle(s);

    const component = enc("a component");
    const artifact = enc("an artifact");
    const hash = createHash("sha256").update(artifact).digest("hex");
    const compiled = d.wasmVerbs.compile(component, {
      recompile: true,
      correlationId: "c-compile",
      tree,
    });
    const c = await s.call(2);
    assert.equal(c.kind, "compile");
    assert.deepEqual(plain(c.component), component);
    assert.equal(c.o.recompile, true);
    shared(c, "c-compile");
    const functions = ["handle"];
    c.resolve(ok({ artifactSha256: hash, imports: ["object"], functions, artifact }));
    assert.deepEqual(
      resultOf(await compiled),
      ok({ artifactSha256: hash, imports: ["object"], functions, artifact }),
    );
    await idle(s);

    from = performance.now();
    const ran = d.wasmVerbs.invoke(artifact, enc("wasm input"), {
      deadlineMs: 15_000,
      expectedSha256: hash,
      fuel: 1_000_000,
      memoryBytes: 16 * MIB,
      correlationId: "c-wasm",
      tree,
    });
    const e = await s.call(3);
    bounded(e, 15_000, from);
    assert.equal(e.kind, "wasm-invoke");
    assert.deepEqual(plain(e.artifact), artifact);
    assert.deepEqual(plain(e.input), enc("wasm input"));
    assert.equal(e.o.expectedSha256, hash);
    assert.equal(e.o.fuel, 1_000_000);
    assert.equal(e.o.memoryBytes, 16 * MIB);
    shared(e, "c-wasm");
    e.resolve(ok(enc("wasm output")));
    assert.deepEqual(resultOf(await ran), ok(enc("wasm output")));
    await idle(s);
    assert.equal(s.pool.calls.length, 4);
  });

  test("X4b5.08 the pool's imports are served by the front's closures", LIMIT, async (t) => {
    const s = await start(t);
    const { d } = await s.driver();
    const seen: unknown[][] = [];
    const imports = {
      object: {
        get: (key: string) => {
          seen.push(["get", key]);
          if (key === "secret") throw { code: "forbidden", message: "not for you" };
          return { tag: "text", val: "value of " + key };
        },
      },
      compose: {
        invoke: (...args: unknown[]) => {
          seen.push(["invoke", ...args]);
          return enc("composed");
        },
      },
    };
    const invoked = run(d, { imports });
    const call = await s.call(0);
    const { forward } = call.o.forwarding;
    const got = await within("object.get", forward("object", "get", ["name"]));
    assert.deepEqual(plain(got), { k: "ok", v: { tag: "text", val: "value of name" } });
    const refusal = await within("a refusal", forward("object", "get", ["secret"]));
    assert.deepEqual(plain(refusal), { k: "refuse", code: "forbidden", message: "not for you" });
    const missing = await within("a missing function", forward("object", "remove", ["x"]));
    assert.deepEqual(plain(missing), { k: "unsupported" });
    const composed = await within(
      "compose.invoke",
      forward("compose", "invoke", ["/a", enc("in")]),
    );
    assert.deepEqual(plain(composed), { k: "ok", v: enc("composed") });
    assert.equal(seen.length, 3, "a function the front lacks reaches no closure");
    const last = seen.at(-1) as unknown[];
    assert.deepEqual(plain(last.slice(0, 3)), ["invoke", "/a", enc("in")]);
    // The front appends the tree's time left; the server's pool sends no third argument.
    const extra = last[3] as { remainingMs: number };
    assert.ok(extra.remainingMs > 0 && extra.remainingMs <= 20_000, String(extra.remainingMs));
    call.resolve(ok(enc("out")));
    assert.deepEqual(resultOf(await invoked), ok(enc("out")));
  });

  // Sends one import call from the pool and returns what both ends of it then see.
  async function askFront(t: TestContext, iface: string, fn: string, args: unknown[], v: unknown) {
    const s = await start(t);
    const { d, events: front } = await s.driver();
    let asked = 0;
    const invoked = run(d, {
      imports: {
        [iface]: {
          [fn]: () => {
            asked++;
            return v;
          },
        },
      },
    });
    const call = await s.call(0);
    const reply = call.o.forwarding.forward(iface, fn, args);
    reply.catch(() => {});
    await until("the import", () => asked === 1);
    return { s, d, front, invoked, call, reply };
  }
  const breachesOf = (s: Started) => s.events.filter((e) => e.kind === "protocol-breach");

  // 256 rows of 255 properties are 65,536 list items; `extra` adds to the last row.
  const pageOf = (extra: number) => {
    const pv = { tag: "text", val: "" };
    const row = (properties: number) => ({
      path: "",
      properties: new Array(properties).fill(["", pv]),
      orderValue: pv,
    });
    return { objects: [...new Array(255).fill(row(255)), row(255 + extra)] };
  };
  const QUERY = ["", undefined, false, undefined, 10, undefined];
  const LISTS: [string, string, string, unknown[], (extra: number) => unknown][] = [
    [
      "identity.roles",
      "identity",
      "roles",
      [],
      (extra) => new Array<string>(65_536 + extra).fill("r"),
    ],
    ["a query page's nested lists", "object", "query", QUERY, pageOf],
  ];
  for (const [name, iface, fn, args, make] of LISTS) {
    test("X6c.06 65,536 list items of " + name + " reach the pool", LIMIT, async (t) => {
      const { s, invoked, call, reply } = await askFront(t, iface, fn, args, make(0));
      const got = await within("the reply", reply);
      assert.equal(got.k, "ok", JSON.stringify(got.k));
      call.resolve(ok(enc("out")));
      assert.deepEqual(resultOf(await invoked), ok(enc("out")));
      assert.deepEqual(breachesOf(s), []);
    });

    test("X6c.06 65,537 list items of " + name + " end the call at the front", LIMIT, async (t) => {
      const { s, d, front, invoked, call } = await askFront(t, iface, fn, args, make(1));
      assert.equal(errorOf(await within("the front", invoked)).code, "host-error");
      await aborted(call);
      await idle(s);
      // A second call on both halves comes after the first one's end, so a late event has had its turn.
      const next = run(d);
      (await s.call(1)).resolve(ok(enc("out")));
      assert.equal((await within("the next call", next)).ok, true);
      assert.deepEqual(eventsOf(s.events), [], "the server reported an event");
      assert.deepEqual(eventsOf(front), [
        { kind: "answer-too-large", classification: `${iface}.${fn}`, security: false },
      ]);
    });
  }

  test("X4b5.09 the pool asks for log lines only when the front has a sink", LIMIT, async (t) => {
    const s = await start(t);
    const { d } = await s.driver();
    const lines: unknown[] = [];
    const text = "a \x1b[2J line\nforged";
    const logged = run(d, { onLog: (e: unknown) => void lines.push(e) });
    const call = await s.call(0);
    assert.equal(call.o.forwarding.log, true);
    call.o.forwarding.rawLog({ stream: "log", level: "warn", line: text });
    call.resolve(ok(enc("out")));
    assert.equal((await logged).ok, true);
    assert.deepEqual(plain(lines), [
      { stream: "log", level: "warn", line: escapeAndCut(text).line, truncated: false },
    ]);

    const silent = run(d);
    const other = await s.call(1);
    assert.equal(other.o.forwarding.log, false);
    other.resolve(ok(enc("out")));
    assert.equal((await silent).ok, true);
  });

  const REASONS = [
    "closed",
    "queue-full",
    "backoff",
    "child-start-failed",
    "operator",
    "parent-ended",
  ] as const;
  for (const reason of REASONS) {
    test(
      "X4b5.10 the pool's reason " + reason + " is the front's own refusal",
      LIMIT,
      async (t) => {
        const s = await start(t);
        const { d, events } = await s.driver();
        const invoked = run(d);
        const call = await s.call(0);
        const message = "the server's own words";
        call.resolve({ ok: false, error: { code: "unavailable", message, minted: true, reason } });
        const out = await invoked;
        assert.equal(errorOf(out).code, "unavailable");
        assert.equal(errorOf(out).message, REFUSED_TEXT[reason]);
        assert.deepEqual(eventsOf(events), [
          { kind: "start-failed", classification: "refused-" + reason, security: false },
        ]);
      },
    );
  }

  test("X4b5.11 an outcome of 40 MiB arrives intact", LIMIT, async (t) => {
    const s = await start(t);
    const { d } = await s.driver();
    const big = new Uint8Array(40 * MIB);
    for (let i = 0; i < big.length; i += 4_093) big[i] = (i / 4_093) % 251;
    const invoked = run(d, { deadlineMs: 30_000 });
    (await s.call(0)).resolve(ok(big));
    const out = await within("the outcome", invoked, 30_000);
    assert.ok(out.ok, errorOf(out).message);
    assert.equal(out.value.length, big.length);
    assert.equal(Buffer.compare(out.value, big), 0, "the bytes differ");
  });

  test("X4b5.12 the caller's signal ends the call on both sides", LIMIT, async (t) => {
    const s = await start(t);
    const { d } = await s.driver();
    const ac = new AbortController();
    const invoked = run(d, { signal: ac.signal });
    const call = await s.call(0);
    assert.equal(call.o.signal.aborted, false);
    ac.abort();
    assert.equal(errorOf(await within("the front", invoked)).code, "timeout");
    await aborted(call);
  });

  test("X4b5.12 a deadline of 300 ms ends the call on both sides", LIMIT, async (t) => {
    const s = await start(t);
    const { d } = await s.driver();
    const invoked = run(d, { deadlineMs: 300 });
    const call = await s.call(0);
    assert.equal(errorOf(await within("the front", invoked)).code, "timeout");
    await aborted(call);
  });

  test(
    "X4b5.13 a full server refuses, and a stranger's result reaches no call",
    LIMIT,
    async (t) => {
      const s = await start(t, { pool: { maxProcesses: 2, maxQueue: 1 }, maxConnections: 3 });
      const { d, events } = await s.driver();
      await idle(s);
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const imports = {
        object: {
          get: async (key: string) => {
            await gate;
            return { tag: "text", val: "mine-" + key };
          },
        },
      };
      const first = run(d, { imports });
      const a = await s.call(0);
      const second = run(d, { imports });
      const b = await s.call(1);
      // Both calls now have call id 1 outstanding.
      const repliedA = a.o.forwarding.forward("object", "get", ["a"]);
      const repliedB = b.o.forwarding.forward("object", "get", ["b"]);

      const stranger = s.raw();
      await stranger.frame(0);
      assert.equal(s.s.connections.open, 3);
      const full = await within("the refusal", run(d));
      assert.equal(errorOf(full).code, "unavailable");
      assert.equal(errorOf(full).message, SERVER_FULL);
      assert.deepEqual(eventsOf(events), [
        { kind: "start-failed", classification: "server-full", security: false },
      ]);

      const result = encodeResult(
        1,
        { k: "ok", v: { tag: "text", val: "stolen" } },
        "object",
        "get",
      );
      assert.equal(result.fellBack, null);
      stranger.write(maskedFrame(BINARY, result.bytes));
      await stranger.gone();
      await until("the breach", () => s.events.some((e) => e.kind === "protocol-breach"));
      await until("a free connection", () => s.s.connections.open === 2);

      const next = run(d);
      (await s.call(2)).resolve(ok(enc("third")));
      assert.deepEqual(resultOf(await next), ok(enc("third")));

      release();
      assert.deepEqual(plain(await repliedA), { k: "ok", v: { tag: "text", val: "mine-a" } });
      assert.deepEqual(plain(await repliedB), { k: "ok", v: { tag: "text", val: "mine-b" } });
      a.resolve(ok(enc("first")));
      b.resolve(ok(enc("second")));
      assert.deepEqual(resultOf(await first), ok(enc("first")));
      assert.deepEqual(resultOf(await second), ok(enc("second")));
      assert.equal(
        events.some((e) => e.kind === "backoff-entered"),
        false,
      );
    },
  );

  test("X4b5.14 close() refuses what has not started and finishes what runs", LIMIT, async (t) => {
    const s = await start(t);
    const { d } = await s.driver();
    await idle(s);
    const running = run(d);
    const a = await s.call(0);
    const waiting = run(d);
    const b = await s.call(1);
    b.queued = true;
    const jobless = s.raw();
    await jobless.frame(0);

    let over = false;
    const closing = s.s.close();
    assert.equal(s.s.close(), closing, "a second close() is the same promise");
    void closing.then(
      () => {
        over = true;
      },
      () => {},
    );
    const refused = await within("the queued call", waiting);
    assert.equal(errorOf(refused).code, "unavailable");
    assert.equal(errorOf(refused).message, REFUSED_TEXT.closed);
    jobless.write(maskedFrame(BINARY, JOB));
    await jobless.frame(1);
    assert.ok(refusedClosed(jobless), JSON.stringify(jobless.frames[1]?.k));
    assert.equal(over, false, "close() resolved with a call running");
    a.resolve(ok(enc("done")));
    assert.deepEqual(resultOf(await within("the running call", running)), ok(enc("done")));
    await within("close()", closing, 10_000);
    assert.equal(s.s.connections.open, 0);
    assert.equal(await connects(s.s.address as string), false, "a connect after close()");
    assert.equal(s.s.close(), closing);
  });

  test("X4b5.15 upgrades and jobs that race close() all end", LIMIT, async (t) => {
    const inner = fakePool();
    let atClose: number | undefined;
    const s = await start(t, {
      pool: {
        invoke: (...args) => inner.invoke(...args),
        close: () => {
          atClose = inner.calls.length;
          return inner.close();
        },
      },
    });
    const greeted = Array.from({ length: 10 }, () => s.raw());
    await Promise.all(greeted.map((c) => c.frame(0)));

    // One turn: ten jobs, ten upgrades and close().
    for (const c of greeted) c.write(maskedFrame(BINARY, JOB));
    const late = Array.from({ length: 10 }, () => s.raw());
    const closing = s.s.close();

    await within("close()", closing, 12_000);
    const after = inner.calls.length;
    for (const c of [...greeted, ...late]) {
      await until(
        "a 503, a refused closed or a closed socket",
        () =>
          c.state.closed ||
          c.state.ended ||
          refusedClosed(c) ||
          c.state.head?.startsWith("HTTP/1.1 503") === true,
      );
    }
    for (const c of late) assert.equal(c.frames.length, 0, "a late upgrade was served");
    assert.notEqual(atClose, undefined, "close() closed the pool");
    // A job that reached the pool after its close() got the pool's refusal, and its client read it.
    assert.equal(greeted.filter(refusedClosed).length, after - (atClose as number));
    assert.ok(
      inner.calls.every((c) => c.done),
      "a call was left running",
    );
    assert.equal(s.s.connections.open, 0);
    await new Promise((r) => setImmediate(r));
    assert.equal(inner.calls.length, after, "a pool call started after close() resolved");
  });

  test("X4b5.15 an upgrade that arrives while close() runs gets 503", LIMIT, async (t) => {
    // The real close() drops unfinished requests at once. Holding it leaves the listener taking upgrades, which only
    // the server's own refusal can then turn away.
    let letGo!: () => void;
    const held = new Promise<void>((r) => {
      letGo = r;
    });
    let asked = false;
    const s = await start(t, {
      listen: async (at, cap, onUpgrade) => {
        const l = await defaultServerDeps.listen(at, cap, onUpgrade);
        return {
          address: () => l.address(),
          close: async () => {
            asked = true;
            await held;
            await l.close();
          },
        };
      },
    });
    // Released here and not in t.after: the start's own hook waits for close() first.
    try {
      const closing = s.s.close();
      const c = s.raw();
      await c.answered();
      assert.ok(c.state.head?.startsWith("HTTP/1.1 503"), c.state.head);
      assert.equal(asked, true, "close() closed the listener");
      assert.equal(s.s.connections.open, 0);
      letGo();
      await within("close()", closing, 10_000);
    } finally {
      letGo();
    }
  });

  test("X4b5.16 a pool that fails to close is reported after the rest closed", LIMIT, async (t) => {
    const failure = new Error("the pool would not close");
    const s = await start(t, { pool: { close: () => Promise.reject(failure) } });
    const jobless = s.raw();
    await jobless.frame(0);
    await assert.rejects(within("close()", s.s.close(), 12_000), (e) => e === failure);
    assert.equal(s.s.connections.open, 0, "open when close() rejected");
    assert.equal(await connects(s.s.address as string), false, "the listener is closed");
    await jobless.gone();
  });

  test(
    "X4b5.17 loopback takes only its own Host, and the front reaches it by url",
    LIMIT,
    async (t) => {
      const s = await start(t, { loopback: true });
      const { port } = s.s.address as { host: string; port: number };
      const status = async (host: string) => {
        const c = s.raw({ Host: host });
        await c.answered();
        const head = c.state.head as string;
        c.destroy();
        return head.slice(9, 12);
      };
      assert.equal(await status("127.0.0.1:" + port), "101");
      assert.equal(await status("localhost:" + port), "403");
      assert.equal(await status("127.0.0.1"), "403");
      assert.equal(await status("restact-executor"), "403");

      // The binding form sends its own Host, which is not this server's.
      const breaches = () => s.events.filter((e) => e.kind === "protocol-breach").length;
      const before = breaches();
      await assert.rejects(
        createExternalDriver({
          binding: s.binding(),
          waitUntil: () => {},
          tenantKey: KEY,
          trustedLocalUsers: true,
        }),
        { code: "external-upgrade", message: /status 403/ },
      );
      await until("the server to report the Host", () => breaches() > before);

      // Only a forwarder that rewrites the Host gets the binding form in; the front still asks for the opt-in.
      const seam = s.binding();
      const rewriting = {
        fetch: (_url: string, init: Parameters<typeof seam.fetch>[1]) =>
          seam.fetch("http://127.0.0.1:" + port + "/restact-executor", init),
      };
      await assert.rejects(
        createExternalDriver({ binding: rewriting, waitUntil: () => {}, tenantKey: KEY }),
        {
          name: "ExternalExecutorRefusedError",
          code: "external-loopback",
        },
      );

      const d = await withFetch(s.binding().fetch, () =>
        createExternalDriver({
          url: "http://127.0.0.1:" + port,
          waitUntil: () => {},
          tenantKey: KEY,
          trustedLocalUsers: true,
        }),
      );
      t.after(() => d.close());
      const invoked = run(d);
      (await s.call(0)).resolve(ok(enc("over loopback")));
      assert.deepEqual(resultOf(await invoked), ok(enc("over loopback")));
    },
  );

  test("X4b5.18 close() reports the listener's failure before the pool's", LIMIT, async (t) => {
    const fromListener = new Error("the listener would not close");
    const s = await start(t, {
      pool: { close: () => Promise.reject(new Error("the pool would not close")) },
      listen: async (at, cap, onUpgrade) => {
        const l = await defaultServerDeps.listen(at, cap, onUpgrade);
        return {
          address: () => l.address(),
          close: async () => {
            await l.close();
            throw fromListener;
          },
        };
      },
    });
    await assert.rejects(within("close()", s.s.close(), 12_000), (e) => e === fromListener);
  });

  test("X4b5.19 close() does not resolve while the listener is closing", LIMIT, async (t) => {
    let letGo!: () => void;
    const held = new Promise<void>((r) => {
      letGo = r;
    });
    let reached!: () => void;
    const closedBelow = new Promise<void>((r) => {
      reached = r;
    });
    const s = await start(t, {
      listen: async (at, cap, onUpgrade) => {
        const l = await defaultServerDeps.listen(at, cap, onUpgrade);
        return {
          address: () => l.address(),
          close: async () => {
            await l.close();
            reached();
            await held;
          },
        };
      },
    });
    // Released here and not in t.after: the start's own hook waits for close() first.
    try {
      let over = false;
      const closing = s.s.close().then(() => {
        over = true;
      });
      await within("the listener's close", closedBelow);
      // The pool and the connections have nothing left, so two turns are enough for a close() that does not wait.
      for (let i = 0; i < 2; i++) await new Promise((r) => setImmediate(r));
      assert.equal(over, false, "close() resolved with the listener still closing");
      letGo();
      await within("close()", closing, 10_000);
    } finally {
      letGo();
    }
  });

  test("X4b5.20 a held event has arrived when close() resolves", LIMIT, async (t) => {
    const s = await start(t);
    for (let i = 0; i < 2; i++) {
      const c = s.raw({ Origin: "http://elsewhere" });
      await c.answered();
    }
    // One event of a kind goes out at once; the next within the second is held.
    assert.equal(s.events.length, 1);
    await within("close()", s.s.close(), 10_000);
    assert.equal(s.events.length, 2);
  });

  test("X4b5.21 a job past maxBufferedBytes is refused queue-full", LIMIT, async (t) => {
    const s = await start(t, { maxBufferedBytes: 16 * MIB });
    const { d } = await s.driver();
    const input = new Uint8Array(16 * MIB);
    const refused = await within(
      "the refusal",
      d.invoke("source", input, { deadlineMs: 20_000 }),
      10_000,
    );
    assert.equal(errorOf(refused).code, "unavailable");
    assert.equal(errorOf(refused).message, REFUSED_TEXT["queue-full"]);
    assert.equal(s.pool.calls.length, 0, "the job reached the pool");
  });

  test(
    "X4b5.22 a burst of twice maxConnections upgrades takes exactly maxConnections",
    LIMIT,
    async (t) => {
      const MAX = 4;
      const openAfter: number[] = [];
      let server: ExecutorServer | undefined;
      const s = await start(t, {
        pool: { maxProcesses: MAX, maxQueue: 0 },
        maxConnections: MAX,
        // Reads open in the upgrade's own turn, so a peak between two polls is not missed.
        listen: (at, cap, onUpgrade) =>
          defaultServerDeps.listen(at, cap, (req, socket, head) => {
            onUpgrade(req, socket, head);
            openAfter.push(server?.connections.open ?? -1);
          }),
      });
      server = s.s;

      const burst = Array.from({ length: 2 * MAX }, () => s.raw());
      await Promise.all(burst.map((c) => c.answered()));
      const status = (c: RawClient) => c.state.head?.slice(9, 12);
      const taken = burst.filter((c) => status(c) === "101");
      assert.equal(taken.length, MAX);
      assert.equal(burst.filter((c) => status(c) === "503").length, MAX);
      assert.equal(openAfter.length, 2 * MAX, "the upgrades did not pass the wrapper");
      assert.equal(Math.max(...openAfter), MAX);
      assert.equal(s.s.connections.open, MAX);
      assert.equal(s.s.connections.refused, MAX);
      assert.ok(s.events.some((e) => e.classification === "server-full"));

      (taken[0] as RawClient).destroy();
      await until("a place to free", () => s.s.connections.open === MAX - 1);
      const next = s.raw();
      await next.answered();
      assert.equal(status(next), "101");
      assert.equal(s.s.connections.open, MAX);
      assert.equal(Math.max(...openAfter), MAX);
    },
  );

  test(
    "X4b5.23 a result past maxBufferedBytes ends only its own front's call",
    LIMIT,
    async (t) => {
      const s = await start(t, { maxBufferedBytes: 16 * MIB });
      const other = await s.driver();
      const { d, events } = await s.driver();
      await idle(s);
      let served = 0;
      const big = "x".repeat(17 * MIB);
      const kept = run(other.d, {
        imports: { object: { get: (key: string) => ({ tag: "text", val: "value of " + key }) } },
      });
      const a = await s.call(0);
      const lost = run(d, {
        imports: {
          object: {
            get: () => {
              served++;
              return { tag: "text", val: big };
            },
          },
        },
      });
      const b = await s.call(1);

      const reply = await within(
        "the big result",
        b.o.forwarding.forward("object", "get", ["big"]),
        10_000,
      );
      assert.deepEqual(plain(reply), { k: "host" });
      await aborted(b);
      const outcome = await within("the front's outcome", lost, 10_000);
      assert.equal(errorOf(outcome).code, "host-error");
      assert.equal(served, 1, "the result frame was to be sent once");
      assert.deepEqual(eventsOf(events), [
        { kind: "executor-lost", classification: "import-served", security: false },
      ]);
      assert.deepEqual(eventsOf(s.events), [
        { kind: "executor-lost", classification: "buffer-full", security: false },
      ]);

      assert.equal(a.o.signal.aborted, false);
      const got = await within("the other import", a.o.forwarding.forward("object", "get", ["k"]));
      assert.deepEqual(plain(got), { k: "ok", v: { tag: "text", val: "value of k" } });
      a.resolve(ok(enc("kept")));
      assert.deepEqual(resultOf(await kept), ok(enc("kept")));
      assert.deepEqual(eventsOf(other.events), []);
      assert.equal(s.pool.calls.length, 2);
    },
  );
});
