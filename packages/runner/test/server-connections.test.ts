// ADR 0042 slice X4b: the upgrade path, the connections and the listener, over real sockets with a fake pool
// (src/node/external/connections.ts and listen.ts). The client is hostile. Time bounds are real time.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import assert from "node:assert/strict";
import { request } from "node:http";
import { Duplex } from "node:stream";
import { describe, type TestContext, test } from "node:test";
import type { PendingEvent } from "../src/events.ts";
import { createConnections } from "../src/node/external/connections.ts";
import { LISTENER } from "../src/node/external/listen.ts";
import { refusalBytes } from "../src/node/external/upgrade.ts";
import type { WsServerClass } from "../src/node/external/ws.ts";
import { encodeResult } from "../src/process/frames.ts";
import {
  type At,
  doneOf,
  fakePool,
  HELLO_FRAME,
  jobFrame,
  maskedFrame,
  type PoolCall,
  type RawClient,
  type Rig,
  rig,
  until,
  upgradeText,
  within,
} from "./external-server-helpers.ts";
import { cat, plain } from "./process-helpers.ts";
import { FakeClock, flush } from "./scheduler-helpers.ts";

const SKIP =
  process.platform !== "linux"
    ? "the socket checks run on Linux"
    : process.env.XDG_RUNTIME_DIR === undefined || process.env.XDG_RUNTIME_DIR === ""
      ? "XDG_RUNTIME_DIR is unset; sockets never go under /tmp"
      : false;
const LIMIT = { timeout: 30_000 };

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const TEXT = 1;
const BINARY = 2;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const JOB = jobFrame({ k: "invoke", source: "src", input: enc("in"), ms: 20_000 });
const ok = (value: unknown) => ({ ok: true as const, value });
const EIGHT_MIB = () => ok(new Uint8Array(8 * 1_048_576));

const eventsOf = (r: Rig) =>
  r.events.map((e) => ({ kind: e.kind, classification: e.classification, security: e.security }));
const breach = (classification: string) => ({
  kind: "protocol-breach",
  classification,
  security: true,
});
const serverFull = { kind: "start-failed", classification: "server-full", security: false };
const jobWait = { kind: "start-failed", classification: "job-wait", security: false };

const head = (c: RawClient): string => c.state.head ?? "";
// A raw client that has sent its upgrade, and `after` in the same write.
function upgrade(r: Rig, headers: Record<string, string> = {}, after?: Uint8Array): RawClient {
  const c = r.raw();
  const text = enc(upgradeText({ Host: r.host, ...headers }));
  c.write(after ? cat(text, after) : text);
  return c;
}
// An upgraded client that has read the hello.
async function greeted(r: Rig): Promise<RawClient> {
  const c = upgrade(r);
  await c.frame(0);
  assert.ok(head(c).startsWith("HTTP/1.1 101"), head(c));
  return c;
}
const sendJob = (c: RawClient, job = JOB) => c.write(maskedFrame(BINARY, job));
// refusalBytes as the bytes a client receives.
const refusal = (status: 403 | 404 | 503) => {
  const s: string | Uint8Array = refusalBytes(status);
  return plain(typeof s === "string" ? new TextEncoder().encode(s) : s);
};
const drained = (r: Rig) => within("open to return to 0", r.conns.drained(), 10_000);
const aborted = (call: PoolCall) => until("the call to abort", () => call.o.signal.aborted, 1_000);
// An exception a socket handler lets out would end the process.
function watchUncaught(t: TestContext): unknown[] {
  const seen: unknown[] = [];
  const note = (e: unknown) => void seen.push(e);
  process.on("uncaughtExceptionMonitor", note);
  t.after(() => void process.off("uncaughtExceptionMonitor", note));
  return seen;
}

describe("X4b4 the upgrade and the connections (live)", { skip: SKIP }, () => {
  test(
    "X4b4.04 a ws client gets 101 with no extension and no subprotocol, then the hello",
    LIMIT,
    async (t) => {
      const r = await rig(t);
      // Offered as headers: the ws client refuses a reply without a subprotocol when its own argument asked for one.
      const c = r.ws({ "Sec-WebSocket-Protocol": "a, b" });
      await c.frame(0);
      const res = c.state.upgrade;
      assert.ok(res, "the upgrade response was seen");
      assert.equal(res.statusCode, 101);
      // What the client offered, so the two absences below mean the server turned it down.
      const offer = r.seen.offers[0];
      assert.match(String(offer?.["sec-websocket-extensions"]), /permessage-deflate/);
      assert.equal(offer?.["sec-websocket-protocol"], "a, b");
      assert.equal(res.headers["sec-websocket-extensions"], undefined);
      assert.equal(res.headers["sec-websocket-protocol"], undefined);
      assert.deepEqual(plain(c.messages[0]), plain(HELLO_FRAME));
      assert.equal(r.seen.handleUpgrade, 1, "the upgrade went through ws");
      assert.equal(r.conns.counts.open, 1);
      c.close();
      await drained(r);
      assert.equal(r.conns.counts.open, 0);
      assert.equal(r.conns.counts.refused, 0);
      assert.deepEqual(r.events, []);
    },
  );

  for (const loopback of [false, true]) {
    test(
      "X4b4.05 on " +
        (loopback ? "loopback" : "a Unix socket") +
        ", a browser's upgrade or a wrong Host is a 403",
      LIMIT,
      async (t) => {
        const r = await rig(t, { loopback });
        const wrong = "attacker.example:" + (r.host.split(":")[1] ?? "8080");
        const cases: [Record<string, string>, string][] = [
          [{ Origin: "https://example.com" }, "origin"],
          [{ Origin: "null" }, "origin"],
          [{ "Sec-Fetch-Mode": "websocket" }, "origin"],
          [{ Host: wrong }, "host"],
        ];
        for (const [i, [headers, why]] of cases.entries()) {
          const c = upgrade(r, headers);
          await c.gone(1_000);
          assert.deepEqual(plain(c.state.received), refusal(403));
          // The client has kept its half open. A write fails only once the server has destroyed the socket.
          const poke = setInterval(() => c.write("x"), 10);
          try {
            await until("the server's socket to be destroyed", () => c.state.closed, 1_000);
          } finally {
            clearInterval(poke);
          }
          assert.equal(r.conns.counts.refused, i + 1);
          assert.equal(r.conns.counts.open, 0);
          assert.deepEqual(eventsOf(r).slice(i), [breach(why)]);
        }
        assert.equal(r.seen.onUpgrade, 4);
        assert.equal(r.seen.handleUpgrade, 0, "a refusal reached ws");
      },
    );
  }

  test(
    "X4b4.06 past maxConnections an upgrade is a 503, and a freed place is taken",
    LIMIT,
    async (t) => {
      const r = await rig(t, { maxConnections: 2 });
      const a = await greeted(r);
      await greeted(r);
      const third = upgrade(r);
      await third.gone();
      assert.deepEqual(plain(third.state.received), refusal(503));
      assert.deepEqual(eventsOf(r), [serverFull]);
      assert.equal(r.conns.counts.open, 2);
      assert.equal(r.conns.counts.refused, 1);
      assert.equal(r.seen.handleUpgrade, 2);
      a.write(maskedFrame(8, Uint8Array.of(3, 232)));
      await until("a place to free", () => r.conns.counts.open === 1);
      await greeted(r);
      assert.equal(r.conns.counts.open, 2);
    },
  );

  test("X4b4.06 of four upgrades at once, two are taken", LIMIT, async (t) => {
    const r = await rig(t, { maxConnections: 2 });
    const all = [0, 1, 2, 3].map(() => upgrade(r));
    await Promise.all(all.map((c) => c.answered()));
    const codes = all.map((c) => head(c).slice(9, 12)).sort();
    assert.deepEqual(codes, ["101", "101", "503", "503"]);
    assert.equal(r.conns.counts.open, 2);
    assert.equal(r.conns.counts.refused, 2);
  });

  test("X4b4.07 a job sent in the upgrade's own write runs, after the hello", LIMIT, async (t) => {
    const r = await rig(t);
    const c = upgrade(r, {}, maskedFrame(BINARY, JOB));
    const call = await r.call();
    assert.equal(call.kind, "invoke");
    call.resolve(ok(enc("out")));
    await c.frame(1);
    assert.equal(c.frames[0]?.k, "hello");
    assert.equal(doneOf(c.frames[1]).ok, true);
    assert.deepEqual(r.events, []);
  });

  test(
    "X4b4.07 a text frame sent in the upgrade's own write closes after the hello",
    LIMIT,
    async (t) => {
      const r = await rig(t);
      const c = upgrade(r, {}, maskedFrame(TEXT, enc("hi")));
      await c.gone();
      assert.equal(c.frames[0]?.k, "hello");
      assert.equal(c.frames.length, 1);
      await drained(r);
      assert.deepEqual(eventsOf(r), [breach("text-message")]);
      assert.equal(r.pool.calls.length, 0);
    },
  );

  test(
    "X4b4.08 a silent connection and a half request are closed after 4.5 s to 8 s",
    LIMIT,
    async (t) => {
      assert.deepEqual(LISTENER, {
        headersTimeout: 5_000,
        requestTimeout: 5_000,
        connectionsCheckingInterval: 1_000,
        maxHeaderSize: 16_384,
      });
      const r = await rig(t);
      const t0 = performance.now();
      const silent = r.raw();
      const half = r.raw();
      half.write("GET /restact-executor HTTP/1.1\r\nHost: re");
      const elapsed = async (c: RawClient) => {
        await c.gone(10_000);
        return performance.now() - t0;
      };
      for (const ms of await Promise.all([elapsed(silent), elapsed(half)])) {
        assert.ok(ms >= 4_500 && ms <= 8_000, "closed after " + ms + " ms");
      }
      assert.equal(r.conns.counts.open, 0);
    },
  );

  test("X4b4.08 a head over 16,384 bytes is answered 431 and closed", LIMIT, async (t) => {
    const r = await rig(t);
    const c = r.raw();
    c.write("GET /restact-executor HTTP/1.1\r\nX-Fill: " + "a".repeat(17_000) + "\r\n\r\n");
    await c.gone();
    assert.ok(head(c).startsWith("HTTP/1.1 431"), head(c));
    assert.equal(r.seen.onUpgrade, 0);
  });

  test(
    "X4b4.09 a job that is not whole 5 s after the hello ends the connection",
    LIMIT,
    async (t) => {
      const r = await rig(t);
      // Taken before the upgrade is written, so it is no later than the server's own start of the wait.
      const t0 = performance.now();
      const idle = await greeted(r);
      const slow = await greeted(r);
      const frame = maskedFrame(BINARY, JOB);
      const start = frame.length - JOB.length;
      slow.write(frame.subarray(0, start + 1));
      let at = start + 1;
      const drip = setInterval(() => slow.write(frame.subarray(at, ++at)), 1_000);
      t.after(() => clearInterval(drip));
      const elapsed = async (c: RawClient) => {
        await c.gone(9_000);
        return performance.now() - t0;
      };
      const times = await Promise.all([elapsed(idle), elapsed(slow)]);
      clearInterval(drip);
      for (const ms of times) {
        // A timer may fire a few ms early against this clock.
        assert.ok(ms >= 4_990 && ms <= 7_000, "closed after " + ms + " ms");
      }
      await drained(r);
      assert.deepEqual(eventsOf(r), [jobWait, jobWait]);
      assert.equal(r.conns.counts.open, 0);
      assert.equal(r.pool.calls.length, 0);
    },
  );

  test("X4b4.10 one client's breaches leave another client's call alone", LIMIT, async (t) => {
    const r = await rig(t);
    const a = r.ws();
    await a.frame(0);
    a.send(JOB);
    const pending = await r.call();

    const unmasked = Uint8Array.of(0x80 | BINARY, 1, 0);
    const result = encodeResult(1, { k: "ok", v: [] }, "identity", "roles").bytes;
    const attacks: [string, (c: RawClient) => void][] = [
      ["text-message", (c) => c.write(maskedFrame(TEXT, enc("hi")))],
      ["message-too-large", (c) => c.write(maskedFrame(BINARY, new Uint8Array(1_048_577)))],
      ["bad-message", (c) => c.write(unmasked)],
      [
        "bad-frame-type",
        (c) => {
          sendJob(c);
          sendJob(c);
        },
      ],
      ["bad-frame-type", (c) => c.write(maskedFrame(BINARY, result))],
    ];
    for (const [i, [why, attack]] of attacks.entries()) {
      const b = await greeted(r);
      attack(b);
      await b.gone();
      await until("breach " + i, () => r.events.length > i);
      assert.deepEqual(eventsOf(r).slice(i), [breach(why)]);
    }
    await until("only the first client to stay open", () => r.conns.counts.open === 1);
    assert.equal(pending.o.signal.aborted, false);
    pending.resolve(ok(enc("out")));
    await a.frame(1);
    assert.equal(doneOf(a.frames[1]).ok, true);
  });

  test("X4b4.11 a bad Sec-WebSocket-Key is ws's own 400 and is not counted", LIMIT, async (t) => {
    const r = await rig(t);
    const c = upgrade(r, { "Sec-WebSocket-Key": "bad" });
    await c.gone();
    assert.ok(head(c).startsWith("HTTP/1.1 400"), head(c));
    assert.equal(r.seen.handleUpgrade, 1, "ws judged it");
    assert.equal(r.conns.counts.open, 0);
    assert.equal(r.conns.counts.refused, 0);
    assert.deepEqual(r.events, []);
  });

  for (const state of ["before open()", "after shut()"] as const) {
    test(
      "X4b4.12 " + state + " an upgrade on an accepted connection is a 503",
      LIMIT,
      async (t) => {
        const r = await rig(t, { open: state === "after shut()" });
        const c = r.raw();
        await new Promise<void>((res) => c.socket.once("connect", () => res()));
        if (state === "after shut()") r.conns.shut();
        c.write(upgradeText({ Host: r.host }));
        await c.gone();
        assert.deepEqual(plain(c.state.received), refusal(503));
        assert.equal(r.seen.onUpgrade, 1);
        assert.equal(r.seen.handleUpgrade, 0);
        assert.equal(r.conns.counts.open, 0);
        assert.equal(r.conns.counts.refused, 1);
        assert.deepEqual(r.events, []);

        const elsewhere = r.raw();
        elsewhere.write(upgradeText({ Host: r.host }, "GET /x HTTP/1.1"));
        await elsewhere.gone();
        assert.deepEqual(plain(elsewhere.state.received), refusal(404));
        const page = upgrade(r, { Origin: "https://example.com" });
        await page.gone();
        // Before open() the expected Host may not be known, so nothing but a 404 is judged.
        const status = state === "before open()" ? 503 : 403;
        assert.deepEqual(plain(page.state.received), refusal(status));
      },
    );
  }

  test("X4b4.13 a client that leaves at any phase frees its place", LIMIT, async (t) => {
    const uncaught = watchUncaught(t);
    const r = await rig(t);
    const gone = async (c: RawClient) => {
      c.destroy();
      await until("open to return to 0", () => r.conns.counts.open === 0);
    };

    // Right after the request: the server still has the request to read.
    const early = r.raw();
    early.socket.write(upgradeText({ Host: r.host }), () => early.destroy());
    await until("the upgrade to arrive", () => r.seen.onUpgrade === 1);
    await until("open to return to 0", () => r.conns.counts.open === 0);

    await gone(await greeted(r));

    const half = await greeted(r);
    const frame = maskedFrame(BINARY, JOB);
    half.write(frame.subarray(0, frame.length >> 1));
    await gone(half);
    assert.equal(r.pool.calls.length, 0);

    const pending = await greeted(r);
    sendJob(pending);
    const first = await r.call(0);
    await gone(pending);
    await aborted(first);

    const asked = await greeted(r);
    sendJob(asked);
    const second = await r.call(1);
    const reply = second.o.forwarding.forward("identity", "roles", []);
    await asked.frame(1);
    await gone(asked);
    assert.deepEqual(await within("the forwarded call's answer", reply), { k: "host" });
    await aborted(second);

    const reading = await greeted(r);
    sendJob(reading);
    const third = await r.call(2);
    reading.socket.pause();
    third.resolve(EIGHT_MIB());
    await new Promise((res) => setImmediate(res));
    await gone(reading);

    assert.deepEqual(uncaught, []);
  });

  test(
    "X4b4.14 a client that does not read its outcome is closed 5 s to 7 s after done",
    LIMIT,
    async (t) => {
      const r = await rig(t);
      const stuck = await greeted(r);
      sendJob(stuck);
      const first = await r.call(0);
      const other = await greeted(r);
      sendJob(other);
      const second = await r.call(1);
      stuck.socket.pause();
      const t0 = performance.now();
      first.resolve(EIGHT_MIB());
      second.resolve(ok(enc("out")));
      await other.frame(1, 4_000);
      assert.equal(doneOf(other.frames[1]).ok, true);
      await until("open to return to 0", () => r.conns.counts.open === 0, 9_000);
      const ms = performance.now() - t0;
      assert.ok(ms >= 4_990 && ms <= 7_000, "closed after " + ms + " ms");
    },
  );

  test("X4b4.15 a throwing ws or pool costs one connection and no other", LIMIT, async (t) => {
    const uncaught = watchUncaught(t);
    let throws = 0;
    let invokes = 0;
    const r = await rig(t, {
      WebSocketServer: (Real) =>
        class {
          #real: InstanceType<WsServerClass>;
          constructor(o: ConstructorParameters<WsServerClass>[0]) {
            this.#real = new Real(o);
          }
          handleUpgrade(...a: Parameters<InstanceType<WsServerClass>["handleUpgrade"]>): void {
            if (throws++ === 0) throw new Error("handleUpgrade failed");
            this.#real.handleUpgrade(...a);
          }
        },
      pool: {
        invoke: () => {
          invokes++;
          throw new Error("invoke failed");
        },
      },
    });
    const first = upgrade(r);
    await first.gone();
    assert.equal(first.state.received.length, 0, "the socket is destroyed with no answer");
    assert.equal(r.conns.counts.open, 0);

    const second = await greeted(r);
    sendJob(second);
    await second.frame(1);
    assert.equal(invokes, 1, "the throwing pool was called");
    assert.equal(doneOf(second.frames[1]).error?.code, "host-error");

    await greeted(r);
    assert.ok(throws >= 3, "the throwing server was used");
    assert.deepEqual(uncaught, []);
  });

  test(
    "X4b4.16 past acceptCap a connection is closed with no bytes, until one frees",
    LIMIT,
    async (t) => {
      const r = await rig(t, { acceptCap: 4 });
      const open = [];
      for (let i = 0; i < 4; i++) open.push(await greeted(r));
      const fifth = upgrade(r);
      await fifth.gone();
      assert.equal(fifth.state.received.length, 0);
      assert.equal(r.seen.onUpgrade, 4);
      open[0]?.destroy();
      await until("a place to free", () => r.conns.counts.open === 3);
      await greeted(r);
    },
  );

  test(
    "X4b4.18 a message that arrives in more than 4,096 reads ends its connection with bad-message",
    LIMIT,
    async (t) => {
      const r = await rig(t);
      const other = await greeted(r);
      sendJob(other);
      const pending = await r.call();

      const c = await greeted(r);
      // The server holds at most 4,096 reads of one message; a client past that loses its connection. At most 6,000
      // one-byte writes on this one connection, with a turn of the loop between two so each is read by itself. The
      // message announces more than is sent, so it never becomes whole.
      const WRITES = 6_000;
      const header = maskedFrame(BINARY, new Uint8Array(0), 65_535);
      c.write(header);
      let writes = 0;
      while (writes < WRITES && !c.state.ended && !c.state.closed) {
        c.write(Uint8Array.of(0));
        writes++;
        await new Promise((res) => setImmediate(res));
      }
      await c.gone(1_000);
      assert.ok(writes > 4_096, "the connection ended after only " + writes + " writes");
      await until("the breach", () => r.events.length > 0);
      assert.deepEqual(eventsOf(r), [breach("bad-message")]);

      pending.resolve(ok(enc("out")));
      await other.frame(1, 1_000);
      assert.equal(doneOf(other.frames[1]).ok, true);
    },
  );

  const PLAIN: [string, string, string, number][] = [
    ["GET /", "GET", "/", 0],
    ["POST with a 1 KiB body", "POST", "/restact-executor", 1_024],
    ["GET of the path with no Upgrade", "GET", "/restact-executor", 0],
  ];
  for (const [name, method, path, size] of PLAIN) {
    test("X4b4.17 " + name + " is a 404 with no body and Connection: close", LIMIT, async (t) => {
      const r = await rig(t);
      const res = await ask(r.at, r.host, method, path, size);
      assert.deepEqual(res, { status: 404, body: 0, connection: "close" });
      assert.equal(r.seen.onUpgrade, 0);
    });
  }

  test(
    "X4b4.19 a client that ends its half with bytes unread is closed 5 s to 7 s after the outcome",
    LIMIT,
    async (t) => {
      const r = await rig(t);
      const c = await greeted(r);
      sendJob(c);
      const call = await r.call();
      c.socket.pause();
      // A call frame far larger than the socket's buffer stays unread on the server. The client answers it, so no
      // call is outstanding when the pool settles.
      const reply = call.o.forwarding.forward("object", "get", ["x".repeat(4 * 1_048_576)]);
      const answer = encodeResult(1, { k: "unsupported" }, "object", "get").bytes;
      c.write(maskedFrame(BINARY, answer));
      assert.deepEqual(plain(await within("the client's answer", reply)), { k: "unsupported" });
      c.socket.end();
      // Time for the server to see the end before the pool settles.
      await sleep(300);
      assert.equal(r.conns.counts.open, 1);
      const t0 = performance.now();
      call.resolve(ok(enc("out")));
      await until("open to return to 0", () => r.conns.counts.open === 0, 9_000);
      const ms = performance.now() - t0;
      assert.ok(ms >= 4_990 && ms <= 7_000, "closed after " + ms + " ms");
      await within("drained()", r.conns.drained(), 500);
    },
  );

  test(
    "X4b4.21 a request with an Expect header is a 404 with Connection: close",
    LIMIT,
    async (t) => {
      const r = await rig(t);
      const c = r.raw();
      c.write("GET / HTTP/1.1\r\nHost: " + r.host + "\r\nExpect: x\r\n\r\n");
      await c.answered();
      assert.match(head(c), /^HTTP\/1\.1 404 /);
      assert.match(head(c), /\r\nConnection: close\r\n/i);
      await c.gone(1_000);
      assert.equal(r.seen.onUpgrade, 0);
    },
  );

  test("X4b4.22 a 1 MiB message in fragments of 1 KiB is taken", LIMIT, async (t) => {
    const r = await rig(t);
    const c = await greeted(r);
    const probe = jobFrame({
      k: "invoke",
      source: "src",
      input: new Uint8Array(1_048_000),
      ms: 20_000,
    });
    const spare = 1_048_576 - probe.length;
    const job = jobFrame({
      k: "invoke",
      source: "src",
      input: new Uint8Array(1_048_000 + spare),
      ms: 20_000,
    });
    assert.equal(job.length, 1_048_576);
    c.write(fragments(job, 1_024));
    const call = await r.call();
    assert.equal(call.input?.length, 1_048_000 + spare);
    assert.deepEqual(r.events, []);
    call.resolve(ok(enc("out")));
    await c.frame(1);
    assert.equal(doneOf(c.frames[1]).ok, true);
  });

  test("X4b4.22 a message in more than 1,024 fragments ends its connection", LIMIT, async (t) => {
    const r = await rig(t);
    const c = await greeted(r);
    // A whole job, so only the number of fragments can refuse it.
    const job = jobFrame({ k: "invoke", source: "src", input: new Uint8Array(2_000), ms: 20_000 });
    c.write(fragments(job, 1, 1_025));
    await c.gone(2_000);
    await until("the breach", () => r.events.length > 0);
    assert.deepEqual(eventsOf(r), [breach("bad-message")]);
    assert.equal(r.pool.calls.length, 0);
  });

  test("X4b4.23 a second Host header is refused at the upgrade", LIMIT, async (t) => {
    const r = await rig(t);
    // The right one first: Node's headers object would keep only that one.
    const c = upgrade(r, { host: "attacker.example" });
    await c.answered();
    assert.match(head(c), /^HTTP\/1\.1 403 /);
    assert.equal(r.seen.handleUpgrade, 0);
    assert.deepEqual(eventsOf(r), [breach("host")]);
  });

  test(
    "X4b4.24 a client that leaves before its refusal is written ends nothing",
    LIMIT,
    async (t) => {
      const uncaught = watchUncaught(t);
      const r = await rig(t);
      const text = upgradeText({ Host: r.host, Origin: "https://example.com" });
      for (let i = 0; i < 40; i++) {
        const c = r.raw();
        c.socket.write(text, () => c.destroy());
      }
      await until("the refused upgrades to arrive", () => r.seen.onUpgrade === 40);
      await sleep(200);
      assert.equal(r.conns.counts.refused, 40);
      assert.deepEqual(uncaught, []);
      await greeted(r);
    },
  );

  test("X4b4.26 an upgrade that is a 404 is not counted as refused", LIMIT, async (t) => {
    const r = await rig(t);
    const c = r.raw();
    c.write(upgradeText({ Host: r.host }, "GET /x HTTP/1.1"));
    await c.gone();
    assert.match(head(c), /^HTTP\/1\.1 404 /);
    assert.equal(r.seen.onUpgrade, 1);
    assert.equal(r.conns.counts.refused, 0);
  });
});

// A binary message cut into frames of `size` bytes. With `count`, the first count - 1 frames take `size` each and the last
// takes the rest.
function fragments(bytes: Uint8Array, size: number, count = Math.ceil(bytes.length / size)) {
  const out: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const end = i === count - 1 ? bytes.length : (i + 1) * size;
    const frame = maskedFrame(i === 0 ? BINARY : 0, bytes.subarray(i * size, end));
    if (i < count - 1) frame[0] = (frame[0] as number) & 0x7f; // clear FIN
    out.push(frame);
  }
  return cat(...out);
}

// The connections over a fake ws server and a clock the test moves, for what a real socket cannot show.
type FakeWs = {
  sent: number;
  closes: number[];
  terminated: number;
  emit(event: "message" | "close", ...args: unknown[]): void;
};
function fakeRig(o: { maxProcesses?: number; emit?: (e: PendingEvent) => void } = {}) {
  const sockets: FakeWs[] = [];
  const seen = { handleUpgrade: 0 };
  class Server {
    handleUpgrade(...a: Parameters<InstanceType<WsServerClass>["handleUpgrade"]>): void {
      seen.handleUpgrade++;
      const on = new Map<string, (...args: unknown[]) => void>();
      const ws: FakeWs = {
        sent: 0,
        closes: [],
        terminated: 0,
        emit: (event, ...args) => on.get(event)?.(...args),
      };
      sockets.push(ws);
      // sent() is never called: a client that reads nothing.
      a[3]({
        send: (part: Uint8Array) => {
          ws.sent += part.length;
        },
        close: (code: number) => void ws.closes.push(code),
        terminate: () => void ws.terminated++,
        on: (event: string, fn: (...args: unknown[]) => void) => on.set(event, fn),
      } as never);
    }
  }
  const pool = fakePool(o.maxProcesses === undefined ? {} : { maxProcesses: o.maxProcesses });
  const clock = new FakeClock();
  const events: PendingEvent[] = [];
  const conns = createConnections({
    WebSocketServer: Server,
    pool,
    hello: HELLO_FRAME,
    maxConnections: 8,
    maxBufferedBytes: 268_435_456,
    clock,
    emit: o.emit ?? ((e) => void events.push(e)),
  });
  conns.open("restact-executor");
  return { conns, pool, clock, events, sockets, seen };
}

// An upgrade handed to onUpgrade on a stream of the test's own. With `stuck`, no write ever completes.
function handUpgrade(
  r: ReturnType<typeof fakeRig>,
  o: { headers?: Record<string, string>; url?: string; stuck?: boolean } = {},
) {
  const written: string[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, done) {
      written.push(chunk.toString("latin1"));
      if (!o.stuck) done();
    },
  });
  if (o.stuck) socket.write("an earlier reply");
  const headers = { Host: "restact-executor", Upgrade: "websocket", ...o.headers };
  const req = {
    method: "GET",
    url: o.url ?? "/restact-executor",
    rawHeaders: Object.entries(headers).flat(),
  };
  r.conns.onUpgrade(req as never, socket, Buffer.alloc(0));
  return { socket, written };
}

const INVOKE_JOB = () => jobFrame({ k: "invoke", source: "src", input: enc("in"), ms: 20_000 });
// Takes one upgrade, gives it a job and settles the pool's call with `value`.
async function finished(r: ReturnType<typeof fakeRig>, value: Uint8Array): Promise<FakeWs> {
  const i = r.pool.calls.length;
  handUpgrade(r);
  const ws = r.sockets.at(-1);
  assert.ok(ws, "the upgrade reached ws");
  ws.emit("message", INVOKE_JOB(), true);
  await flush();
  const call = r.pool.calls[i];
  assert.ok(call, "the job reached the pool");
  call.resolve(ok(value));
  await flush();
  return ws;
}

describe("X4b4 the connections over a fake ws", () => {
  test("X4b4.19 the server ends a socket that has not closed 5 s after its close", async () => {
    const r = fakeRig();
    const ws = await finished(r, enc("out"));
    assert.deepEqual(ws.closes, [1000]);
    await r.clock.advance(4_999);
    assert.equal(ws.terminated, 0);
    await r.clock.advance(1);
    assert.equal(ws.terminated, 1);
  });

  test("X4b4.19 a socket that closes leaves no timer", async () => {
    const r = fakeRig();
    const ws = await finished(r, enc("out"));
    ws.emit("close");
    assert.equal(r.clock.pending, 0);
    await r.clock.advance(10_000);
    assert.equal(ws.terminated, 0);
  });

  const HELD: [string, Parameters<typeof handUpgrade>[1]][] = [
    ["that would be taken", {}],
    ["that would be a 403", { headers: { Origin: "null" } }],
    ["that would be a 404", { url: "/x" }],
  ];
  for (const [name, o] of HELD) {
    test(
      "X4b4.20 an upgrade " + name + ", behind unwritten bytes, is destroyed with no answer",
      async () => {
        const r = fakeRig();
        const { socket, written } = handUpgrade(r, { ...o, stuck: true });
        assert.ok(socket.destroyed, "the socket was left open");
        await flush();
        assert.deepEqual(written, ["an earlier reply"]);
        assert.equal(socket.writableEnded, false, "an answer was queued");
        assert.equal(r.seen.handleUpgrade, 0);
        assert.equal(r.conns.counts.open, 0);
        assert.deepEqual(r.events, []);
      },
    );
  }

  test("X4b4.25 a sink that throws leaves the refusal as it is", async () => {
    let emitted = 0;
    const r = fakeRig({
      emit: () => {
        emitted++;
        throw new Error("sink failed");
      },
    });
    const { written } = handUpgrade(r, { headers: { Origin: "null" } });
    await flush();
    assert.equal(emitted, 1, "the sink was called");
    assert.deepEqual(plain(new TextEncoder().encode(written.join(""))), refusal(403));
  });

  test("X4b4.27 the unsent total is one connection's share for each of the pool's processes", async () => {
    // Two unread outcomes of 34 MiB pass one share and fit two.
    const r = fakeRig({ maxProcesses: 2 });
    const big = new Uint8Array(34 * 1_048_576);
    const first = await finished(r, big);
    const second = await finished(r, big);
    for (const ws of [first, second]) {
      assert.ok(ws.sent > big.length, "the outcome was not queued");
      assert.equal(ws.terminated, 0);
    }
    assert.deepEqual(r.events, []);
  });
});

function ask(at: At, host: string, method: string, path: string, size: number) {
  const to = "path" in at ? { socketPath: at.path } : { host: at.host, port: at.port };
  return new Promise<{ status: number; body: number; connection: string | undefined }>(
    (resolve, reject) => {
      const headers = { Host: host, "Content-Length": String(size) };
      const q = request({ ...to, method, path, headers, timeout: 5_000 }, (res) => {
        let body = 0;
        res.on("data", (d: Buffer) => {
          body += d.length;
        });
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body, connection: res.headers.connection }),
        );
      });
      q.on("timeout", () => q.destroy(new Error("request timed out")));
      q.on("error", reject);
      q.end(Buffer.alloc(size));
    },
  );
}
