// parseJson, jcs and the entity tag are optimised for cost only, so they are held against the plain multi-pass
// forms below on a seeded corpus: any difference in what is accepted, returned or hashed is a failure.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { etagMaker, jcs, parseJson, sha256Hex, tooDeep } from "../src/json.ts";
import type { Json, ObjectPolicy } from "../src/types.ts";

// --- the reference: deliberately naive, not to be tidied towards the source ---

function refDuplicate(t: string): boolean {
  const stack: (Set<string> | null)[] = [];
  let i = 0;
  while (i < t.length) {
    const c = t[i];
    if (c === '"') {
      const start = i;
      i++;
      while (t[i] !== '"') i += t[i] === "\\" ? 2 : 1;
      i++;
      const top = stack[stack.length - 1];
      if (top) {
        let k = i;
        while (t[k] === " " || t[k] === "\n" || t[k] === "\r" || t[k] === "\t") k++;
        if (t[k] === ":") {
          const name = JSON.parse(t.slice(start, i)) as string;
          if (top.has(name)) return true;
          top.add(name);
        }
      }
      continue;
    }
    if (c === "{") stack.push(new Set());
    else if (c === "[") stack.push(null);
    else if (c === "}" || c === "]") stack.pop();
    i++;
  }
  return false;
}

function refTooDeep(t: string, limit = 64): boolean {
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '"') {
      for (i++; i < t.length && t[i] !== '"'; i++) if (t[i] === "\\") i++;
    } else if (c === "{" || c === "[") {
      if (++depth > limit) return true;
    } else if (c === "}" || c === "]") depth--;
  }
  return false;
}

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function refNorm(v: unknown, anyInteger: boolean): Json {
  if (typeof v === "number") {
    if (
      !Number.isFinite(v) ||
      (!anyInteger && Number.isInteger(v) && Math.abs(v) > Number.MAX_SAFE_INTEGER)
    ) {
      throw new RangeError("number");
    }
    return v === 0 ? 0 : v;
  }
  if (typeof v === "string" && LONE.test(v)) throw new RangeError("surrogate");
  if (Array.isArray(v)) return v.map((x) => refNorm(x, anyInteger));
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [refNorm(k, false) as string, refNorm(x, anyInteger)]),
    );
  }
  return v as Json;
}

function refParse(text: string, limit = 64, anyInteger = false): Json | undefined {
  if (refTooDeep(text, limit)) return undefined;
  try {
    const v: unknown = JSON.parse(text);
    return refDuplicate(text) ? undefined : refNorm(v, anyInteger);
  } catch {
    return undefined;
  }
}

function refJcs(v: Json): string {
  if (Array.isArray(v)) return `[${v.map(refJcs).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, Json>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${refJcs(o[k] as Json)}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

const refHex = (buf: ArrayBuffer): string =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

const KEY = new Uint8Array(32).map((_, i) => i);
const refKey = crypto.subtle.importKey("raw", KEY, { name: "HMAC", hash: "SHA-256" }, false, [
  "sign",
]);
async function refEtag(
  path: string,
  members: Record<string, Json>,
  owner: string | null | undefined,
  policy: ObjectPolicy | null | undefined,
): Promise<string> {
  const msg = new TextEncoder().encode(
    refJcs([path, members, owner ?? null, (policy ?? null) as Json]),
  );
  return `"${refHex(await crypto.subtle.sign("HMAC", await refKey, msg))}"`;
}

// --- the corpus ---

// mulberry32: the same cases on every run.
function prng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Raw JSON source fragments, so escapes reach the parser as written.
const NAMES = [
  "a",
  "\\u0061",
  "b",
  "__proto__",
  "\\u005f_proto__",
  "constructor",
  "toString",
  "10",
  "9",
  "",
  "a:b",
  "{",
  '\\"',
  "\\\\",
  "é",
  "\u{1f600}",
  "\\ud83d\\ude00",
  "\\ud800",
  "\\\\ud800",
];
const STRINGS = [
  ...NAMES,
  ":",
  "}]",
  '\\":1,\\"a\\":',
  "x\\\\\\\\",
  "\\udc00",
  "\ud800",
  "\\n\\t\\/",
  "\u2028",
];
const NUMBERS = [
  "0",
  "-0",
  "-0.0",
  "1",
  "1.0",
  "1.5",
  "1E2",
  "-12",
  "1e999",
  "-1e999",
  "9007199254740991",
  "9007199254740992",
  "-9007199254740993",
  "1e21",
  "5e-324",
  "0.1",
];
const NOISE = '{}[]",:\\ \n0123456789eE.-+tfnu\u0001';

function corpus(seed: number, n: number): string[] {
  const rand = prng(seed);
  const int = (k: number) => Math.floor(rand() * k);
  const pick = <T>(xs: readonly T[]) => xs[int(xs.length)] as T;
  const ws = () => (rand() < 0.15 ? pick([" ", "\n", "\t", "\r", "  "]) : "");
  const value = (depth: number): string => {
    const kind = int(depth >= 5 ? 3 : 5);
    if (kind === 0) return pick(NUMBERS);
    if (kind === 1) return `"${pick(STRINGS)}"`;
    if (kind === 2) return pick(["true", "false", "null"]);
    const items = Array.from({ length: int(5) }, () => {
      const v = `${ws()}${value(depth + 1)}${ws()}`;
      return kind === 3 ? v : `${ws()}"${pick(NAMES)}"${ws()}:${v}`;
    });
    return kind === 3 ? `[${items.join(",")}]` : `{${items.join(",")}${ws()}}`;
  };
  const mutate = (t: string) => {
    let out = t;
    for (let k = 1 + int(3); k > 0; k--) {
      const at = int(out.length + 1);
      const how = int(4);
      if (how === 0) out = out.slice(0, at) + pick([...NOISE]) + out.slice(at);
      else if (how === 1) out = out.slice(0, at) + out.slice(at + 1);
      else if (how === 2) out = out.slice(0, at) + pick([...NOISE]) + out.slice(at + 1);
      else out = out.slice(0, at);
    }
    return out;
  };
  return Array.from({ length: n }, () => {
    const t = value(0);
    return rand() < 0.3 ? mutate(t) : t;
  });
}

const deep = (n: number, inner = "1") => `${"[".repeat(n)}${inner}${"]".repeat(n)}`;
const HAND = [
  '{"a":1,"\\u0061":2}',
  '{"a":1,"a":1}',
  '{"__proto__":1,"__proto__":2}',
  '{"__proto__":1,"\\u005f_proto__":2}',
  '{"__proto__":{"polluted":true}}',
  '{"x":{"a":1},"y":{"a":2}}',
  '[{"a":1},{"a":2,"a":3}]',
  "-0",
  "[-0]",
  '{"__proto__":-0}',
  "1e999",
  '{"a":1e999}',
  "9007199254740991",
  "9007199254740992",
  '"\ud800"',
  '"\\ud800"',
  '{"\ud800":1}',
  '{"\\udc00":1}',
  '{"\\ud800":1,"\\udc00":2}',
  '"\\ud83d\\ude00"',
  '{"\\ud83d\\ude00":1,"\u{1f600}":2}',
  '"\\\\ud800"',
  '{"\\\\ud800":1}',
  '{"a:":"{\\"a\\":1,}","b":":[{"}',
  '["a\\\\","b\\\\\\\\"]',
  '{"a\\\\":1,"a\\\\\\\\":2}',
  '{"a" \n\t\r: 1 , "b"\n:2}',
  '"abc',
  '"abc\\"',
  '{"a":"',
  '{"a":1}x',
  "[1],",
  "[1][2]",
  "",
  " ",
  "[1,]",
  "]",
  "}{",
  deep(64),
  deep(65),
  deep(64, '{"a":1}'),
  `{"s":"${deep(100).replaceAll("1", "")}"}`,
  `${"[".repeat(100_000)}`,
  "null",
];

const CASES = [...HAND, ...corpus(1097, 2000)];

// Key order and -0 both matter: deepStrictEqual sees the second, the own-name walk the first.
const names = (v: unknown): unknown =>
  v && typeof v === "object"
    ? Object.getOwnPropertyNames(v).map((k) => [k, names((v as Record<string, unknown>)[k])])
    : 0;
function same(got: unknown, want: unknown, text: string) {
  const at = JSON.stringify(text.slice(0, 200));
  assert.deepStrictEqual(got, want, at);
  assert.deepStrictEqual(names(got), names(want), at);
}

describe("parseJson reads a text once", () => {
  it("calls JSON.parse once, however many member names there are", (t) => {
    const inner = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, { a: i }]));
    const text = JSON.stringify({ one: inner, two: [inner, inner] });
    const parse = t.mock.method(JSON, "parse");
    const out = parseJson(text);
    const calls = parse.mock.callCount();
    parse.mock.restore();
    assert.deepStrictEqual(out, JSON.parse(text));
    assert.equal(calls, 1);
  });
});

describe("parseJson agrees with the plain form", () => {
  it("has a corpus that is both accepted and refused", () => {
    const ok = CASES.filter((t) => refParse(t) !== undefined).length;
    assert.ok(ok > 500 && CASES.length - ok > 300, `${ok} of ${CASES.length} accepted`);
  });

  for (const [what, limit, anyInteger] of [
    ["by default", undefined, false],
    ["with a limit of 2", 2, false],
    ["with any integer", undefined, true],
  ] as const) {
    it(what, () => {
      for (const text of CASES) {
        const got = parseJson(text, limit, anyInteger ? { anyInteger } : {});
        same(got, refParse(text, limit, anyInteger), text);
      }
    });
  }

  it("tooDeep", () => {
    for (const text of CASES) {
      for (const limit of [undefined, 0, 2])
        assert.equal(tooDeep(text, limit), refTooDeep(text, limit), JSON.stringify(text));
    }
  });

  // The reference reads no options object, so a hostile prototype cannot make it throw.
  it("returns undefined, not a throw, when reading an option throws", () => {
    let reads = 0;
    let got: unknown = "not called";
    Object.defineProperty(Object.prototype, "anyInteger", {
      configurable: true,
      get() {
        reads++;
        throw new Error("hostile");
      },
    });
    try {
      got = parseJson("1");
    } finally {
      delete (Object.prototype as { anyInteger?: unknown }).anyInteger;
    }
    assert.ok(reads > 0, "the option was read off the prototype");
    assert.equal(got, undefined);
  });

  it("keeps __proto__ an own member and the prototype untouched", () => {
    const v = parseJson('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(v), Object.prototype);
    assert.deepEqual(Object.getOwnPropertyNames(v), ["__proto__"]);
    assert.equal(v.polluted, undefined);
  });

  it("refuses a name repeated only by its escape, and too deep a text", () => {
    assert.equal(parseJson('{"a":1,"\\u0061":2}'), undefined);
    assert.equal(parseJson('{"__proto__":1,"__proto__":2}'), undefined);
    assert.notEqual(parseJson(deep(64)), undefined);
    assert.equal(parseJson(deep(65)), undefined);
  });
});

describe("jcs, hashes and entity tags are byte-identical", () => {
  const parsed = CASES.map((t) => refParse(t)).filter((v) => v !== undefined);

  it("jcs on the parsed corpus", () => {
    for (const v of parsed) assert.equal(jcs(v), refJcs(v));
  });

  it("jcs on values no parser gives", () => {
    const odd = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -0,
      undefined,
      [undefined],
      [undefined, undefined],
      // biome-ignore lint/suspicious/noSparseArray: a hole is what is under test
      [1, , 2],
      { a: undefined, b: [Number.NEGATIVE_INFINITY] },
      { "10": 1, "9": 2, a: 3, B: 4 },
      "\ud800",
    ] as unknown as Json[];
    for (const v of odd) assert.equal(jcs(v), refJcs(v));
    assert.equal(jcs({ "9": 1, "10": 2 }), '{"10":2,"9":1}');
  });

  it("jcs on an array that grows while it is walked", () => {
    const growing = () => {
      const a: Json[] = [];
      Object.defineProperty(a, 0, {
        enumerable: true,
        get() {
          a.push(2);
          return 1;
        },
      });
      return a;
    };
    assert.equal(jcs(growing()), refJcs(growing()));
  });

  it("jcs on an array that denies having an item", () => {
    const v = new Proxy([1, 2], { has: (t, k) => k !== "1" && Reflect.has(t, k) });
    assert.equal(jcs(v), "[1,]");
    assert.equal(jcs(v), refJcs(v));
  });

  it("jcs on an array that reports a length no array has", () => {
    const odd = (length: unknown) =>
      new Proxy([1, 2], { get: (t, k) => (k === "length" ? length : Reflect.get(t, k)) });
    for (const n of [1.5, -1, -0.5, Number.NaN, "2", null, undefined])
      assert.equal(jcs(odd(n)), refJcs(odd(n)), String(n));
    for (const f of [jcs, refJcs]) assert.throws(() => f(odd(2 ** 32)), RangeError);
    // One that changes its answer is judged by the first.
    const shifting = (...lengths: number[]) =>
      new Proxy([1, 2], {
        get: (t, k) =>
          k === "length" ? (lengths.length > 1 ? lengths.shift() : lengths[0]) : Reflect.get(t, k),
      });
    assert.equal(jcs(shifting(1.5, 2)), refJcs(shifting(1.5, 2)));
    for (const f of [jcs, refJcs]) assert.throws(() => f(shifting(2 ** 32, 1)), RangeError);
  });

  it("sha256Hex", async () => {
    for (let n = 0; n < 300; n += 7) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 31 + n) % 256);
      assert.equal(await sha256Hex(bytes), createHash("sha256").update(bytes).digest("hex"));
    }
  });

  it("entity tags over the parsed corpus", async () => {
    const tag = etagMaker(new Uint8Array(KEY));
    for (const [i, v] of parsed.entries()) {
      const members = { v };
      const owner = [null, undefined, "alice", "é\u{1f600}"][i % 4];
      const policy = i % 3 === 0 ? undefined : ({ read: ["public"] } as ObjectPolicy);
      const path = `/p/${i}`;
      assert.equal(
        await tag(path, members, owner, policy),
        await refEtag(path, members, owner, policy),
      );
    }
  });

  it("entity tags for a fixed key are these", async () => {
    const tag = etagMaker(new Uint8Array(KEY));
    assert.equal(
      await tag("/pets/fido", { n: 1 }, "alice", { read: ["public"] }),
      '"a1d2fc05ac9c33282d8e523875228ec971d363427567e00511106837d2e4e108"',
    );
    assert.equal(
      await tag("/a/b", {}, null, undefined),
      '"00c4d110f59fb960c63dbf09151178de7fed4e11d7e11645d164f1c72a127637"',
    );
    assert.equal(
      await tag(
        "/ü/10",
        {
          "10": 1,
          "9": [-0, 1.5, 1e21],
          __x: 'é\u{1f600}"\\\n',
          z: { b: null, a: true },
        },
        "bob",
        { read: ["owner"], write: ["public"] },
      ),
      '"bb1a597cfb2fca63c102fc84baf35efaaddb350ab3523d488c7b7982298f05ea"',
    );
  });
});
