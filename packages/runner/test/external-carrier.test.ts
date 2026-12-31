// ADR 0042 slice X2b: the carrier (src/external/carrier.ts). The upgrade is bounded, never follows a redirect and never
// rejects; the socket's messages are cut to 1 MiB on the way out and classified on the way in.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FakeSocket,
  type FetchCall,
  fakeBinding,
  hangs,
  hangsDeaf,
  statusOnly,
  upgraded,
} from "./external-helpers.ts";
import { FakeClock, flush } from "./scheduler-helpers.ts";

type Clock = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
};
type Result =
  | { k: "socket"; socket: FakeSocket }
  | { k: "server-full" }
  | { k: "failed"; why: string; status?: number; message?: string; reference?: string }
  | { k: "deadline" };
type Event = { k: "bytes"; bytes: Uint8Array } | { k: "breach"; why: string } | { k: "end" };
type Carrier = { send(b: Uint8Array): boolean; close(): void; readonly closed: boolean };
type Mod = {
  UPGRADE_URL: string;
  BOUND_MS: number;
  bindingUpgrade(b: unknown): unknown;
  urlUpgrade(url: string, fetchFn: unknown): unknown;
  upgrade(
    open: unknown,
    o: { deadlineAt: number; signal?: AbortSignal; clock: Clock },
  ): Promise<Result>;
  wireSocket(s: FakeSocket, on: (e: Event) => void): Carrier;
};

// A variable specifier: a literal path would fail typecheck while the module is absent, and the load failure names the file.
async function load(): Promise<Mod> {
  const path = "../src/external/carrier.ts";
  try {
    return (await import(path)) as Mod;
  } catch (e) {
    assert.fail("src/external/carrier.ts must exist and load: " + (e as Error).message);
  }
}

const first = (b: { calls: FetchCall[] }): FetchCall => b.calls[0] as FetchCall;

const acceptedSocket = (): FakeSocket => {
  const s = new FakeSocket();
  s.accept();
  return s;
};

async function run(
  answer: Parameters<typeof fakeBinding>[0],
  o: { deadlineMs?: number; signal?: AbortSignal } = {},
) {
  const m = await load();
  const clock = new FakeClock();
  const binding = fakeBinding(answer);
  const result = m.upgrade(m.bindingUpgrade(binding), {
    deadlineAt: clock.now() + (o.deadlineMs ?? 60_000),
    signal: o.signal,
    clock,
  });
  return { m, clock, binding, result };
}

test("X2b.01 the binding is called once with the fixed URL and exactly three init keys", async () => {
  const { m, binding, result } = await run(() => upgraded(new FakeSocket()));
  await result;
  assert.equal(binding.calls.length, 1, "the intercepted fetch must have fired exactly once");
  const { url, init } = first(binding);
  assert.equal(url, m.UPGRADE_URL);
  assert.equal(m.UPGRADE_URL, "http://restact-executor/restact-executor");
  assert.deepEqual(Object.keys(init).sort(), ["headers", "redirect", "signal"]);
  assert.deepEqual(init.headers, { Upgrade: "websocket" });
  assert.equal(init.redirect, "manual");
  assert.ok(init.signal instanceof AbortSignal);
});

test("X2b.02 a 101 with a webSocket is accepted with an arraybuffer binaryType", async () => {
  const socket = new FakeSocket();
  const { result } = await run(() => upgraded(socket));
  const r = await result;
  assert.equal(r.k, "socket");
  assert.equal(socket.acceptCalls, 1);
  assert.equal(socket.binaryType, "arraybuffer");
});

test("X2b.03 a 101 without a socket, or naming an extension or subprotocol, is a failed connect", async () => {
  const noSocket = await (await run(() => ({ status: 101, headers: new Headers() }))).result;
  assert.deepEqual([noSocket.k, (noSocket as { why?: string }).why], ["failed", "no-socket"]);
  for (const h of [
    { "Sec-WebSocket-Extensions": "permessage-deflate" },
    { "Sec-WebSocket-Protocol": "x" },
  ] as Record<string, string>[]) {
    const socket = new FakeSocket();
    const r = await (await run(() => upgraded(socket, h))).result;
    assert.deepEqual(
      [r.k, (r as { why?: string }).why],
      ["failed", "extension"],
      JSON.stringify(h),
    );
    assert.equal(socket.acceptCalls, 1, "workerd only closes an accepted socket");
    assert.deepEqual(
      socket.closes.map((c) => c.code),
      [1000],
    );
  }
});

test("X2b.04 a 3xx or 404 is a failed status and is never followed; a 503 is server-full", async () => {
  for (const status of [302, 301, 404]) {
    const { binding, result } = await run(() => statusOnly(status));
    const r = await result;
    assert.deepEqual([r.k, (r as { why?: string }).why], ["failed", "status"]);
    assert.equal((r as { status?: number }).status, status);
    assert.equal(binding.calls.length, 1, "a redirect must not be followed");
  }
  assert.deepEqual(await (await run(() => statusOnly(503))).result, { k: "server-full" });
});

test("X2b.05 a rejection carries its message, a reference id, and a message cut to 256 bytes", async () => {
  const plain = await (await run(() => Promise.reject(new Error("Network connection lost."))))
    .result;
  assert.equal(plain.k, "failed");
  assert.equal((plain as { why?: string }).why, "rejected");
  assert.equal((plain as { message?: string }).message, "Network connection lost.");

  const ref = await (
    await run(() => Promise.reject(new Error("Worker threw; reference = 0123abcd")))
  ).result;
  assert.equal((ref as { reference?: string }).reference, "0123abcd");

  const long = await (await run(() => Promise.reject(new Error("a".repeat(600))))).result;
  const msg = (long as { message?: string }).message ?? "";
  assert.equal(Buffer.byteLength(msg), 256);

  // A 3-byte character covers bytes 255 to 257, so the cut falls inside it and must drop the whole character.
  const euro = await (await run(() => Promise.reject(new Error("a".repeat(255) + "€ tail"))))
    .result;
  assert.equal((euro as { message?: string }).message, "a".repeat(255));
});

test("X2b.06 an upgrade that never answers fails at the 5 s bound and aborts the binding's signal", async () => {
  for (const answer of [hangs, hangsDeaf]) {
    const { m, clock, binding, result } = await run(answer);
    assert.equal(m.BOUND_MS, 5_000);
    await clock.advance(4_999);
    assert.equal(
      first(binding).init.signal && (first(binding).init.signal as AbortSignal).aborted,
      false,
    );
    await clock.advance(1);
    const r = await result;
    assert.deepEqual([r.k, (r as { why?: string }).why], ["failed", "bound"]);
    assert.equal((first(binding).init.signal as AbortSignal).aborted, true);
  }
});

test("X2b.07 the call's own deadline or signal before an answer is a deadline result", async () => {
  const a = await run(hangs, { deadlineMs: 2_000 });
  await a.clock.advance(2_000);
  assert.deepEqual(await a.result, { k: "deadline" });
  assert.equal((first(a.binding).init.signal as AbortSignal).aborted, true);

  const ac = new AbortController();
  const b = await run(hangs, { signal: ac.signal });
  await b.clock.advance(100);
  ac.abort();
  assert.deepEqual(await b.result, { k: "deadline" });
  assert.equal((first(b.binding).init.signal as AbortSignal).aborted, true);
});

test("X2b.08 a socket that arrives after the result is accepted and closed with 1000", async () => {
  const socket = new FakeSocket();
  let release: (v: unknown) => void = () => {};
  const { clock, result } = await run(() => new Promise((r) => (release = r)));
  await clock.advance(5_000);
  assert.equal((await result).k, "failed");
  release(upgraded(socket));
  await flush();
  assert.equal(socket.acceptCalls, 1);
  assert.deepEqual(
    socket.closes.map((c) => c.code),
    [1000],
  );
});

test("X2b.09 messages arrive in order, a text message is a breach, a close is one end, and close() silences it", async () => {
  const m = await load();
  const socket = acceptedSocket();
  const seen: Event[] = [];
  m.wireSocket(socket, (e) => seen.push(e));
  await socket.message(Uint8Array.of(1));
  await socket.message(Uint8Array.of(2, 2));
  await socket.message(Uint8Array.of(3, 3, 3));
  assert.deepEqual(
    seen.map((e) => (e.k === "bytes" ? [...e.bytes] : e.k)),
    [[1], [2, 2], [3, 3, 3]],
  );
  await socket.message("text");
  assert.deepEqual(seen.at(-1), { k: "breach", why: "text-message" });
  await socket.remoteClose();
  assert.equal(seen.filter((e) => e.k === "end").length, 1);
  const n = seen.length;
  await socket.message(Uint8Array.of(9));
  await socket.remoteClose();
  assert.equal(seen.length, n, "nothing is delivered after the end");

  const s2 = acceptedSocket();
  const seen2: Event[] = [];
  const c2 = m.wireSocket(s2, (e) => seen2.push(e));
  c2.close();
  assert.equal(c2.closed, true);
  await s2.message(Uint8Array.of(1));
  await s2.remoteClose();
  assert.deepEqual(seen2, [], "nothing is delivered after close()");
});

test("X2b.09b an error event then a close gives exactly one end", async () => {
  const m = await load();
  const socket = acceptedSocket();
  const seen: Event[] = [];
  m.wireSocket(socket, (e) => seen.push(e));
  await socket.deliver("error");
  await socket.remoteClose();
  assert.equal(seen.filter((e) => e.k === "end").length, 1);
});

test("X2b.10 send cuts at 1 MiB, and a throwing socket makes send return false", async () => {
  const m = await load();
  const socket = acceptedSocket();
  const carrier = m.wireSocket(socket, () => {});
  assert.equal(carrier.send(new Uint8Array(2_621_440)), true);
  assert.deepEqual(
    socket.sent.map((b) => b.length),
    [1_048_576, 1_048_576, 524_288],
  );

  const bad = acceptedSocket();
  bad.sendThrows = true;
  assert.equal(m.wireSocket(bad, () => {}).send(Uint8Array.of(1)), false);
});

test("X2b.11 close() twice closes the socket once, with code 1000", async () => {
  const m = await load();
  const socket = acceptedSocket();
  const carrier = m.wireSocket(socket, () => {});
  carrier.close();
  carrier.close();
  assert.deepEqual(
    socket.closes.map((c) => c.code),
    [1000],
  );
});

test("X2b.12 a hostile or broken binding gives failed and never a rejection", async () => {
  const throwingStatus = {
    get status(): number {
      throw new Error("status getter");
    },
    headers: new Headers(),
  };
  const badBinaryType = new FakeSocket();
  Object.defineProperty(badBinaryType, "binaryType", {
    get: () => "blob",
    set() {
      throw new Error("binaryType setter");
    },
  });
  const badAccept = new FakeSocket();
  badAccept.acceptThrows = true;
  const cases: [string, () => unknown][] = [
    [
      "fetch throws synchronously",
      () => {
        throw new Error("sync");
      },
    ],
    ["resolves 42", () => Promise.resolve(42)],
    ["resolves null", () => Promise.resolve(null)],
    ["resolves {}", () => Promise.resolve({})],
    ["status getter throws", () => Promise.resolve(throwingStatus)],
    ["accept() throws", () => upgraded(badAccept)],
    ["binaryType setter throws", () => upgraded(badBinaryType)],
  ];
  for (const [name, answer] of cases) {
    const { result } = await run(answer);
    const r = await result.then(
      (v) => v,
      (e) => assert.fail(name + ": upgrade rejected: " + e),
    );
    assert.equal(r.k, "failed", name);
  }
  assert.deepEqual(
    badBinaryType.closes.map((c) => c.code),
    [1000],
    "a socket whose binaryType cannot be set is closed",
  );
});

test("X2b.13 a 101 whose headers cannot be read fails closed and closes the socket it holds", async () => {
  const hostile: [string, unknown][] = [
    [
      "headers.get throws",
      {
        get() {
          throw new Error("get");
        },
      },
    ],
    ["no headers", undefined],
    ["get is not callable", { get: 1 }],
  ];
  for (const [name, headers] of hostile) {
    const socket = new FakeSocket();
    const { result } = await run(() => ({ status: 101, webSocket: socket, headers }));
    const r = await result;
    assert.equal(r.k, "failed", name);
    assert.equal(socket.acceptCalls, 1, name);
    assert.deepEqual(
      socket.closes.map((c) => c.code),
      [1000],
      name,
    );
  }
});

test("X3d.03 urlUpgrade calls the fetch once with the fixed path and X2b.01's init; a 302 is a failed status", async () => {
  const m = await load();
  assert.equal(typeof m.urlUpgrade, "function", "urlUpgrade must be exported from carrier.ts");
  const clock = new FakeClock();
  const ok = fakeBinding(() => upgraded(new FakeSocket()));
  await m.upgrade(m.urlUpgrade("http://127.0.0.1:8787/", ok.fetch), {
    deadlineAt: clock.now() + 60_000,
    clock,
  });
  assert.equal(ok.calls.length, 1, "the intercepted fetch must have fired exactly once");
  const { url, init } = first(ok);
  assert.equal(url, "http://127.0.0.1:8787/restact-executor");
  assert.deepEqual(Object.keys(init).sort(), ["headers", "redirect", "signal"]);
  assert.deepEqual(init.headers, { Upgrade: "websocket" });
  assert.equal(init.redirect, "manual");
  assert.ok(init.signal instanceof AbortSignal);

  const redirect = fakeBinding(() => statusOnly(302));
  const r = await m.upgrade(m.urlUpgrade("http://127.0.0.1:8787/", redirect.fetch), {
    deadlineAt: clock.now() + 60_000,
    clock,
  });
  assert.deepEqual([r.k, (r as { why?: string }).why], ["failed", "status"]);
  assert.equal((r as { status?: number }).status, 302);
  assert.equal(redirect.calls.length, 1, "a redirect must not be followed");
});
