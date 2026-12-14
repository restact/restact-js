import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_SCHEMA_BYTES, MAX_SCHEMA_DEPTH, readVerbSchema } from "../src/verbSchema.ts";

// The module is pure: every case calls it with text and reads the result, so no core is built here.

const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s).length;
const DRAFT = "https://json-schema.org/draft/2020-12/schema";

// The value must read back as the text's own JSON value. Expected values with __proto__ members come from JSON.parse.
function accepted(text: string, expected: unknown = JSON.parse(text)) {
  const r = readVerbSchema(text);
  assert.equal(r.ok, true, `accepted: ${text.slice(0, 120)} (${JSON.stringify(r)})`);
  if (r.ok) assert.deepEqual(r.value, expected);
}
const ok = (v: unknown) => accepted(JSON.stringify(v), v);

// A refusal names the offending node by its RFC 6901 pointer, "" for the document.
function refusedAt(text: string, at: string) {
  const r = readVerbSchema(text);
  assert.equal(r.ok, false, `refused: ${text.slice(0, 120)}`);
  if (!r.ok) {
    assert.equal(r.at, at, `pointer for ${text.slice(0, 120)}`);
    assert.equal(typeof r.reason, "string");
    assert.ok(r.reason.length > 0, "a reason is given");
  }
}
const refusedJ = (v: unknown, at: string) => refusedAt(JSON.stringify(v), at);

// n nested objects, the innermost {}, so the depth is n.
function nest(n: number): unknown {
  let v: unknown = {};
  for (let i = 1; i < n; i++) v = { not: v };
  return v;
}
// k nested arrays, the innermost [].
function arrNest(k: number): unknown {
  let v: unknown = [];
  for (let i = 1; i < k; i++) v = [v];
  return v;
}
// A document of exactly n UTF-8 bytes, padded with two-byte characters (and one ASCII one when n needs it).
function padded(n: number): string {
  const room = n - bytes('{"description":""}');
  const text = `{"description":"${"é".repeat(Math.floor(room / 2))}${room % 2 ? "a" : ""}"}`;
  assert.equal(bytes(text), n);
  return text;
}
// The largest text build(n) makes that still fits the bound.
function fit(build: (n: number) => string): string {
  let n = 1;
  while (bytes(build(n + 1)) <= MAX_SCHEMA_BYTES) n++;
  return build(n);
}
function within(ms: number, fn: () => void) {
  const t = performance.now();
  fn();
  const took = performance.now() - t;
  assert.ok(took < ms, `took ${took.toFixed(0)} ms, the limit is ${ms} ms`);
}

describe("the bounds", () => {
  it("are 8192 bytes and 60 levels", () => {
    assert.equal(MAX_SCHEMA_BYTES, 8192);
    assert.equal(MAX_SCHEMA_DEPTH, 60);
  });
});

describe("readVerbSchema accepts", () => {
  it("the boolean schemas and the empty object", () => {
    ok(true);
    ok(false);
    ok({});
  });

  it("a realistic schema", () => {
    ok({
      $schema: DRAFT,
      type: "object",
      properties: {
        name: { type: "string", minLength: 1 },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["name"],
      additionalProperties: false,
    });
  });

  it("a local $ref to $defs and a $ref to the root", () => {
    ok({ $defs: { Item: { type: "string" } }, items: { $ref: "#/$defs/Item" } });
    ok({ properties: { child: { $ref: "#" } } });
  });

  for (const [ref, name] of [
    ["#/$defs/a~1b", "a/b"],
    ["#/$defs/a~0b", "a~b"],
    ["#/$defs/a%20b", "a b"],
    ["#/$defs/%C3%A9", "é"],
  ] as const) {
    it(`resolves the escaped target ${ref}`, () => {
      ok({ $defs: { [name]: { type: "string" } }, items: { $ref: ref } });
    });
  }

  for (const ref of [
    "#/allOf/0",
    "#/prefixItems/0",
    "#/dependentSchemas/a",
    "#/$defs/T",
    "#/properties/a/items",
    "#/not",
    "#/if",
    "#/contentSchema",
    "#/unevaluatedProperties",
    "#/patternProperties/%5Ex",
  ]) {
    it(`resolves a $ref to the schema position ${ref}`, () => {
      ok({
        allOf: [{ type: "string" }],
        prefixItems: [{}],
        dependentSchemas: { a: {} },
        $defs: { T: true },
        properties: { a: { items: {} } },
        not: {},
        if: {},
        contentSchema: {},
        unevaluatedProperties: {},
        patternProperties: { "^x": {} },
        items: { $ref: ref },
      });
    });
  }

  it("an integer spelled 1.0 and a type list", () => {
    accepted('{"minLength": 1.0}', { minLength: 1 });
    ok({ type: ["string", "null"] });
  });

  it("unknown keywords holding keyword-shaped data, which are not checked", () => {
    ok({
      "x-foo": { $ref: "https://x", $schema: "q", $dynamicRef: "#a", $vocabulary: {}, $comment: 1 },
      example: { $ref: "#/nowhere" },
      discriminator: { propertyName: "k" },
      nullable: true,
    });
  });

  it("data keywords holding keyword-shaped values", () => {
    ok({
      enum: [{ $ref: "https://x" }],
      const: { $ref: "https://x" },
      default: { $id: "q" },
      examples: [{ $schema: "x" }],
    });
  });

  it("keyword-shaped property names", () => {
    accepted(
      '{"properties":{"$id":{},"$ref":{},"$schema":{},"__proto__":{},"constructor":{},"toString":{}},"required":["$id","__proto__"]}',
    );
  });

  it("a __proto__ property reached through a $ref, as an own member", () => {
    const r = readVerbSchema(
      '{"properties":{"__proto__":{"type":"string"}},"items":{"$ref":"#/properties/__proto__"}}',
    );
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const props = (r.value as { properties: object }).properties;
    assert.ok(Object.hasOwn(props, "__proto__"), "__proto__ is an own member");
    assert.equal(Object.getPrototypeOf(props), Object.prototype);
    assert.equal(({} as Record<string, unknown>).type, undefined, "no prototype was touched");
  });

  it("a root __proto__ unknown keyword, without touching Object.prototype", () => {
    const r = readVerbSchema('{"__proto__":{"polluted":true}}');
    assert.equal(r.ok, true);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("cycles that pass through another keyword", () => {
    ok({ allOf: [{ $ref: "#" }] });
    ok({ properties: { next: { $ref: "#" } } });
    ok({ $defs: { A: { type: "string" }, B: { $ref: "#/$defs/A" } }, $ref: "#/$defs/B" });
  });

  it("integers at the safe-integer limits", () => {
    accepted('{"maximum": 9007199254740991}');
    accepted('{"minimum": -9007199254740991}');
  });

  // The draft reads a schema as I-JSON: a number is its nearest binary64, and the data plane's integer check
  // does not apply to a schema.
  for (const text of [
    '{"maximum":9007199254740992}',
    '{"minimum":-9007199254740992}',
    '{"maximum":9007199254740993}',
    '{"maximum":12345678901234567890}',
    '{"maximum":1e300}',
    '{"maximum":1.7976931348623157e308}',
    '{"minimum":-1.7976931348623157e308}',
    '{"enum":[9007199254740993]}',
    '{"default":{"n":[18014398509481985]}}',
  ]) {
    it(`a large number is accepted and reads as binary64: ${text}`, () => accepted(text));
  }

  it("a valid surrogate pair, raw and escaped", () => {
    accepted(`{"description":"${String.fromCodePoint(0x1f600)} \\ud83d\\ude00"}`);
  });

  it("U+0000 in a string and a negative zero", () => {
    accepted('{"description":"a\\u0000b"}');
    const r = readVerbSchema('{"minimum":-0}');
    assert.equal(r.ok, true);
    if (r.ok) assert.ok(Object.is((r.value as { minimum: number }).minimum, 0), "reads as 0");
  });

  it("a schema nested to exactly the depth bound", () => {
    ok(nest(MAX_SCHEMA_DEPTH));
    ok({ default: arrNest(MAX_SCHEMA_DEPTH - 1) });
  });

  it("a document of exactly the byte bound, whose UTF-16 length is below it", () => {
    const text = padded(MAX_SCHEMA_BYTES);
    assert.ok(text.length < MAX_SCHEMA_BYTES);
    accepted(text);
  });
});

describe("readVerbSchema refuses what I-JSON forbids", () => {
  for (const text of [
    '{"a":1,"\\u0061":2}', // repeated once the escape is decoded
    '{"properties":{"a":{},"a":{}}}',
    '{"maximum":1.8e308}',
    '{"maximum":-1e999}',
    '{"description":"\\ud83d"}',
    '{"description":"\\ude00\\ud83d"}',
  ]) {
    it(text, () => refusedAt(text, ""));
  }
});

describe("readVerbSchema refuses a document that is not a schema", () => {
  for (const text of ["5", '"s"', "null", "[]"]) {
    it(`the root ${text}`, () => refusedAt(text, ""));
  }

  for (const text of [
    "{",
    '{"a":1,}',
    " ",
    '{"type":"string","type":"object"}',
    '{"properties":{"a":{"x":1,"x":2}}}',
    '{"maximum":1e400}',
    '{"minimum":-1e400}',
    '{"description":"\\ud800"}',
    '{"properties":{"\\udc00":{}}}',
  ]) {
    it(`not JSON to this reader: ${text}`, () => refusedAt(text, ""));
  }

  it("one byte over the size bound", () => {
    refusedAt(padded(MAX_SCHEMA_BYTES + 1), "");
  });

  it("one level over the depth bound", () => {
    refusedJ(nest(MAX_SCHEMA_DEPTH + 1), "");
    refusedJ({ default: arrNest(MAX_SCHEMA_DEPTH) }, "");
  });

  it("8192 bytes of [ without throwing", () => {
    refusedAt("[".repeat(MAX_SCHEMA_BYTES), "");
  });
});

describe("readVerbSchema refuses $schema", () => {
  for (const v of [
    "http://json-schema.org/draft-07/schema#",
    "https://json-schema.org/draft/2020-12/schema#",
    5,
  ]) {
    it(`the root value ${JSON.stringify(v)}`, () => refusedJ({ $schema: v }, "/$schema"));
  }
  it("below the root, even with the right URI", () => {
    refusedJ({ properties: { a: { $schema: DRAFT } } }, "/properties/a/$schema");
  });
});

describe("readVerbSchema refuses the identifier keywords", () => {
  const values: Record<string, unknown> = {
    $id: "urn:x",
    $anchor: "a",
    $dynamicAnchor: "a",
    $dynamicRef: "#a",
    $vocabulary: {},
  };
  const places: [string, (kw: string, v: unknown) => unknown][] = [
    ["", (kw, v) => ({ [kw]: v })],
    ["/properties/a", (kw, v) => ({ properties: { a: { [kw]: v } } })],
    ["/$defs/d", (kw, v) => ({ $defs: { d: { [kw]: v } } })],
    ["/items", (kw, v) => ({ items: { [kw]: v } })],
    ["/allOf/0", (kw, v) => ({ allOf: [{ [kw]: v }] })],
    ["/contentSchema", (kw, v) => ({ contentSchema: { [kw]: v } })],
  ];
  for (const [kw, v] of Object.entries(values)) {
    for (const [at, build] of places) {
      it(`${kw} at ${at || "the root"}`, () => refusedJ(build(kw, v), `${at}/${kw}`));
    }
  }
  it("escapes ~ and / in the pointer of a property name", () => {
    refusedJ({ properties: { "a/b": { $id: "x" } } }, "/properties/a~1b/$id");
    refusedJ({ properties: { "a~b": { $id: "x" } } }, "/properties/a~0b/$id");
  });
});

// The identifier rule: a member that is neither a schema keyword nor a data keyword is searched, at any depth
// within objects and arrays, for an object with a member named $id, $anchor or $dynamicAnchor.
describe("readVerbSchema refuses an identifier hidden in a member that is not a keyword of the profile", () => {
  const names = ["$id", "$anchor", "$dynamicAnchor"];
  const holders: [string, (inner: unknown) => unknown, string][] = [
    ["an unknown keyword's object", (i) => ({ "x-foo": i }), "/x-foo"],
    ["an unknown keyword's nested object", (i) => ({ "x-foo": { a: { b: i } } }), "/x-foo/a/b"],
    ["an unknown keyword's array", (i) => ({ "x-foo": [i] }), "/x-foo/0"],
    ["an unknown keyword's nested array", (i) => ({ "x-foo": [[{ a: [i] }]] }), "/x-foo/0/0/a/0"],
    [
      "a data keyword inside an unknown keyword",
      (i) => ({ "x-foo": { enum: [i] } }),
      "/x-foo/enum/0",
    ],
    [
      "an unknown keyword beside known ones",
      (i) => ({ contentMediaType: "x", $comment: "c", unevaluatedFoo: i }),
      "/unevaluatedFoo",
    ],
    [
      "an unknown keyword in a nested schema",
      (i) => ({ properties: { a: { "x-foo": i } } }),
      "/properties/a/x-foo",
    ],
    [
      "an unknown keyword under $defs",
      (i) => ({ $defs: { d: { allOf: [{ "x-foo": i }] } } }),
      "/$defs/d/allOf/0/x-foo",
    ],
  ];
  for (const name of names) {
    for (const [what, build, at] of holders) {
      it(`${name} in ${what}`, () => {
        const text = JSON.stringify(build({ [name]: "v" }));
        const r = readVerbSchema(text);
        assert.equal(r.ok, false, text);
        // The pointer is the identifier member itself, not the unknown keyword that holds it.
        if (!r.ok) assert.equal(r.at, `${at}/${name}`);
      });
    }
    it(`${name} with a non-string value is still an identifier member`, () => {
      refusedJ({ "x-foo": { [name]: 5 } }, `/x-foo/${name}`);
    });
  }

  it("the same shapes without the identifier are accepted, so only the scan refuses", () => {
    ok({ "x-foo": { a: [{ b: 1 }] }, properties: { a: { "x-bar": [[{ id: "ok" }]] } } });
  });

  it("an identifier inside const, default, enum and examples is data and is accepted", () => {
    for (const kw of ["const", "default"])
      ok({ [kw]: { $id: "x", $anchor: "a", $dynamicAnchor: "b" } });
    for (const kw of ["enum", "examples"])
      ok({ [kw]: [{ $id: "x", n: [{ $anchor: "a" }] }, { $dynamicAnchor: "b" }] });
    ok({ properties: { a: { default: { $id: "x" }, examples: [{ $anchor: "a" }] } } });
  });

  it("an identifier as a property name under properties is a name and is accepted", () => {
    ok({
      properties: { $id: { type: "string" }, $anchor: {}, $dynamicAnchor: true },
      required: ["$id"],
      patternProperties: { "^x": {}, $id: {} },
      $defs: { $id: {}, $anchor: {} },
      dependentSchemas: { $id: {} },
    });
  });
});

describe("readVerbSchema refuses the keywords of earlier drafts", () => {
  const values: Record<string, unknown> = {
    definitions: {},
    dependencies: {},
    additionalItems: false,
    id: "x",
    $recursiveAnchor: true,
    $recursiveRef: "#",
  };
  const places: [string, (kw: string, v: unknown) => unknown][] = [
    ["", (kw, v) => ({ [kw]: v })],
    ["/properties/a", (kw, v) => ({ properties: { a: { [kw]: v } } })],
    ["/$defs/d", (kw, v) => ({ $defs: { d: { [kw]: v } } })],
    ["/items", (kw, v) => ({ items: { [kw]: v } })],
    ["/oneOf/0", (kw, v) => ({ oneOf: [{ [kw]: v }] })],
  ];
  for (const [kw, v] of Object.entries(values)) {
    for (const [at, build] of places) {
      it(`${kw} at ${at || "the root"}`, () => refusedJ(build(kw, v), `${at}/${kw}`));
    }
    it(`${kw} as a property name, a required name and inside data keywords is accepted`, () => {
      ok({
        properties: { [kw]: { type: "string" } },
        required: [kw],
        default: { [kw]: v },
        const: { [kw]: v },
        enum: [{ [kw]: v }],
        examples: [{ [kw]: v }],
      });
    });
    it(`${kw} inside an unknown keyword is accepted, as it is not a keyword of a schema position there`, () => {
      ok({ "x-foo": { [kw]: v } });
    });
  }
});

describe("readVerbSchema $ref characters follow the RFC 3986 fragment rule", () => {
  const withDef = (name: string, ref: string) =>
    JSON.stringify({ $defs: { [name]: {} }, items: { $ref: ref } });

  // Each name would resolve if the raw character were allowed, so only the character rule refuses.
  for (const [label, name, ref] of [
    ["a raw space", "a b", "#/$defs/a b"],
    ["a raw double quote", 'a"b', '#/$defs/a"b'],
    ["a raw <", "a<b", "#/$defs/a<b"],
    ["a raw >", "a>b", "#/$defs/a>b"],
    ["a raw {", "a{b", "#/$defs/a{b"],
    ["a raw }", "a}b", "#/$defs/a}b"],
    ["a raw [", "a[b", "#/$defs/a[b"],
    ["a raw ]", "a]b", "#/$defs/a]b"],
    ["a raw backslash", "a\\b", "#/$defs/a\\b"],
    ["a raw ^", "a^b", "#/$defs/a^b"],
    ["a raw backtick", "a`b", "#/$defs/a`b"],
    ["a raw |", "a|b", "#/$defs/a|b"],
    ["a second #", "a#b", "#/$defs/a#b"],
    ["a raw non-ASCII character", "é", "#/$defs/é"],
    ["a raw astral character", "\u{1f600}", "#/$defs/\u{1f600}"],
    ["a raw tab", "a\tb", "#/$defs/a\tb"],
    ["a raw newline", "a\nb", "#/$defs/a\nb"],
    ["a raw DEL", "a\x7fb", "#/$defs/a\x7fb"],
  ] as const) {
    it(`refuses ${label}`, () => refusedAt(withDef(name, ref), "/items/$ref"));
  }

  for (const [label, name, ref] of [
    ["%20", "a b", "#/$defs/a%20b"],
    ["%22", 'a"b', "#/$defs/a%22b"],
    ["%3C", "a<b", "#/$defs/a%3Cb"],
    ["%7B", "a{b", "#/$defs/a%7Bb"],
    ["%5C", "a\\b", "#/$defs/a%5Cb"],
    ["%23", "a#b", "#/$defs/a%23b"],
    ["%C3%A9", "é", "#/$defs/%C3%A9"],
    ["%c3%a9 in lower case", "é", "#/$defs/%c3%a9"],
    ["%F0%9F%98%80", "\u{1f600}", "#/$defs/%F0%9F%98%80"],
    ["%7E1 for a name holding /", "a/b", "#/$defs/a%7E1b"],
    ["%7e0 for a name holding ~", "a~b", "#/$defs/a%7e0b"],
    ["%25 for a name holding %", "a%b", "#/$defs/a%25b"],
    ["%252F for a name holding the text %2F", "a%2Fb", "#/$defs/a%252Fb"],
  ] as const) {
    it(`decodes ${label} and resolves`, () => accepted(withDef(name, ref)));
  }

  it("allows the raw sub-delims, :, @ and ? that the fragment rule names", () => {
    const name = "a!$&'()*+,;=:@?-._b";
    accepted(withDef(name, "#/$defs/" + name));
  });

  it("refuses a % followed by one hex digit, and bytes that are not UTF-8", () => {
    refusedAt(withDef("a%", "#/$defs/a%"), "/items/$ref");
    refusedAt(withDef("a%4", "#/$defs/a%4"), "/items/$ref");
    refusedAt(withDef("\u{fffd}", "#/$defs/%C3"), "/items/$ref");
  });
});

describe("readVerbSchema refuses %2F in a $ref, so / in a name is written ~1", () => {
  // The target is reachable only if the encoded / were split as a separator, so only the %2F rule refuses.
  const doc = (ref: string) =>
    JSON.stringify({ $defs: { a: { properties: { b: {} } } }, items: { $ref: ref } });
  for (const ref of [
    "#/$defs/a%2Fproperties/b",
    "#/$defs/a%2fproperties/b",
    "#/$defs/a%2Fproperties%2Fb",
  ]) {
    it(`refuses ${ref}`, () => refusedAt(doc(ref), "/items/$ref"));
  }
  it("addresses a name holding / with ~1", () => {
    accepted(
      JSON.stringify({
        $defs: { "a/b": { properties: { c: {} } } },
        items: { $ref: "#/$defs/a~1b/properties/c" },
      }),
    );
  });
});

// The draft's floor: a server MUST NOT refuse, under its size or depth bound, a schema of at most 4096 bytes
// percent-encoded that nests at most 32 levels.
describe("the draft's floor", () => {
  const encoded = (s: string) => encodeURIComponent(s).length;
  it("reads a 32-level schema of exactly 4096 percent-encoded bytes", () => {
    const build = (pad: number) => {
      let v: unknown = { description: "a".repeat(pad) };
      for (let i = 1; i < 32; i++) v = { not: v };
      return JSON.stringify(v);
    };
    let pad = 0;
    while (encoded(build(pad + 1)) <= 4096) pad++;
    const text = build(pad);
    assert.equal(encoded(text), 4096);
    accepted(text);
  });
  it("reads a 32-level schema of arrays and objects within 4096 encoded bytes", () => {
    let v: unknown = { default: [] }; // level 2
    for (let i = 0; i < 15; i++) v = { allOf: [v] }; // two levels each: 32 in all
    const text = JSON.stringify(v);
    assert.ok(encoded(text) <= 4096, "the schema is within the floor's encoded size");
    accepted(text);
  });
  it("the bounds are at or above the floor", () => {
    assert.ok(MAX_SCHEMA_BYTES >= 4096);
    assert.ok(MAX_SCHEMA_DEPTH >= 32);
  });
});

describe("readVerbSchema refuses a $ref that is not a subschema of the document", () => {
  const refDoc = (ref: unknown) =>
    JSON.stringify({
      "x-foo": {},
      enum: [{}],
      default: {},
      examples: [{}],
      allOf: [{}],
      properties: { a: { description: "d" } },
      // Members named like the escaped refs below, so a lax resolver that skips the escape rules would find them.
      $defs: {
        a: {},
        "a~2": {},
        "a~": {},
        "a%": {},
        "a%zz": {},
        "a%2z": {},
        "%FF": {},
        "%C3": {},
      },
      // Decoded forms of #/%FF and #/%C3 as a lenient decoder would produce them.
      "\u00ff": {},
      "\u00c3": {},
      "\ufffd": {},
      items: { $ref: ref },
    });
  for (const ref of [
    "https://example.com/s.json",
    "other.json#/x",
    "#foo",
    5,
    "#/",
    "#/$defs/missing",
    "#/properties/a/description",
    "#/x-foo",
    "#/enum/0",
    "#/default",
    "#/definitions/X", // definitions is not a keyword this profile resolves through
    "#/properties",
    "#/examples/0",
    "#/allOf/00",
    "#/allOf/+0",
    "#/allOf/1",
    "#/allOf/0/x",
    "#/properties/constructor",
    "#/properties/__proto__",
    "#/$defs/toString",
    "#/$defs/a~2",
    "#/$defs/a~",
    "#/$defs/a%",
    "#/$defs/a%zz",
    "#/$defs/a%2z",
    "#/%FF",
    "#/%C3",
  ]) {
    it(JSON.stringify(ref), () => refusedAt(refDoc(ref), "/items/$ref"));
  }
});

describe("readVerbSchema refuses a cycle of $ref alone", () => {
  const cycles: [string, string][] = [
    ["a root that refers to itself", '{"$ref":"#"}'],
    ["a root with a type that refers to itself", '{"type":"object","$ref":"#"}'],
    ["a root with $schema that refers to itself", `{"$schema":"${DRAFT}","$ref":"#"}`],
    ["a definition that leads back to the root", '{"$ref":"#/$defs/A","$defs":{"A":{"$ref":"#"}}}'],
    [
      "two definitions that refer to each other",
      '{"$defs":{"A":{"$ref":"#/$defs/B"},"B":{"$ref":"#/$defs/A"}},"properties":{"x":{"$ref":"#/$defs/A"}}}',
    ],
    [
      "an unreachable definition that refers to itself",
      '{"$defs":{"A":{"title":"t","$ref":"#/$defs/A"}}}',
    ],
  ];
  for (const [name, text] of cycles) {
    it(name, () => {
      const r = readVerbSchema(text);
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(r.at, /\/\$ref$/, "the pointer names a $ref member");
    });
  }
});

// A dependentRequired member name is a property name, as a name under properties is; its values are scanned.
describe("readVerbSchema reads dependentRequired member names as property names", () => {
  it("accepts the example with an identifier name beside the property it names", () => {
    ok({
      type: "object",
      properties: { $id: { type: "string" }, a: {} },
      dependentRequired: { $id: ["a"] },
    });
  });

  it("accepts $id, $anchor and $dynamicAnchor as names alongside ordinary ones", () => {
    ok({
      properties: { $id: {}, $anchor: {}, $dynamicAnchor: {}, a: {}, b: {} },
      dependentRequired: {
        a: ["b"],
        $id: ["a", "$anchor"],
        $anchor: ["$dynamicAnchor"],
        $dynamicAnchor: [],
      },
    });
  });

  it("accepts an identifier name nested in a verb's definitions", () => {
    ok({ $defs: { X: { properties: { $id: {}, a: {} }, dependentRequired: { $id: ["a"] } } } });
  });

  const malformed: [string, unknown][] = [
    ["a member holding a string", { $id: "a" }],
    ["a member holding an object", { $id: { $id: "x" } }],
    ["a member holding an array of non-strings", { $id: [1] }],
    ["a member holding an array with an object", { $id: [{ $id: "x" }] }],
    ["a member holding a repeated name", { $id: ["a", "a"] }],
    ["a member holding null", { a: null }],
  ];
  for (const [name, v] of malformed) {
    it(`still refuses ${name}`, () => refusedJ({ dependentRequired: v }, "/dependentRequired"));
  }
  it("still refuses a value that is not an object", () => {
    refusedJ({ dependentRequired: ["a"] }, "/dependentRequired");
    refusedJ({ dependentRequired: "a" }, "/dependentRequired");
    refusedJ({ dependentRequired: null }, "/dependentRequired");
  });

  it("keeps the rule for every other member that is not a keyword", () => {
    refusedJ({ "x-foo": { $id: "x" }, dependentRequired: { $id: ["a"] } }, "/x-foo/$id");
  });

  it("skips only the keyword's own names, not any member called dependentRequired", () => {
    refusedJ({ "x-meta": { dependentRequired: { $id: ["a"] } } }, "/x-meta/dependentRequired/$id");
    refusedJ(
      { "x-meta": [{ dependentRequired: { $anchor: ["a"] } }] },
      "/x-meta/0/dependentRequired/$anchor",
    );
    refusedJ(
      { properties: { dependentRequired: { $id: "x" } } },
      "/properties/dependentRequired/$id",
    );
    ok({ properties: { dependentRequired: { properties: { $id: {} } } } });
    ok({ const: { dependentRequired: { $id: 1 } } });
  });
});

describe("readVerbSchema refuses a keyword value of the wrong shape", () => {
  const oneSchema = [
    "items",
    "contains",
    "additionalProperties",
    "propertyNames",
    "if",
    "then",
    "else",
    "not",
    "unevaluatedItems",
    "unevaluatedProperties",
    "contentSchema",
  ];
  for (const kw of oneSchema) {
    it(`${kw} holding 5`, () => refusedJ({ [kw]: 5 }, `/${kw}`));
  }
  it("items holding the tuple array of earlier drafts", () => refusedJ({ items: [{}] }, "/items"));

  for (const kw of ["$defs", "properties", "patternProperties", "dependentSchemas"]) {
    it(`${kw} holding a member that is not a schema`, () =>
      refusedJ({ [kw]: { a: 5 } }, `/${kw}/a`));
    it(`${kw} holding an array`, () => refusedJ({ [kw]: [5] }, `/${kw}`));
  }
  for (const kw of ["prefixItems", "allOf", "anyOf", "oneOf"]) {
    it(`${kw} holding an array with a non-schema`, () => refusedJ({ [kw]: [5] }, `/${kw}/0`));
    it(`${kw} holding 5`, () => refusedJ({ [kw]: 5 }, `/${kw}`));
    it(`${kw} holding an empty array`, () => refusedJ({ [kw]: [] }, `/${kw}`));
  }

  const scalars: [string, Record<string, unknown>][] = [
    ["type as a misspelt name", { type: "strnig" }],
    ["type as an empty array", { type: [] }],
    ["type with a repeated name", { type: ["string", "string"] }],
    ["type with a non-string name", { type: ["string", 5] }],
    ["required as a string", { required: "a" }],
    ["required with a repeated name", { required: ["a", "a"] }],
    ["dependentRequired holding a string", { dependentRequired: { a: "b" } }],
    ["dependentRequired holding a repeated name", { dependentRequired: { a: ["b", "b"] } }],
    ["minLength below 0", { minLength: -1 }],
    ["minLength fractional", { minLength: 1.5 }],
    ["multipleOf 0", { multipleOf: 0 }],
    ["multipleOf below 0", { multipleOf: -1 }],
    ["maximum as a string", { maximum: "1" }],
    ["uniqueItems as a string", { uniqueItems: "yes" }],
    ["pattern as a number", { pattern: 5 }],
    ["enum as an object", { enum: {} }],
    ["examples as an object", { examples: {} }],
    ["title as a number", { title: 1 }],
  ];
  for (const [name, v] of scalars) {
    // the keyword's own location, as the ADR names it for a keyword refusal
    it(name, () => refusedJ(v, `/${Object.keys(v)[0]}`));
  }

  it("names a deep location", () => {
    refusedJ({ $defs: { X: { properties: { y: { items: 5 } } } } }, "/$defs/X/properties/y/items");
  });
});

describe("readVerbSchema stays cheap on input built to make a check expensive", () => {
  it("accepts a ladder of definitions that each refer twice to the next, without expanding it", () => {
    const text = fit((n) => {
      const defs: Record<string, unknown> = {};
      for (let i = 0; i < n; i++) {
        const next = { $ref: `#/$defs/d${i + 1}` };
        defs[`d${i}`] = i === n - 1 ? {} : { allOf: [next, { ...next }] };
      }
      return JSON.stringify({ $defs: defs, $ref: "#/$defs/d0" });
    });
    assert.ok(text.length > 4000, "the ladder is long");
    within(250, () => accepted(text));
  });

  const chain = (closed: boolean) => (n: number) => {
    const defs: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) {
      const last = closed ? { $ref: "#/$defs/d0" } : {};
      defs[`d${i}`] = i === n - 1 ? last : { $ref: `#/$defs/d${i + 1}` };
    }
    return JSON.stringify({ $defs: defs, $ref: "#/$defs/d0" });
  };
  it("accepts a long chain of $ref ending in a schema", () => {
    const text = fit(chain(false));
    within(250, () => accepted(text));
  });
  it("refuses the same chain closed into a cycle", () => {
    const text = fit(chain(true));
    within(250, () => assert.equal(readVerbSchema(text).ok, false));
  });

  it("accepts a wide properties object of empty schemas", () => {
    const text = fit((n) => {
      const props: Record<string, unknown> = {};
      for (let i = 0; i < n; i++) props[`p${i}`] = {};
      return JSON.stringify({ properties: props });
    });
    within(250, () => accepted(text));
  });

  it("refuses 8192 bytes of [ quickly and without throwing", () => {
    within(250, () => refusedAt("[".repeat(MAX_SCHEMA_BYTES), ""));
  });
});
