// The field encodings in src/process/wire.ts (ADR 0024 section 3, the interface note's
// section 2). Golden bytes are written out by hand from the layout. The attacker controls every byte a child writes, so
// the negative cases (bad UTF-8, counts that outrun the body, out-of-range bytes) carry as much weight as the round trips.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFromChild, decodeFromHost, MAX_LIST_ITEMS } from "../src/process/frames.ts";
import {
  cursor,
  type FieldType,
  fieldSize,
  readField,
  utf8Length,
  WireFault,
  writeField,
  writer,
} from "../src/process/wire.ts";
import { WIT_TYPES } from "../src/wit.ts";
import { polluted } from "./pollute.ts";
import {
  arrayBufferGrowth,
  bytesh,
  genValue,
  hex,
  listh,
  prng,
  strh,
  toHex,
  u32h,
} from "./process-helpers.ts";

const wit = (name: string): FieldType =>
  (WIT_TYPES as { [n: string]: FieldType })[name] as FieldType;
const STRING: FieldType = { k: "string" };
const BYTES: FieldType = { k: "bytes" };
const U64: FieldType = { k: "u64" };

// What the host writes for a value, through fieldSize and writeField the way a caller must use them.
function enc(t: FieldType, v: unknown): Uint8Array {
  const n = fieldSize(t, v);
  assert.notEqual(n, undefined, "fieldSize refused a value that fits " + JSON.stringify(t));
  const w = writer(n as number);
  writeField(w, t, v);
  assert.equal(w.pos, n, "writeField wrote a different length than fieldSize said");
  return w.bytes.slice(0, w.pos);
}
// One field that fills the whole body.
function readAll(t: FieldType, body: Uint8Array, maxItems = Number.POSITIVE_INFINITY): unknown {
  const c = cursor(body, maxItems);
  const v = readField(c, t);
  assert.equal(c.pos, body.length, "the field did not fill the body");
  return v;
}
const faultWhy = (why: string) => (e: unknown) => e instanceof WireFault && e.why === why;
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
// A list's count header followed by count items of itemSize zero bytes: an empty string, an empty record of two strings.
const zeroList = (count: number, itemSize: number): Uint8Array => {
  const out = new Uint8Array(4 + count * itemSize);
  new DataView(out.buffer).setUint32(0, count, true);
  return out;
};

test("5.09 u32, u64 and f64 are little-endian", () => {
  assert.equal(toHex(enc({ k: "u32" }, 0x01020304)), "04030201");
  assert.equal(toHex(enc(U64, 2n ** 40n + 1n)), "0100000000010000");
  assert.equal(toHex(enc({ k: "f64" }, 1.5)), "000000000000f83f");
  assert.equal(readAll({ k: "u32" }, hex("04 03 02 01")), 0x01020304);
  assert.equal(readAll(U64, hex("01 00 00 00 00 01 00 00")), 2n ** 40n + 1n);
  assert.equal(readAll({ k: "f64" }, hex("00 00 00 00 00 00 f8 3f")), 1.5);
  assert.equal(fieldSize({ k: "u32" }, 1), 4);
  assert.equal(fieldSize(U64, 1n), 8);
  assert.equal(fieldSize({ k: "f64" }, 1), 8);
});

test("5.10 f64 round-trips NaN, -0, the infinities, 2^53 + 1 and the smallest denormal", () => {
  for (const v of [
    Number.NaN,
    -0,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    2 ** 53 + 1,
    5e-324,
  ]) {
    const back = readAll({ k: "f64" }, enc({ k: "f64" }, v));
    assert.ok(Object.is(back, v), "f64 " + String(v) + " came back as " + String(back));
  }
});

test("5.11 safe reads 2^53 - 1 as a number and refuses 2^53", () => {
  const safe: FieldType = { k: "safe" };
  const max = readAll(safe, hex("ff ff ff ff ff ff 1f 00"));
  assert.equal(typeof max, "number");
  assert.equal(max, Number.MAX_SAFE_INTEGER);
  assert.throws(() => readAll(safe, hex("00 00 00 00 00 00 20 00")), faultWhy("bad-frame"));
  assert.throws(() => readAll(safe, hex("ff ff ff ff ff ff ff ff")), faultWhy("bad-frame"));
});

test("5.12 u64 reads as a bigint, and the host writes -1n as 2^64 - 1", () => {
  const back = readAll(U64, hex("ff ff ff ff ff ff ff ff"));
  assert.equal(typeof back, "bigint");
  assert.equal(back, 18446744073709551615n);
  assert.equal(toHex(enc(U64, -1n)), "ffffffffffffffff");
  assert.equal(readAll(U64, enc(U64, -1n)), 18446744073709551615n);
});

test("5.13 a bool, option, enum or variant byte out of range is bad-frame", () => {
  const two = hex("02");
  const cases: [string, FieldType][] = [
    ["bool 2", { k: "bool" }],
    ["option 2", { k: "option", of: { k: "u8" } }],
    ["enum index 2 of 2 cases", { k: "enum", cases: ["a", "b"] }],
    [
      "variant index 2 of 2 cases",
      {
        k: "variant",
        cases: [
          { tag: "a", type: null },
          { tag: "b", type: null },
        ],
      },
    ],
  ];
  for (const [name, t] of cases) assert.throws(() => readAll(t, two), faultWhy("bad-frame"), name);
  // In range, for contrast: the same types read the byte 1.
  assert.equal(readAll({ k: "bool" }, hex("01")), true);
});

test("5.14 ill-formed UTF-8 is bad-utf8", () => {
  const body = (h: string) => {
    const b = hex(h);
    return hex(u32h(b.length) + toHex(b));
  };
  for (const [name, h] of [
    ["an overlong NUL", "c0 80"],
    ["a UTF-16 surrogate", "ed a0 80"],
    ["a truncated sequence", "e2 82"],
    ["a code point above U+10FFFF", "f4 90 80 80"],
    ["a lone 0xFF", "ff"],
  ] as const)
    assert.throws(() => readAll(STRING, body(h)), faultWhy("bad-utf8"), name);
});

test("5.15 a leading byte order mark is kept in the string", () => {
  const s = readAll(STRING, hex("04 00 00 00 ef bb bf 41")) as string;
  assert.equal(s.length, 2);
  assert.equal(s.codePointAt(0), 0xfeff);
  assert.equal(s[1], "A");
});

test("5.16 a lone surrogate the child's encoder writes arrives as U+FFFD", () => {
  const lone = String.fromCharCode(0xd800);
  assert.equal(utf8Length(lone), 3);
  const bytes = enc(STRING, lone);
  assert.equal(toHex(bytes), "03000000efbfbd");
  assert.equal(readAll(STRING, bytes), String.fromCharCode(0xfffd));
});

test("5.17 a string or bytes count of 0xFFFFFFFF in a 16-byte body is bad-frame and allocates nothing", () => {
  const body = hex("ff ff ff ff" + " 00".repeat(12));
  assert.equal(body.length, 16);
  const growth = arrayBufferGrowth(() => {
    for (let i = 0; i < 50; i++) {
      // Fixed count: a naive reader that sizes from the count would ask for 4 GiB on the first pass.
      for (const t of [STRING, BYTES])
        assert.throws(() => readAll(t, body), faultWhy("bad-frame"), JSON.stringify(t));
    }
  });
  assert.ok(growth < 1024 * 1024, "arrayBuffers grew by " + growth + " bytes");
});

test("5.18 a list count the body cannot hold is bad-frame before any item is read", () => {
  const cases: [string, FieldType, string][] = [
    ["list<u8>: 5 items, 4 bytes", { k: "list", of: { k: "u8" } }, u32h(5) + "00000000"],
    ["list<string>: 3 items, 11 bytes", { k: "list", of: STRING }, u32h(3) + "00".repeat(11)],
    ["list<u64>: 2 items, 15 bytes", { k: "list", of: U64 }, u32h(2) + "00".repeat(15)],
    [
      "list<option<u64>>: 3 items, 2 bytes",
      { k: "list", of: { k: "option", of: U64 } },
      u32h(3) + "0000",
    ],
    [
      "list<tuple<u32, u8>>: 2 items, 9 bytes",
      { k: "list", of: { k: "tuple", of: [{ k: "u32" }, { k: "u8" }] } },
      u32h(2) + "00".repeat(9),
    ],
    ["list<u8>: 0xFFFFFFFF items", { k: "list", of: { k: "u8" } }, "ffffffff" + "00".repeat(8)],
  ];
  for (const [name, t, h] of cases) {
    const c = cursor(hex(h), Number.POSITIVE_INFINITY);
    assert.throws(() => readField(c, t), faultWhy("bad-frame"), name);
    assert.equal(c.items, 0, name + ": an item was read before the count was checked");
  }
  // The same count with the bytes present reads, so the refusals above are about the count alone.
  assert.deepEqual(
    readAll({ k: "list", of: STRING }, hex(listh(["00000000", "00000000", "00000000"]))),
    ["", "", ""],
  );
});

test("5.19 65,536 list items in a frame decode and one more is over-cap, in a child's frame and not a host's", () => {
  // The cursor counts items across every list it reads.
  const half = MAX_LIST_ITEMS / 2;
  const u8s = { k: "list", of: { k: "u8" } } as const;
  const two = (a: number, b: number) => concat(zeroList(a, 1), zeroList(b, 1));
  const run = (a: number, b: number) => {
    const c = cursor(two(a, b), MAX_LIST_ITEMS);
    readField(c, u8s);
    readField(c, u8s);
  };
  run(half, half);
  assert.throws(() => run(half, half + 1), faultWhy("over-cap"));

  // A done ok-envelope holds two lists, so it is the frame that splits the count across two fields.
  const envelope = (imports: number, functions: number) =>
    decodeFromChild({
      type: 0x05,
      id: 0,
      body: concat(
        hex("02" + strh("ab12")),
        zeroList(imports, 4),
        zeroList(functions, 4),
        hex(bytesh([])),
      ),
    });
  assert.equal(envelope(half, half).k, "message");
  assert.deepEqual(envelope(half, half + 1), { k: "over-cap" });
  assert.deepEqual(envelope(MAX_LIST_ITEMS + 1, 0), { k: "over-cap" });

  // One list: the messages of a completion request.
  const complete = (n: number) =>
    decodeFromChild({
      type: 0x03,
      id: 1,
      body: concat(
        hex(strh("llm") + strh("complete") + strh("c") + "00"),
        zeroList(n, 8),
        hex("000000"),
      ),
    });
  assert.equal(complete(MAX_LIST_ITEMS).k, "message");
  assert.deepEqual(complete(MAX_LIST_ITEMS + 1), { k: "over-cap" });

  // The limit is a parameter, so the boundary is also tested at a size that does not scale with the constant.
  const small = (a: number, b: number) =>
    decodeFromChild(
      {
        type: 0x05,
        id: 0,
        body: concat(hex("02" + strh("ab12")), zeroList(a, 4), zeroList(b, 4), hex(bytesh([]))),
      },
      { maxItems: 3 },
    );
  assert.equal(small(2, 1).k, "message");
  assert.deepEqual(small(2, 2), { k: "over-cap" });

  // The host is trusted: no item limit on its frames.
  const roles = decodeFromHost(
    { type: 0x82, id: 3, body: concat(hex("00"), zeroList(MAX_LIST_ITEMS + 1, 4)) },
    { k: "result", id: 3, iface: "identity", fn: "roles" },
  );
  assert.equal(roles.k, "result");
  if (roles.k === "result" && roles.reply.k === "ok")
    assert.equal((roles.reply.v as unknown[]).length, MAX_LIST_ITEMS + 1);
});

test("5.20 a decoded bytes field is a view on the frame's own buffer, not on the pushed chunk", () => {
  const body = hex(bytesh([1, 2, 3, 4]));
  const view = readAll(BYTES, body) as Uint8Array;
  assert.deepEqual(Array.from(view), [1, 2, 3, 4]);
  assert.equal(view.buffer, body.buffer);
  assert.equal(view.buffer.byteLength, body.length);

  // Through a frame: a done ok-bytes field is a view on the raw frame's own buffer. That the reader hands out a copy,
  // so a later write to a pushed chunk cannot reach it, is test 5.48.
  const body2 = hex("01" + bytesh([9, 8, 7, 6, 5]));
  const msg = decodeFromChild({ type: 0x05, id: 0, body: body2 });
  assert.equal(msg.k, "message");
  if (msg.k !== "message") return;
  const value = (msg.m as { outcome: { value: Uint8Array } }).outcome.value;
  assert.deepEqual(Array.from(value), [9, 8, 7, 6, 5]);
  assert.equal(value.buffer, body2.buffer, "the field must read from the frame's own buffer");
  assert.equal(value.buffer.byteLength, body2.length);
});

test("5.21 fieldSize equals the length written, for 500 random values of each type (seed 0x5EED0501)", () => {
  const r = prng(0x5eed0501);
  const types: [string, FieldType][] = [
    ["u8", { k: "u8" }],
    ["u32", { k: "u32" }],
    ["safe", { k: "safe" }],
    ["u64", U64],
    ["f64", { k: "f64" }],
    ["bool", { k: "bool" }],
    ["string", STRING],
    ["bytes", BYTES],
    ["option<string>", { k: "option", of: STRING }],
    ["list<string>", { k: "list", of: STRING }],
    ["tuple<string, u64>", { k: "tuple", of: [STRING, U64] }],
    ["enum", wit("LogLevel")],
    ["variant", wit("PropertyValue")],
    ["record", wit("CompletionRequest")],
    ["nested record", wit("QueryPage")],
  ];
  for (const [name, t] of types) {
    for (let i = 0; i < 500; i++) {
      const v = genValue(t, r, { loneSurrogates: true, specialFloats: true });
      const n = fieldSize(t, v);
      assert.notEqual(n, undefined, name + ": fieldSize refused a generated value, iteration " + i);
      const w = writer(n as number);
      writeField(w, t, v);
      assert.equal(
        w.pos,
        n,
        name + ": wrote " + w.pos + " bytes, fieldSize said " + n + ", iteration " + i,
      );
      // The reader consumes exactly what was written.
      const c = cursor(w.bytes.slice(0, w.pos), Number.POSITIVE_INFINITY);
      readField(c, t);
      assert.equal(c.pos, n, name + ": read " + c.pos + " bytes of " + n + ", iteration " + i);
    }
  }
});

test("5.22 fieldSize refuses a value whose JS type differs from the typing", () => {
  const cases: [string, FieldType, unknown][] = [
    ["a number where the typing has a string", STRING, 5],
    ["a number for a bigint", U64, 5],
    ["a PropertyValue tagged xml", wit("PropertyValue"), { tag: "xml", val: "x" }],
    ["an enum value outside its cases", wit("LogLevel"), "fatal"],
    ["a record with a required field missing", wit("CompletionRequest"), { messages: [] }],
    ["a number for a bool", { k: "bool" }, 1],
    ["a string for bytes", BYTES, "abc"],
  ];
  for (const [name, t, v] of cases) assert.equal(fieldSize(t, v), undefined, name);
  // For contrast, the same types take a value of the right type.
  assert.notEqual(fieldSize(STRING, "x"), undefined);
  assert.notEqual(fieldSize(wit("PropertyValue"), { tag: "text", val: "x" }), undefined);
});

test("5.23 the host writer reads null and undefined as an absent option, and a tuple from an array's first members", () => {
  const opt: FieldType = { k: "option", of: STRING };
  assert.equal(toHex(enc(opt, undefined)), "00");
  assert.equal(toHex(enc(opt, null)), "00");
  assert.equal(toHex(enc(opt, "a")), "01" + "01000000" + "61");

  const pair: FieldType = { k: "tuple", of: [STRING, BYTES] };
  const explicit = enc(pair, ["k", new Uint8Array([1, 2])]);
  assert.equal(toHex(explicit), "01000000" + "6b" + "02000000" + "0102");
  assert.equal(fieldSize(pair, ["k", new Uint8Array([1, 2]), "extra"]), explicit.length);
  assert.equal(toHex(enc(pair, ["k", new Uint8Array([1, 2]), "extra"])), toHex(explicit));

  // An optional record field that is null or undefined is the same bytes as the key left out.
  const rec = wit("CompletionRequest");
  const base = { connector: "c", messages: [] };
  const left = toHex(enc(rec, base));
  assert.equal(toHex(enc(rec, { ...base, system: undefined, model: null })), left);
});

// ---- optional record fields and Object.prototype (#760) ----

const WITH_OPTION: FieldType = {
  k: "record",
  fields: [
    { name: "must", type: STRING, optional: false },
    { name: "may", type: STRING, optional: true },
  ],
};

test("5.77 the size pass takes an optional field that only Object.prototype has as absent", () => {
  const clean = fieldSize(WITH_OPTION, { must: "m" });
  assert.equal(clean, 4 + 1 + 1);
  assert.equal(
    polluted("may", "evil", () => fieldSize(WITH_OPTION, { must: "m" })),
    clean,
  );
});

test("5.78 the write pass takes an optional field that only Object.prototype has as absent", () => {
  const w = writer(64);
  polluted("may", "evil", () => writeField(w, WITH_OPTION, { must: "m" }));
  assert.equal(toHex(w.bytes.slice(0, w.pos)), toHex(hex(strh("m") + "00")));
});

// Object.prototype is passed over only for a field nothing nearer holds. What a host's import may answer today, a class
// instance or a getter, is written the same with the name polluted as without.
test("5.79 an optional field from the object, its class or a getter is written while Object.prototype has the name", () => {
  class Answer {
    must = "m";
    get may() {
      return "own";
    }
  }
  const nullProto = Object.assign(Object.create(null), { must: "m", may: "own" });
  const want = toHex(hex(strh("m") + "01" + strh("own")));
  for (const [what, v] of [
    ["a data property", { must: "m", may: "own" }],
    [
      "an own getter",
      {
        must: "m",
        get may() {
          return "own";
        },
      },
    ],
    ["a class getter", new Answer()],
    ["an object with no prototype", nullProto],
  ] as const) {
    assert.equal(toHex(enc(WITH_OPTION, v)), want, what);
    assert.equal(
      toHex(polluted("may", "evil", () => enc(WITH_OPTION, v))),
      want,
      what + ", polluted",
    );
  }
  // An own undefined is the caller's absent, not a gap for the prototype to fill.
  const unset = { must: "m", may: undefined };
  assert.equal(
    toHex(polluted("may", "evil", () => enc(WITH_OPTION, unset))),
    toHex(hex(strh("m") + "00")),
  );
});
