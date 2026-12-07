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
    "#/patternProperties/^x",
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
      "x-foo": { $id: "z", $ref: "https://x", $schema: "q" },
      example: { $ref: "#/nowhere" },
      discriminator: { propertyName: "k" },
      definitions: { X: { $id: "y" } },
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
    '{"maximum":9007199254740992}',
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

describe("readVerbSchema refuses a $ref that is not a subschema of the document", () => {
  const refDoc = (ref: unknown) =>
    JSON.stringify({
      "x-foo": {},
      enum: [{}],
      default: {},
      definitions: { X: {} },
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
    "#/definitions/X",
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
