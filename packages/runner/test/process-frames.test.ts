// The frames in src/process/frames.ts (ADR 0024 section 3, the interface note's section 2): encode and decode of each
// frame type, and the refusals for hostile frames.
// The golden bytes are written out by hand from the layout, field by field ("|" separates fields), and no golden is
// made by calling an encoder. Frames from a child are hostile, so most decode tests are about what must be refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { WIT_ARG_TYPES } from "../src/dispatch.ts";
import { createHostChannel } from "../src/process/channel.ts";
import {
  build,
  decodeFromChild,
  decodeFromHost,
  encodeCall,
  encodeDone,
  encodeHello,
  encodeJob,
  encodeLog,
  encodeResult,
  encodeStartError,
  type FromChildFrame,
  MAX_FRAME_BYTES,
  MAX_LIST_ITEMS,
  MAX_OUTPUT_BYTES,
  PROTOCOL_VERSION,
  type WireJob,
} from "../src/process/frames.ts";
import { logFrameFor } from "../src/process/job.ts";
import { createFrameReader } from "../src/process/reader.ts";
import { WIT_RESULT_TYPES, WIT_TYPES } from "../src/wit.ts";
import { polluted } from "./pollute.ts";
import {
  DIGEST,
  f64h,
  frameBytes,
  genValue,
  helloFrame,
  hex,
  hostResultHex,
  listh,
  norm,
  opth,
  PIN,
  plain,
  prng,
  raw,
  strh,
  toHex,
  u32h,
  u64h,
  unframe,
  verdictOf,
} from "./process-helpers.ts";

const okBytes = (e: { ok: boolean; bytes?: Uint8Array; why?: string }): Uint8Array => {
  assert.equal(e.ok, true, "the encoder refused: " + e.why);
  return e.bytes as Uint8Array;
};
const messageOf = (f: FromChildFrame): Record<string, unknown> => {
  assert.equal(f.k, "message", "expected a message, got " + inspect(f));
  return (f as { m: Record<string, unknown> }).m;
};
const breach = (why: string) => ({ k: "breach", why });
const isNullProto = (x: unknown) => Object.getPrototypeOf(x) === null;
const bytes = (...n: number[]) => new Uint8Array(n);

test("5.24 golden bytes for one frame of each type", () => {
  const job: WireJob = {
    kind: "run",
    source: "x",
    input: bytes(1, 2),
    http: false,
    log: true,
    ms: 1500,
  };
  const val: WireJob = {
    kind: "validate",
    source: "",
    http: true,
    heapBytes: 4096,
    log: false,
    ms: 250,
    maxTicks: 2 ** 40,
  };
  const wasm: WireJob = {
    kind: "run",
    source: "",
    http: false,
    log: false,
    ms: 1000,
    wasm: {
      op: "run",
      cap: 65536,
      memoryCeiling: 16777216,
      bytes: bytes(0, 0x61, 0x73, 0x6d),
      recompile: false,
      call: { expectedSha256: "deadbeef", fuel: 1000000, memoryBytes: 4194304 },
    },
  };
  const result = (r: Parameters<typeof encodeResult>[1]) => {
    const e = encodeResult(7, r, "object", "get");
    assert.equal(e.fellBack, null);
    return e.bytes;
  };
  const cases: [string, Uint8Array, string][] = [
    [
      "hello",
      encodeHello({ version: 1, pid: 1234, pin: "pin-1", integrity: "0a1b" }),
      "1e000000 | 01 | 00000000 | 01000000 | d2040000 | 05000000 70696e2d31 | 04000000 30613162",
    ],
    ["error integrity", encodeStartError("integrity"), "06000000 | 02 | 00000000 | 00"],
    ["error setup", encodeStartError("setup"), "06000000 | 02 | 00000000 | 01"],
    [
      "call object.get a",
      okBytes(encodeCall(1, "object", "get", ["a"])),
      "1b000000 | 03 | 01000000 | 06000000 6f626a656374 | 03000000 676574 | 01000000 61",
    ],
    [
      "log stderr warn",
      okBytes(encodeLog({ stream: "stderr", level: "warn", line: "hi" })),
      "0e000000 | 04 | 00000000 | 01 | 01 03 | 02000000 6869",
    ],
    [
      "log without level",
      okBytes(encodeLog({ stream: "log", line: "hi" })),
      "0d000000 | 04 | 00000000 | 00 | 00 | 02000000 6869",
    ],
    [
      "done ok-none",
      okBytes(encodeDone({ ok: true, value: undefined as never }, "none")),
      "06000000 | 05 | 00000000 | 00",
    ],
    [
      "done ok-bytes",
      okBytes(encodeDone({ ok: true, value: bytes(0x6f, 0x6b) }, "bytes")),
      "0c000000 | 05 | 00000000 | 01 | 02000000 6f6b",
    ],
    [
      "done ok-envelope",
      okBytes(
        encodeDone(
          {
            ok: true,
            value: {
              artifactSha256: "ab12",
              imports: ["wasm"],
              functions: ["b", "c"],
              artifact: bytes(1, 2, 3),
            } as never,
          },
          "envelope",
        ),
      ),
      "2f000000 | 05 | 00000000 | 02 | 04000000 61623132 | 01000000 04000000 7761736d | 02000000 01000000 62 01000000 63 | 03000000 010203",
    ],
    [
      "done err",
      okBytes(
        encodeDone(
          { ok: false, error: { code: "memory-limit", message: "m", minted: true } },
          "bytes",
        ),
      ),
      "1c000000 | 05 | 00000000 | 03 | 0c000000 6d656d6f72792d6c696d6974 | 01000000 6d | 01",
    ],
    [
      "job (JS run)",
      okBytes(encodeJob(job)),
      "1f000000 | 81 | 00000000 | 00 | 01000000 78 | 01 02000000 0102 | 00 | 00 | 01 | 0000000000709740 | 00 | 00",
    ],
    [
      "job (validate, options set)",
      okBytes(encodeJob(val)),
      "24000000 | 81 | 00000000 | 01 | 00000000 | 00 | 01 | 01 00100000 | 00 | 0000000000406f40 | 01 0000000000010000 | 00",
    ],
    [
      "job (wasm run with call)",
      okBytes(encodeJob(wasm)),
      "43000000 | 81 | 00000000 | 00 | 00000000 | 00 | 00 | 00 | 00 | 0000000000408f40 | 00 | 01 01 | 00000100 | 00000001 | 04000000 0061736d | 00 | 01 08000000 6465616462656566 | 40420f0000000000 | 00004000",
    ],
    [
      "result ok",
      result({ k: "ok", v: { tag: "text", val: "v" } }),
      "0d000000 | 82 | 07000000 | 00 | 01 | 00 | 01000000 76",
    ],
    [
      "result refuse",
      result({ k: "refuse", code: "c", message: "m" }),
      "10000000 | 82 | 07000000 | 01 | 01000000 63 | 01000000 6d",
    ],
    ["result unsupported", result({ k: "unsupported" }), "06000000 | 82 | 07000000 | 02"],
    ["result host", result({ k: "host" }), "06000000 | 82 | 07000000 | 03"],
  ];
  const wrong = cases
    .filter(([, actual, golden]) => toHex(actual) !== norm(golden))
    .map(([name, actual, golden]) => name + ": got " + toHex(actual) + ", want " + norm(golden));
  assert.deepEqual(wrong, [], "frames that differ from their golden bytes");
});

test("5.25 the constants", () => {
  assert.equal(MAX_FRAME_BYTES, 67_108_864);
  assert.equal(MAX_OUTPUT_BYTES, 67_108_850);
  // The one place the literal is asserted: a ruling on question 1 changes this line and the constant.
  assert.equal(MAX_LIST_ITEMS, 65_536);
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(MAX_OUTPUT_BYTES + 14, MAX_FRAME_BYTES);
});

test("5.26 a hello with another version decodes to its version alone", () => {
  // Bytes in a layout this host does not know: the host must refuse on the version without reading them.
  const f = decodeFromChild(raw(0x01, 0, "02000000 | ffffffff 7f 00 12 34 56"));
  assert.deepEqual(plain(f), { k: "hello", version: 2 });
  const same = decodeFromChild(raw(0x01, 0, u32h(1) + u32h(1234) + strh("pin-1") + strh("0a1b")));
  assert.deepEqual(plain(same), {
    k: "hello",
    version: 1,
    pid: 1234,
    pin: "pin-1",
    integrity: "0a1b",
  });
});

test("5.27 a call that names anything but the table's own interface and function is malformed", () => {
  const before = Object.getOwnPropertyNames(Object.prototype).join(",");
  const named = (iface: string, fn: string) =>
    decodeFromChild(raw(0x03, 1, strh(iface) + strh(fn)));
  const names = ["__proto__", "constructor", "prototype", "toString", "hasOwnProperty", "valueOf"];
  const nul = String.fromCharCode(0);
  const pairs: [string, string][] = [
    ...names.map((n): [string, string] => [n, "get"]),
    ...names.map((n): [string, string] => ["object", n]),
    ["host", "log"],
    ["request", "apiRoot"],
    ["Object", "get"],
    ["object ", "get"],
    ["object" + nul, "get"],
    ["object", "get "],
    ["object", "get" + nul],
    ["object", "Get"],
    ["object", "log"],
    ["object", ""],
    ["", ""],
  ];
  for (const [iface, fn] of pairs)
    assert.deepEqual(plain(named(iface, fn)), breach("malformed"), JSON.stringify([iface, fn]));
  // A name that is in the table decodes, so the refusals above are about the names.
  const control = decodeFromChild(raw(0x03, 1, strh("object") + strh("get") + strh("a")));
  assert.equal(control.k, "message");
  assert.equal(decodeFromChild(raw(0x03, 1, strh("host") + strh("apiRoot"))).k, "message");
  assert.equal(Object.getOwnPropertyNames(Object.prototype).join(","), before);
  assert.equal(Object.keys(Object.prototype).length, 0);
});

test("5.28 a call with every argument, and one with each trailing optional absent, keeps the table's length", () => {
  const pv = { tag: "text", val: "v" };
  const cases: [string, string, string, unknown[], string][] = [
    [
      "object",
      "query",
      "query, all present",
      ["pre", "ord", true, ["k", "v"], 25, { orderValue: "o", path: "/p" }],
      strh("pre") +
        opth(strh("ord")) +
        "01" +
        opth(strh("k") + strh("v")) +
        f64h(25) +
        opth(strh("o") + strh("/p")),
    ],
    [
      "object",
      "query",
      "query, every optional absent",
      ["pre", undefined, false, undefined, 5, undefined],
      strh("pre") + "00" + "00" + "00" + f64h(5) + "00",
    ],
    [
      "object",
      "querySelect",
      "querySelect, two names",
      ["pre", undefined, false, undefined, 5, undefined, ["a", "b"]],
      strh("pre") + "00" + "00" + "00" + f64h(5) + "00" + listh([strh("a"), strh("b")]),
    ],
    [
      "object",
      "updateAtIf",
      "updateAtIf, both present",
      ["/a", "n", pv, pv, "/etag"],
      strh("/a") + strh("n") + "00" + strh("v") + opth("00" + strh("v")) + opth(strh("/etag")),
    ],
    [
      "object",
      "updateAtIf",
      "updateAtIf, both absent",
      ["/a", "n", pv, undefined, undefined],
      strh("/a") + strh("n") + "00" + strh("v") + "00" + "00",
    ],
    [
      "compose",
      "invokeLimited",
      "invokeLimited, both limits",
      ["v", Uint8Array.of(9), { fuel: 5n, wallMs: 100 }],
      strh("v") + u32h(1) + "09" + opth(u64h(5n)) + opth(f64h(100)),
    ],
    [
      "compose",
      "invokeLimited",
      "invokeLimited, no limit",
      ["v", Uint8Array.of(), {}],
      strh("v") + u32h(0) + "00" + "00",
    ],
    [
      "object",
      "setAtIf",
      "setAtIf, expected present",
      ["/a", "n", pv, { tag: "json", val: "{}" }],
      strh("/a") + strh("n") + "00" + strh("v") + opth("01" + strh("{}")),
    ],
    [
      "object",
      "setAtIf",
      "setAtIf, expected absent",
      ["/a", "n", pv, undefined],
      strh("/a") + strh("n") + "00" + strh("v") + "00",
    ],
  ];
  const id = 1;
  for (const [iface, fn, name, args, body] of cases) {
    const frame = raw(0x03, id, strh(iface) + strh(fn) + body);
    const m = messageOf(decodeFromChild(frame));
    const want = (WIT_ARG_TYPES[iface] as { [f: string]: readonly string[] })[
      fn
    ] as readonly string[];
    assert.equal(
      (m.args as unknown[]).length,
      want.length,
      name + ": args must have the table's length",
    );
    assert.deepEqual(plain(m.args), args, name);
    // The encoder writes the same bytes from the same arguments.
    assert.equal(
      toHex(okBytes(encodeCall(id, iface, fn, args))),
      toHex(frameBytes(0x03, id, strh(iface) + strh(fn) + body)),
      name,
    );
    // And dispatch takes the message unchanged.
    const v = verdictOf(m);
    assert.equal(v.k, "bridge", name + ": " + inspect(v));
    if (v.k === "bridge") assert.deepEqual(plain(v.args), args, name);
  }
});

test("5.29 the strings __proto__ and constructor stay data, in records with null prototypes and exactly the table's keys", () => {
  const get = messageOf(
    decodeFromChild(raw(0x03, 1, strh("object") + strh("get") + strh("__proto__"))),
  );
  assert.deepEqual(get.args, ["__proto__"]);

  const message = (role: string, content: string) => strh(role) + strh(content);
  const complete = (opts: boolean) =>
    raw(
      0x03,
      1,
      strh("llm") +
        strh("complete") +
        strh("__proto__") +
        (opts ? opth(strh("constructor")) : "00") +
        listh([message("constructor", "toString"), message("user", "__proto__")]) +
        (opts ? opth(strh("m")) + opth(f64h(100)) + opth(f64h(0.5)) : "000000"),
    );
  for (const [opts, keys] of [
    [true, ["connector", "system", "messages", "model", "maxOutputTokens", "temperature"]],
    [false, ["connector", "messages"]],
  ] as const) {
    const m = messageOf(decodeFromChild(complete(opts)));
    assert.ok(isNullProto(m), "the message has a null prototype");
    const req = (m.args as Record<string, unknown>[])[0] as Record<string, unknown>;
    assert.ok(isNullProto(req), "the request has a null prototype");
    assert.deepEqual(Object.keys(req), keys);
    assert.equal(req.connector, "__proto__");
    const msgs = req.messages as Record<string, unknown>[];
    assert.equal(msgs.length, 2);
    for (const x of msgs) {
      assert.ok(isNullProto(x));
      assert.deepEqual(Object.keys(x), ["role", "content"]);
    }
    assert.equal(msgs[0]?.role, "constructor");
    assert.equal(msgs[1]?.content, "__proto__");
  }
  // A variant is {tag, val} with a null prototype.
  const set = messageOf(
    decodeFromChild(raw(0x03, 1, strh("object") + strh("set") + strh("n") + "01" + strh("{}"))),
  );
  const value = (set.args as Record<string, unknown>[])[1] as Record<string, unknown>;
  assert.ok(isNullProto(value));
  assert.deepEqual(Object.keys(value), ["tag", "val"]);
  assert.deepEqual({ ...value }, { tag: "json", val: "{}" });
  assert.equal(({} as Record<string, unknown>).role, undefined);
  assert.equal(({} as Record<string, unknown>).tag, undefined);
});

test("5.30 arguments that run past the body, or leave bytes after it, are bad-frame", () => {
  const good = strh("object") + strh("get") + strh("a");
  assert.equal(decodeFromChild(raw(0x03, 1, good)).k, "message");
  const cases: [string, string][] = [
    ["the last argument cut by one byte", good.slice(0, -2)],
    ["the last argument's count cut", good.slice(0, -10)],
    ["no argument at all", strh("object") + strh("get")],
    ["a field repeated", good + strh("a")],
    ["one byte left over", good + "00"],
    ["a byte left over after a call with no arguments", strh("object") + strh("path") + "00"],
  ];
  for (const [name, h] of cases)
    assert.deepEqual(plain(decodeFromChild(raw(0x03, 1, h))), breach("bad-frame"), name);
});

test("5.31 a non-zero id on a hello, error, log or done is bad-frame; a call with id 0 passes the codec and dispatch refuses it", () => {
  const cases: [string, number, string][] = [
    ["hello", 0x01, u32h(1) + u32h(7) + strh("p") + strh("d")],
    ["error", 0x02, "00"],
    ["log", 0x04, "00" + "00" + strh("x")],
    ["done", 0x05, "00"],
  ];
  for (const [name, tag, h] of cases) {
    assert.notEqual(decodeFromChild(raw(tag, 0, h)).k, "breach", name + " with id 0 is valid");
    assert.deepEqual(
      plain(decodeFromChild(raw(tag, 1, h))),
      breach("bad-frame"),
      name + " with id 1",
    );
  }
  const call = decodeFromChild(raw(0x03, 0, strh("object") + strh("get") + strh("a")));
  const v = verdictOf(messageOf(call));
  assert.deepEqual({ k: v.k, why: (v as { why?: string }).why }, { k: "breach", why: "wrong-id" });
});

test("5.32 a log with a stream or level index out of range is bad-log-field; no level means no level key", () => {
  assert.deepEqual(
    plain(decodeFromChild(raw(0x04, 0, "02" + "00" + strh("x")))),
    breach("bad-log-field"),
  );
  assert.deepEqual(
    plain(decodeFromChild(raw(0x04, 0, "00" + "01" + "05" + strh("x")))),
    breach("bad-log-field"),
  );
  const bare = messageOf(decodeFromChild(raw(0x04, 0, "01" + "00" + strh("x"))));
  const e = bare.e as Record<string, unknown>;
  assert.equal("level" in e, false, "a log without a level carries no level key");
  assert.deepEqual(Object.keys(e), ["stream", "line"]);
  assert.equal(e.stream, "stderr");
  const full = messageOf(decodeFromChild(raw(0x04, 0, "00" + "01" + "04" + strh("x"))));
  assert.deepEqual(plain(full.e), { stream: "log", level: "error", line: "x" });
});

test("5.33 a done with outcome tag 4 is bad-outcome; an envelope has a null prototype; a minted timeout is not held", () => {
  assert.deepEqual(plain(decodeFromChild(raw(0x05, 0, "04"))), breach("bad-outcome"));
  assert.deepEqual(plain(decodeFromChild(raw(0x05, 0, "ff"))), breach("bad-outcome"));

  const env = messageOf(
    decodeFromChild(
      raw(
        0x05,
        0,
        "02" + strh("ab12") + listh([strh("wasm")]) + listh([strh("b")]) + "03000000" + "010203",
      ),
    ),
  );
  assert.equal(env.t, "done");
  assert.equal(env.stray, false);
  const outcome = env.outcome as { ok: boolean; value: Record<string, unknown> };
  assert.equal(outcome.ok, true);
  assert.ok(
    isNullProto(env) && isNullProto(outcome) && isNullProto(outcome.value),
    "records have null prototypes",
  );
  assert.deepEqual(Object.keys(outcome.value), [
    "artifactSha256",
    "imports",
    "functions",
    "artifact",
  ]);
  assert.equal(outcome.value.artifactSha256, "ab12");
  assert.deepEqual(Array.from(outcome.value.artifact as Uint8Array), [1, 2, 3]);

  const timeout = messageOf(
    decodeFromChild(raw(0x05, 0, "03" + strh("timeout") + strh("deadline exceeded") + "01")),
  );
  const v = verdictOf(timeout);
  assert.equal(v.k, "done");
  if (v.k === "done") {
    assert.equal(v.stray, false);
    assert.deepEqual(plain(v.outcome), {
      ok: false,
      error: { code: "timeout", message: "deadline exceeded", minted: false },
    });
  }
});

test("5.34 a child frame with tag 0x00, 0x06, 0x20, 0x81, 0x82 or 0xFF is bad-frame-type", () => {
  for (const tag of [0x00, 0x06, 0x20, 0x81, 0x82, 0xff])
    assert.deepEqual(
      plain(decodeFromChild(raw(tag, 0, ""))),
      breach("bad-frame-type"),
      "tag " + tag,
    );
});

test("5.35 jobs round-trip over a fixed set of combinations and carry no compiled modules", () => {
  const wasmBytes = bytes(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);
  const call = { expectedSha256: "ab".repeat(32), fuel: 1_000_000, memoryBytes: 4_194_304 };
  const base = { source: "export default 1", http: false, log: false, ms: 60_000 };
  const jobs: WireJob[] = [
    { ...base, kind: "run" },
    { ...base, kind: "run", input: new Uint8Array(0), http: true, log: true, ms: 0.5 },
    { ...base, kind: "run", input: bytes(1, 2, 3), source: "é😀" },
    { ...base, kind: "validate", heapBytes: 1_048_576, maxTicks: 2 ** 40 },
    { ...base, kind: "validate", heapBytes: 0, maxTicks: 0, input: bytes(255) },
    {
      ...base,
      kind: "run",
      wasm: {
        op: "compile",
        cap: 1 << 20,
        memoryCeiling: 1 << 24,
        bytes: wasmBytes,
        recompile: true,
      },
    },
    {
      ...base,
      kind: "run",
      wasm: { op: "run", cap: 1 << 20, memoryCeiling: 1 << 24, bytes: wasmBytes, recompile: false },
    },
    {
      ...base,
      kind: "run",
      wasm: {
        op: "run",
        cap: 1 << 20,
        memoryCeiling: 1 << 24,
        bytes: wasmBytes,
        recompile: false,
        call,
      },
    },
  ];
  const allowed = new Set([
    "kind",
    "source",
    "input",
    "http",
    "heapBytes",
    "log",
    "ms",
    "maxTicks",
    "wasm",
  ]);
  jobs.forEach((job, i) => {
    const f = unframe(okBytes(encodeJob(job)));
    assert.equal(f.type, 0x81, "job " + i);
    assert.equal(f.id, 0, "job " + i);
    const d = decodeFromHost(f, { k: "job" });
    assert.equal(d.k, "job", "job " + i + ": " + JSON.stringify(d));
    if (d.k !== "job") return;
    assert.deepEqual(plain(d.job), plain(job), "job " + i);
    for (const k of Object.keys(d.job)) assert.ok(allowed.has(k), "job " + i + " carries " + k);
    assert.equal("mods" in d.job, false);
    assert.equal("mods" in ((d.job.wasm ?? {}) as object), false);
  });
});

test("5.36 results round-trip for each reply kind and each function's result type (seed 0x5EED0536, 20 values a function)", () => {
  const r = prng(0x5eed0536);
  const id = 9;
  const types = WIT_TYPES as { [t: string]: Parameters<typeof genValue>[0] };
  const decode = (b: Uint8Array, iface: string, fn: string) =>
    decodeFromHost(unframe(b), { k: "result", id, iface, fn });
  let count = 0;
  for (const [iface, fns] of Object.entries(WIT_RESULT_TYPES)) {
    for (const [fn, text] of Object.entries(fns)) {
      if (text === "void") {
        // Whatever the embedder returned, a void function's ok result is the reply tag and no value bytes.
        for (const junk of [undefined, 42, "text", { a: 1 }]) {
          const e = encodeResult(id, { k: "ok", v: junk }, iface, fn);
          assert.equal(e.fellBack, null, iface + "." + fn);
          assert.equal(
            toHex(e.bytes),
            toHex(frameBytes(0x82, id, "00")),
            iface + "." + fn + " with " + JSON.stringify(junk),
          );
        }
        const d = decode(encodeResult(id, { k: "ok", v: undefined }, iface, fn).bytes, iface, fn);
        assert.equal(d.k, "result");
        if (d.k === "result") assert.equal(d.reply.k, "ok");
        continue;
      }
      for (let i = 0; i < 20; i++) {
        const v = genValue(types[text] as Parameters<typeof genValue>[0], r);
        const e = encodeResult(id, { k: "ok", v }, iface, fn);
        assert.equal(e.fellBack, null, iface + "." + fn + " iteration " + i);
        const d = decode(e.bytes, iface, fn);
        assert.equal(
          d.k,
          "result",
          iface +
            "." +
            fn +
            ": " +
            JSON.stringify(d, (_k, x) => (typeof x === "bigint" ? String(x) : x)),
        );
        if (d.k !== "result") continue;
        assert.equal(d.reply.k, "ok");
        assert.deepEqual(
          plain((d.reply as { v: unknown }).v),
          plain(v),
          iface + "." + fn + " iteration " + i,
        );
        count++;
      }
    }
  }
  assert.ok(count > 0, "no function had a non-void result: the test proved nothing");
  const others = [
    { k: "refuse", code: "unauthorized", message: "é😀 no" },
    { k: "refuse", code: "", message: "" },
    { k: "unsupported" },
    { k: "host" },
  ] as const;
  for (const reply of others) {
    const d = decode(encodeResult(id, reply, "object", "get").bytes, "object", "get");
    assert.deepEqual(plain(d), { k: "result", reply }, reply.k);
  }
});

// ADR 0042 X6c: the server reads at most 65,536 list items, so the front has to count what it writes.
const RESULT_ID = 9;
const HOST_RESULT = toHex(hex(hostResultHex(RESULT_ID)));
const PV = { tag: "text", val: "" } as const;
const pageObject = (properties: number) => ({
  path: "p",
  properties: Array.from({ length: properties }, () => ["k", PV]),
  orderValue: PV,
});
const threeStrings = ["a", "b", "c"];

test("X6c.01 encodeResult takes a value of exactly maxItems list items in all, and one more is the host frame", () => {
  // [iface, fn, value, its list items counted by hand, nested lists included]
  const cases: [string, string, unknown, number][] = [
    ["identity", "roles", threeStrings, 3],
    ["request", "queryAll", threeStrings, 3],
    // two rows, then 2 and 3 properties
    ["object", "query", { objects: [pageObject(2), pageObject(3)] }, 7],
    ["object", "shape", { properties: ["a", "b"], children: ["c"], verbs: threeStrings }, 6],
  ];
  for (const [iface, fn, v, n] of cases) {
    const name = iface + "." + fn;
    const reply = { k: "ok", v } as const;
    const free = encodeResult(RESULT_ID, reply, iface, fn);
    assert.equal(free.fellBack, null, name);
    const fits = encodeResult(RESULT_ID, reply, iface, fn, { maxItems: n });
    assert.equal(fits.fellBack, null, name + " at " + n);
    assert.equal(toHex(fits.bytes), toHex(free.bytes), name + " at " + n);
    const over = encodeResult(RESULT_ID, reply, iface, fn, { maxItems: n - 1 });
    assert.equal(over.fellBack, "over-cap", name + " with one item more than the limit");
    assert.equal(toHex(over.bytes), HOST_RESULT, name);
  }
});

// No import answers with these two types, so they are built directly.
test("X6c.01 build counts the lists of a query object and of a message list against maxItems", () => {
  const cases: [string, unknown, number][] = [
    ["QueryObject", pageObject(4), 4],
    [
      "CompletionRequest",
      { connector: "c", messages: threeStrings.map((content) => ({ role: "user", content })) },
      3,
    ],
  ];
  for (const [type, v, n] of cases) {
    const parts: Parameters<typeof build>[2] = [
      [WIT_TYPES[type] as Parameters<typeof build>[2][number][0], v],
    ];
    assert.equal(build(0x82, RESULT_ID, parts, { maxItems: n }).ok, true, type + " at " + n);
    assert.deepEqual(
      build(0x82, RESULT_ID, parts, { maxItems: n - 1 }),
      { ok: false, why: "over-cap" },
      type + " with one item more than the limit",
    );
  }
});

test("X6c.02 with no limit given, 65,537 strings are encoded as before and the host channel sends them", () => {
  const v = new Array<string>(MAX_LIST_ITEMS + 1).fill("r");
  const want = frameBytes(0x82, 1, "00" + u32h(v.length) + strh("r").repeat(v.length));
  const same = (got: { bytes: Uint8Array; fellBack: unknown }, name: string) => {
    assert.equal(got.fellBack, null, name);
    assert.equal(Buffer.compare(got.bytes, want), 0, name + ": the bytes differ");
  };
  same(encodeResult(1, { k: "ok", v }, "identity", "roles"), "encodeResult");
  const ch = createHostChannel({ pin: PIN, integrity: DIGEST });
  ch.push(helloFrame());
  assert.equal(ch.next().k, "ready");
  ch.push(okBytes(encodeCall(1, "identity", "roles", [])));
  assert.equal(ch.next().k, "message");
  same(ch.reply(1, { k: "ok", v }), "the host channel");
});

test("X6c.03 a list that changes between reads never yields a frame with more than maxItems items", () => {
  // Each pair is what the first read of the list answers and what every later read does.
  const pairs: [string, string[], string[]][] = [
    ["longer, same byte length", ["aaaa"], ["", ""]],
    ["longer", ["a"], ["a", "b"]],
    ["shorter", ["a", "b", "c"], ["a"]],
  ];
  for (const [name, first, later] of pairs) {
    const maxItems = first.length === 3 ? 2 : 1;
    let reads = 0;
    const v = {
      get properties() {
        return reads++ === 0 ? first : later;
      },
      children: [],
      verbs: [],
    };
    const e = encodeResult(RESULT_ID, { k: "ok", v }, "object", "shape", { maxItems });
    assert.ok(reads > 0, name + ": the list was not read");
    assert.notEqual(e.fellBack, null, name + ": not a fallback");
    assert.equal(toHex(e.bytes), HOST_RESULT, name);
  }
});

test("X6c.03 a list whose length answers differently from one read to the next never yields a frame the reader refuses", () => {
  // The lengths one read after another, repeated. The list holds two strings.
  const answers = [
    [2, 1],
    [1, 2],
    [2, 2, 1],
    [2, 1, 1],
    [1, 2, 2],
    [1, 1, 2],
  ];
  for (const lengths of answers)
    for (const maxItems of [1, 2]) {
      const name = "lengths " + lengths.join() + " with maxItems " + maxItems;
      let reads = 0;
      const v = new Proxy(["a", "b"], {
        get: (t, k) => (k === "length" ? lengths[reads++ % lengths.length] : Reflect.get(t, k, t)),
      });
      const e = encodeResult(RESULT_ID, { k: "ok", v }, "identity", "roles", { maxItems });
      assert.ok(reads > 0, name + ": the length was not read");
      if (e.fellBack !== null) continue;
      const want = { k: "result", id: RESULT_ID, iface: "identity", fn: "roles" } as const;
      assert.equal(decodeFromHost(unframe(e.bytes), want, { maxItems }).k, "result", name);
    }
});

test("encodeResult reads no list item after the first one past maxItems", () => {
  let read = 0;
  const v = new Proxy(new Array<string>(1_000).fill("r"), {
    get: (t, k) => {
      if (typeof k === "string" && /^\d+$/.test(k)) read++;
      return Reflect.get(t, k, t);
    },
  });
  const e = encodeResult(RESULT_ID, { k: "ok", v }, "identity", "roles", { maxItems: 10 });
  assert.equal(e.fellBack, "over-cap");
  assert.equal(toHex(e.bytes), HOST_RESULT);
  assert.ok(read <= 11, read + " items were read");
});

test("X6c.04 encodeResult falls back exactly when the reader with the same limit refuses the frame (seed 0x5EED0604)", () => {
  const r = prng(0x5eed0604);
  const types = WIT_TYPES as { [t: string]: Parameters<typeof genValue>[0] };
  const fns: [string, string][] = [
    ["identity", "roles"],
    ["request", "queryAll"],
    ["object", "query"],
    ["object", "shape"],
  ];
  const seen = { fit: 0, over: 0 };
  for (let i = 0; i < 500; i++) {
    const [iface, fn] = r.pick(fns) as [string, string];
    const text = (WIT_RESULT_TYPES[iface] as { [f: string]: string })[fn] as string;
    const v = genValue(types[text] as Parameters<typeof genValue>[0], r);
    const maxItems = r.int(13);
    const reply = { k: "ok", v } as const;
    const free = encodeResult(RESULT_ID, reply, iface, fn);
    assert.equal(free.fellBack, null);
    const read = decodeFromHost(
      unframe(free.bytes),
      { k: "result", id: RESULT_ID, iface, fn },
      { maxItems },
    );
    assert.ok(read.k === "result" || read.k === "over-cap", read.k);
    const got = encodeResult(RESULT_ID, reply, iface, fn, { maxItems });
    assert.equal(
      got.fellBack,
      read.k === "result" ? null : "over-cap",
      "value " + i + " of " + iface + "." + fn + " with maxItems " + maxItems,
    );
    seen[read.k === "result" ? "fit" : "over"]++;
  }
  assert.ok(seen.fit > 0 && seen.over > 0, JSON.stringify(seen));
});

test("5.37 encodeResult writes the host frame for a value that does not fit its type or the cap", () => {
  const id = 9;
  const host = toHex(hex(hostResultHex(id)));
  const mistyped: [string, string, string, unknown][] = [
    ["a number for a PropertyValue", "object", "get", 5],
    ["a PropertyValue tagged xml", "object", "get", { tag: "xml", val: "x" }],
    ["a string for a list", "identity", "roles", "admin"],
    ["a string for bytes", "compose", "invoke", "abc"],
    ["a string where a bool", "identity", "isAnonymous", "yes"],
    ["a number where a string", "host", "apiRoot", 42],
  ];
  for (const [name, iface, fn, v] of mistyped) {
    const e = encodeResult(id, { k: "ok", v }, iface, fn);
    assert.equal(e.fellBack, "type", name);
    assert.equal(toHex(e.bytes), host, name);
  }
  const big = { k: "ok", v: { tag: "text", val: "x".repeat(2048) } } as const;
  const over = encodeResult(id, big, "object", "get", { maxFrameBytes: 1024 });
  assert.equal(over.fellBack, "over-cap");
  assert.equal(toHex(over.bytes), host);

  // The cap counts the whole frame: the exact size fits and one byte less does not.
  const whole = encodeResult(id, big, "object", "get").bytes;
  assert.equal(
    encodeResult(id, big, "object", "get", { maxFrameBytes: whole.length }).fellBack,
    null,
  );
  assert.equal(
    encodeResult(id, big, "object", "get", { maxFrameBytes: whole.length - 1 }).fellBack,
    "over-cap",
  );
});

test("5.38 encodeJob over the cap returns over-cap", () => {
  const job: WireJob = { kind: "run", source: "x".repeat(2048), http: false, log: false, ms: 1000 };
  assert.deepEqual(encodeJob(job, { maxFrameBytes: 1024 }), { ok: false, why: "over-cap" });
  // The exact size fits and one byte less does not.
  const whole = okBytes(encodeJob(job));
  assert.equal(encodeJob(job, { maxFrameBytes: whole.length }).ok, true);
  assert.deepEqual(encodeJob(job, { maxFrameBytes: whole.length - 1 }), {
    ok: false,
    why: "over-cap",
  });
});

test("5.39 under a 1 KiB cap, a done with the largest output that fits decodes and one byte more is over-cap", () => {
  const cap = { maxFrameBytes: 1024 };
  // A done ok-bytes frame is 14 bytes of framing and the output: 9 header, 1 outcome tag, 4 count.
  const largest = 1024 - 14;
  const output = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);
  const fits = okBytes(encodeDone({ ok: true, value: output(largest) }, "bytes", cap));
  assert.equal(fits.length, 1024);
  const m = messageOf(decodeFromChild(unframe(fits)));
  assert.deepEqual(
    Array.from((m.outcome as { value: Uint8Array }).value),
    Array.from(output(largest)),
  );
  assert.deepEqual(encodeDone({ ok: true, value: output(largest + 1) }, "bytes", cap), {
    ok: false,
    why: "over-cap",
  });
});

test("5.71 encodeResult never throws: a throwing getter, a revoked proxy and an id that is not a u32 give the host frame", () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const fine = { tag: "text", val: "v" };
  const cases: [string, number, unknown, string][] = [
    [
      "a getter that throws",
      4,
      {
        get tag(): string {
          throw new Error("boom");
        },
      },
      hostResultHex(4),
    ],
    ["a revoked proxy", 4, revoked.proxy, hostResultHex(4)],
    // The id is written as 0 when it does not fit a u32.
    ["id -1", -1, fine, hostResultHex(0)],
    ["id 2 ** 32", 2 ** 32, fine, hostResultHex(0)],
    ["id 1.5", 1.5, fine, hostResultHex(0)],
  ];
  for (const [name, id, v, want] of cases) {
    let e: ReturnType<typeof encodeResult> | undefined;
    assert.doesNotThrow(() => {
      e = encodeResult(id, { k: "ok", v }, "object", "get");
    }, name);
    assert.equal(e?.fellBack, "type", name);
    assert.equal(toHex(e?.bytes as Uint8Array), toHex(hex(want)), name);
  }
});

test("5.72 a done whose minted byte is 2 is bad-outcome", () => {
  assert.deepEqual(
    plain(decodeFromChild(raw(0x05, 0, "03" + strh("trap") + strh("m") + "02"))),
    breach("bad-outcome"),
  );
  // The control: the same frame with minted 1 decodes.
  assert.equal(decodeFromChild(raw(0x05, 0, "03" + strh("trap") + strh("m") + "01")).k, "message");
});

test("5.73 a log whose level option byte is 2 is bad-log-field", () => {
  assert.deepEqual(
    plain(decodeFromChild(raw(0x04, 0, "00" + "02" + "00" + strh("x")))),
    breach("bad-log-field"),
  );
  // The control: option byte 1 with a level reads.
  assert.equal(decodeFromChild(raw(0x04, 0, "00" + "01" + "00" + strh("x"))).k, "message");
});

test("5.74 decodeFromHost refuses a tag that belongs to the child's direction as bad-frame-type", () => {
  for (const type of [0x01, 0x02, 0x03, 0x04, 0x05]) {
    const d = decodeFromHost(raw(type, 0, ""), { k: "job" });
    assert.deepEqual(plain(d), breach("bad-frame-type"), "tag " + type);
  }
});

test("5.80 a job written without heapBytes has none while Object.prototype has one", () => {
  const job: WireJob = {
    kind: "run",
    source: "x",
    input: bytes(1),
    http: false,
    log: false,
    ms: 1500,
  };
  const clean = toHex(okBytes(encodeJob(job)));
  assert.equal(
    polluted("heapBytes", 4096, () => toHex(okBytes(encodeJob(job)))),
    clean,
  );
});

test("5.81 a query page answered without a cursor has none while Object.prototype has one", () => {
  const answer = { k: "ok" as const, v: { objects: [] } };
  const write = () => toHex(encodeResult(4, answer, "object", "query").bytes as Uint8Array);
  const clean = write();
  assert.equal(polluted("cursor", { orderValue: "o", path: "p" }, write), clean);
});

// An absent limit is the default, whatever Object.prototype has (#760). An inherited 0 would refuse every frame.
const LOG = { stream: "stderr", level: "warn", line: "m" } as const;
const JOB: WireJob = {
  kind: "run",
  source: "x",
  input: bytes(1),
  http: false,
  log: false,
  ms: 1500,
};

test("5.82 an encoder takes no inherited maxFrameBytes, with no limits or with another one", () => {
  const clean = toHex(okBytes(encodeLog(LOG)));
  for (const l of [undefined, { maxItems: 5 }])
    assert.equal(
      polluted("maxFrameBytes", 0, () => toHex(okBytes(encodeLog(LOG, l)))),
      clean,
    );
});

test("5.83 build with no limits takes no inherited maxFrameBytes", () => {
  assert.equal(polluted("maxFrameBytes", 0, () => build(1, 0, [])).ok, true);
});

test("5.84 a decoder takes no inherited maxItems", () => {
  const answer = { k: "ok" as const, v: ["a", "b"] };
  const frame = unframe(encodeResult(4, answer, "identity", "roles").bytes as Uint8Array);
  const read = () =>
    plain(decodeFromHost(frame, { k: "result", id: 4, iface: "identity", fn: "roles" }));
  const clean = read();
  assert.deepEqual(clean, { k: "result", reply: answer });
  assert.deepEqual(polluted("maxItems", 0, read), clean);
});

test("5.85 a limit with no cap of its own takes no inherited cap", () => {
  const read = () =>
    plain(decodeFromHost(unframe(okBytes(encodeJob(JOB))), { k: "job" }, { maxItems: 9 }));
  assert.deepEqual(polluted("maxItems", 1, read), read());
});

test("5.87 a log line with no level takes no inherited one", () => {
  const line = { stream: "log", line: "m" } as const;
  const clean = toHex(okBytes(encodeLog(line)));
  assert.equal(
    polluted("level", "error", () => toHex(okBytes(encodeLog(line)))),
    clean,
  );
  assert.equal(
    polluted("level", "error", () =>
      toHex(logFrameFor({ ...line, truncated: false }) as Uint8Array),
    ),
    clean,
  );
});

test("5.86 a frame reader takes no inherited capOf", () => {
  const read = () => {
    const r = createFrameReader();
    r.push(okBytes(encodeLog(LOG)));
    return (r.next() as { k: string }).k;
  };
  assert.equal(
    polluted("capOf", () => 0, read),
    read(),
  );
});
