// ADR 0041: the input_schema and output_schema parameters of POST /act/modules, through core.fetch.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ok } from "./dataPlane.helpers.ts";
import {
  deploy,
  discovery,
  entryFor,
  member,
  putCode,
  putPolicy,
  ROUTE,
  rig,
  SRC2,
  stored,
  VERB,
} from "./deploy.helpers.ts";
import { assertProblem, keepStrict } from "./helpers.ts";
import { put, putFn } from "./invoke.helpers.ts";

type Rig = ReturnType<typeof rig>;
const enc = encodeURIComponent;
const S1 = { type: "object", properties: { n: { type: "integer", minimum: 0 } }, required: ["n"] };
const S2 = { type: "array", items: { $ref: "#" }, description: "é, +, & and #" };
const both = (i: unknown, o: unknown) =>
  `input_schema=${enc(JSON.stringify(i))}&output_schema=${enc(JSON.stringify(o))}`;
const one = (name: string, text: string) => `${name}=${enc(text)}`;
const nest = (n: number): unknown => {
  let v: unknown = {};
  for (let i = 1; i < n; i++) v = { not: v };
  return v;
};

// A refused deploy: 400, the parameter named in the detail and errors[].source.parameter, nothing stored.
// A schema parameter also gets a control, a valid value deploying, so the refusal is not today's "unrecognized
// parameter" 400 under another name.
async function refused(r: Rig, res: Response, param: string) {
  if (param.endsWith("_schema")) {
    const c = await deploy(rig(), ROUTE, { as: "alice", query: `${param}=%7B%7D` });
    assert.equal(c.status, 201, `a valid ${param} deploys: ${await c.text()}`);
  }
  const b = await assertProblem(res, 400, "invalid-input");
  assert.match(String(b.detail), new RegExp(param), "the detail names the parameter");
  const errs = b.errors as { source?: { parameter?: string } }[] | undefined;
  assert.ok(
    Array.isArray(errs) && errs.some((e) => e.source?.parameter === param),
    `errors[].source.parameter names ${param}`,
  );
  assert.deepEqual(await stored(r), [], "nothing was deployed");
  return b;
}

const decls = async (r: Rig) =>
  ((await stored(r))[0] as { declarations: Record<string, unknown> }).declarations;
const verbOf = (e: Record<string, unknown> | undefined) =>
  (e?.verb ?? e) as Record<string, unknown>;
const metaOf = async (r: Rig, as = "alice") =>
  (await (await r.call("GET", `${VERB}/meta`, { as })).json()) as Record<string, unknown>;

// The same value must come back from the record, discovery, meta and the deploy answer.
async function assertReflected(r: Rig, key: string, want: unknown, answer?: unknown) {
  assert.deepEqual((await decls(r))[key], want, "stored");
  assert.deepEqual(member(await entryFor(r, ROUTE, "alice"), key), want, "discovery");
  assert.deepEqual(member(await metaOf(r), key), want, "meta");
  if (answer !== undefined)
    assert.deepEqual(member(answer as Record<string, unknown>, key), want, "deploy answer");
}
async function assertNone(r: Rig, key: string) {
  assert.equal(key in (await decls(r)), false, "stored");
  const e = await entryFor(r, ROUTE, "alice");
  assert.equal(key in verbOf(e), false, "discovery");
  assert.equal(key in verbOf(await metaOf(r)), false, "meta");
}

describe("POST /act/modules: input_schema and output_schema", () => {
  it("accepts both with 201 and reflects them in the record, discovery, meta and the answer", async () => {
    const r = rig();
    const res = await deploy(r, ROUTE, { as: "alice", query: both(S1, S2) });
    assert.equal(res.status, 201, await res.clone().text());
    const answer = await res.json();
    await assertReflected(r, "inputSchema", S1, answer);
    await assertReflected(r, "outputSchema", S2, answer);
  });

  it("deploys a dependentRequired whose member name is $id", async () => {
    const r = rig();
    const s = {
      type: "object",
      properties: { $id: { type: "string" }, a: {} },
      dependentRequired: { $id: ["a"] },
    };
    const res = await deploy(r, ROUTE, {
      as: "alice",
      query: one("input_schema", JSON.stringify(s)),
    });
    assert.equal(res.status, 201, await res.clone().text());
    await assertReflected(r, "inputSchema", s, await res.json());
  });

  it("refuses a dependentRequired member that is not an array of strings", async () => {
    const r = rig();
    const s = { properties: { $id: {} }, dependentRequired: { $id: { $id: "x" } } };
    await refused(
      r,
      await deploy(r, ROUTE, { as: "alice", query: one("input_schema", JSON.stringify(s)) }),
      "input_schema",
    );
  });

  it("reflects the boolean schemas as booleans", async () => {
    const r = rig();
    const res = await deploy(r, ROUTE, {
      as: "alice",
      query: "input_schema=true&output_schema=false",
    });
    assert.equal(res.status, 201, await res.clone().text());
    await assertReflected(r, "inputSchema", true);
    await assertReflected(r, "outputSchema", false);
  });

  for (const [name, query] of [
    ["no parameter", ""],
    ["empty values", "input_schema=&output_schema="],
  ] as const) {
    it(`declares none with ${name}: no member at all`, async () => {
      const r = rig();
      assert.equal((await deploy(r, ROUTE, { as: "alice", query })).status, 201);
      await assertNone(r, "inputSchema");
      await assertNone(r, "outputSchema");
    });
  }

  it("decodes a raw + as a space and %2B as a plus, as the README documents", async () => {
    const spaced = rig();
    const q = "%7B%22pattern%22%3A%22a+b%22%7D";
    assert.equal(
      (await deploy(spaced, ROUTE, { as: "alice", query: `input_schema=${q}` })).status,
      201,
    );
    assert.deepEqual((await decls(spaced)).inputSchema, { pattern: "a b" });
    const plus = rig();
    const q2 = "%7B%22pattern%22%3A%22a%2Bb%22%7D";
    assert.equal(
      (await deploy(plus, ROUTE, { as: "alice", query: `input_schema=${q2}` })).status,
      201,
    );
    assert.deepEqual((await decls(plus)).inputSchema, { pattern: "a+b" });
  });

  // the cases restact-conformance's OPT/VERB-SCHEMAS-02 sends
  for (const text of [
    "5",
    "null",
    "{",
    '{"$ref":"https://example.com/s.json"}',
    '{"$id":"urn:x"}',
    '{"properties":{"a":{"$id":"urn:x"}}}',
    '{"$ref":"#/$defs/missing"}',
    '{"properties":{"x":{"const":{"type":"string"}}},"$ref":"#/properties/x/const"}',
    '{"x-k":{"type":"string"},"$ref":"#/x-k"}',
    '{"$ref":"#a"}',
    '{"$schema":"http://json-schema.org/draft-07/schema#"}',
    '{"properties":{"a":{"$schema":"https://json-schema.org/draft/2020-12/schema"}}}',
    '{"$anchor":"a"}',
    '{"$dynamicAnchor":"a"}',
    '{"$dynamicRef":"#a"}',
    '{"$vocabulary":{}}',
    // the approved draft's rules (restact/restact-js#580): identifiers hidden in other members, earlier-draft
    // keywords, the $ref character and %2F rules. Each document would be accepted without that one rule.
    '{"x-foo":{"$id":"urn:x"}}',
    '{"x-foo":[[{"$anchor":"a"}]]}',
    '{"x-foo":{"enum":[{"$dynamicAnchor":"a"}]}}',
    '{"definitions":{}}',
    '{"dependencies":{}}',
    '{"properties":{"a":{"additionalItems":false}}}',
    '{"id":"x"}',
    '{"$recursiveAnchor":true}',
    '{"$recursiveRef":"#"}',
    '{"$defs":{"a b":{}},"items":{"$ref":"#/$defs/a b"}}',
    '{"$defs":{"é":{}},"items":{"$ref":"#/$defs/é"}}',
    '{"$defs":{"a":{"properties":{"b":{}}}},"items":{"$ref":"#/$defs/a%2Fproperties/b"}}',
    '{"$defs":{"a":{"properties":{"b":{}}}},"items":{"$ref":"#/$defs/a%2fproperties/b"}}',
  ]) {
    it(`refuses input_schema ${text}`, async () => {
      const r = rig();
      await refused(
        r,
        await deploy(r, ROUTE, { as: "alice", query: one("input_schema", text) }),
        "input_schema",
      );
    });
  }
  // I-JSON reading: a number beyond the safe integers is its nearest binary64, not a refusal.
  it("accepts large numbers and reflects them as binary64 in the record, discovery and meta", async () => {
    const r = rig();
    const text =
      '{"maximum":9007199254740993,"minimum":-12345678901234567890,"default":{"n":1e300}}';
    const res = await deploy(r, ROUTE, { as: "alice", query: one("input_schema", text) });
    assert.equal(res.status, 201, await res.clone().text());
    await assertReflected(r, "inputSchema", JSON.parse(text), await res.json());
  });

  it("still refuses a number outside binary64, a repeated member name and an unpaired surrogate", async () => {
    const BS = String.fromCharCode(92);
    for (const text of ['{"maximum":1e400}', '{"a":1,"a":2}', `{"description":"${BS}ud800"}`]) {
      const r = rig();
      await refused(
        r,
        await deploy(r, ROUTE, { as: "alice", query: one("input_schema", text) }),
        "input_schema",
      );
    }
  });

  it("refuses output_schema 5", async () => {
    const r = rig();
    await refused(
      r,
      await deploy(r, ROUTE, { as: "alice", query: one("output_schema", "5") }),
      "output_schema",
    );
  });

  it("gives the pointer of a walk refusal in the detail, and keeps a long name's detail short", async () => {
    const r = rig();
    const b = await refused(
      r,
      await deploy(r, ROUTE, {
        as: "alice",
        query: one("input_schema", '{"properties":{"a":{"$id":"x"}}}'),
      }),
      "input_schema",
    );
    assert.match(String(b.detail), /\/properties\/a\/\$id/);
    const long = JSON.stringify({ properties: { ["a".repeat(1000)]: { $id: "x" } } });
    const b2 = await refused(
      r,
      await deploy(r, ROUTE, { as: "alice", query: one("input_schema", long) }),
      "input_schema",
    );
    assert.ok(String(b2.detail).length < 1024, `detail is ${String(b2.detail).length} characters`);
  });

  it("takes 8192 bytes and refuses 8193, naming the parameter", async () => {
    const pad = (n: number) => `{"description":"${"a".repeat(n - 18)}"}`;
    const fits = rig();
    assert.equal(
      (await deploy(fits, ROUTE, { as: "alice", query: one("input_schema", pad(8192)) })).status,
      201,
    );
    const over = rig();
    await refused(
      over,
      await deploy(over, ROUTE, { as: "alice", query: one("input_schema", pad(8193)) }),
      "input_schema",
    );
  });

  // The draft's floor: a request target of at most 8000 bytes whose schemas are at most 4096 bytes as sent and
  // 32 levels deep must not be refused under any bound or limit on the target.
  it("takes a 4096-byte encoded, 32-level input_schema and a 3500-byte encoded output_schema", async () => {
    const sized = (target: number) => {
      const build = (pad: number) => {
        let v: unknown = { description: "a".repeat(pad) };
        for (let i = 1; i < 32; i++) v = { not: v };
        return JSON.stringify(v);
      };
      let pad = 0;
      while (enc(build(pad + 1)).length <= target) pad++;
      assert.equal(enc(build(pad)).length, target);
      return build(pad);
    };
    const input = sized(4096);
    const output = sized(3500);
    const r = rig();
    const q = `${one("input_schema", input)}&${one("output_schema", output)}`;
    const res = await deploy(r, ROUTE, { as: "alice", query: q });
    assert.ok(
      ROUTE.length + q.length < 8000,
      "the request target is within the draft's 8000 bytes",
    );
    assert.equal(res.status, 201, await res.clone().text());
    await assertReflected(r, "inputSchema", JSON.parse(input));
    await assertReflected(r, "outputSchema", JSON.parse(output));
  });

  it("refuses a repeated input_schema and one that is not UTF-8", async () => {
    const a = rig();
    await refused(
      a,
      await deploy(a, ROUTE, { as: "alice", query: "input_schema=%7B%7D&input_schema=%7B%7D" }),
      "input_schema",
    );
    const b = rig();
    await refused(
      b,
      await deploy(b, ROUTE, { as: "alice", query: "input_schema=%FF" }),
      "input_schema",
    );
  });

  // A percent-encoded name is the same parameter once decoded, so a second spelling must not slip past the repeat rule.
  it("refuses a parameter repeated under an encoded spelling of its name", async () => {
    const cases: [string, string][] = [
      ["input_schema", "input_schema=%7B%7D&input%5Fschema=%7B%7D"],
      ["output_schema", "output_schema=true&output%5fschema=true"],
      ["output_schema", "output_schema=&output_schema=true"],
    ];
    for (const [param, query] of cases) {
      const r = rig();
      await refused(r, await deploy(r, ROUTE, { as: "alice", query }), param);
    }
  });

  it("checks other parameters first: kind", async () => {
    const r = rig();
    await refused(
      r,
      await deploy(r, ROUTE, { as: "alice", kind: "bogus", query: "input_schema=5" }),
      "kind",
    );
  });

  it("answers 400 for a bad schema ahead of an unadvertised requires token and an unsupported limit", async () => {
    const a = rig();
    await refused(
      a,
      await deploy(a, ROUTE, { as: "alice", query: "requires=x-no-such-feature&input_schema=5" }),
      "input_schema",
    );
    const b = rig();
    await refused(
      b,
      await deploy(b, ROUTE, { as: "alice", query: "fuel=1&input_schema=5" }),
      "input_schema",
    );
  });

  it("leaves the stored record as it was when a replacement is refused", async () => {
    const r = rig();
    assert.equal((await deploy(r, ROUTE, { as: "alice", query: both(S1, S2) })).status, 201);
    await putPolicy(r, VERB, { read: ["public"], write: ["owner"] });
    const before = structuredClone(await stored(r));
    const res = await deploy(r, ROUTE, {
      as: "alice",
      src: SRC2,
      query: `input_schema=${enc("{}")}&output_schema=5`,
    });
    await assertProblem(res, 400, "invalid-input");
    assert.deepEqual(await stored(r), before);
  });

  it("is 403 for a caller the verb's write does not admit, and 400 when the schema is bad", async () => {
    const r = rig();
    assert.equal((await deploy(r, ROUTE, { as: "alice", query: both(S1, S2) })).status, 201);
    const before = structuredClone(await stored(r));
    const denied = await deploy(r, ROUTE, { as: "bob", query: both({ type: "string" }, true) });
    assert.equal(denied.status, 403);
    assert.deepEqual(await stored(r), before, "alice's schemas stand");
    await assertProblem(
      await deploy(r, ROUTE, { as: "bob", query: "input_schema=5" }),
      400,
      "invalid-input",
    );
    assert.deepEqual(await stored(r), before);
  });
});

describe("verb schemas: lifecycle", () => {
  it("PUT .../code and PUT .../policy keep both", async () => {
    const r = rig();
    assert.equal((await deploy(r, ROUTE, { as: "alice", query: both(S1, S2) })).status, 201);
    assert.ok(ok(await putCode(r, VERB, { as: "alice", src: SRC2 })));
    await assertReflected(r, "inputSchema", S1);
    await assertReflected(r, "outputSchema", S2);
    assert.ok(ok(await putPolicy(r, VERB, { read: ["public"] })));
    await assertReflected(r, "inputSchema", S1);
    await assertReflected(r, "outputSchema", S2);
  });

  it("a redeploy without the parameters clears both", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice", query: both(S1, S2) });
    assert.ok(ok(await deploy(r, ROUTE, { as: "alice" })));
    await assertNone(r, "inputSchema");
    await assertNone(r, "outputSchema");
  });

  it("a redeploy with only output_schema clears inputSchema and sets the new output", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice", query: both(S1, S2) });
    assert.ok(
      ok(await deploy(r, ROUTE, { as: "alice", query: one("output_schema", '{"type":"string"}') })),
    );
    await assertNone(r, "inputSchema");
    await assertReflected(r, "outputSchema", { type: "string" });
  });

  it("a write-grantee sets and clears them, and declBy names the grantee", async () => {
    // strict binding would refuse a grantee who does not own the anchor; this test is about the write action
    const r = rig({ objectBinding: "implicit" });
    await deploy(r, ROUTE, { as: "alice" });
    await putPolicy(r, VERB, { write: ["sub:bob"] });
    assert.ok(ok(await deploy(r, ROUTE, { as: "bob", query: both(S1, S2) })));
    await assertReflected(r, "inputSchema", S1);
    assert.equal(((await stored(r))[0] as { declBy?: string }).declBy, "bob");
    assert.ok(ok(await deploy(r, ROUTE, { as: "bob" })));
    await assertNone(r, "inputSchema");
    await assertNone(r, "outputSchema");
  });
});

describe("verb schemas: who sees them", () => {
  const MARK = "owner-only-marker-77c1";
  it("shows a schema only to callers who may see the verb", async () => {
    const r = rig();
    const q = `${one("input_schema", JSON.stringify({ description: MARK }))}&exec=owner`;
    assert.equal((await deploy(r, ROUTE, { as: "alice", query: q })).status, 201);
    await putPolicy(r, VERB, { read: ["owner"], execute: ["owner"] });
    const re = new RegExp(MARK);
    assert.match(await (await discovery(r, "alice")).text(), re, "the owner sees it");
    assert.match(JSON.stringify(await metaOf(r, "alice")), re, "the owner's meta has it");
    for (const who of ["bob", null]) {
      assert.doesNotMatch(await (await discovery(r, who)).text(), re, `discovery for ${who}`);
    }
    const bobMeta = await r.call("GET", `${VERB}/meta`, { as: "bob" });
    assert.ok(!ok(bobMeta), "bob's meta is refused");
    assert.doesNotMatch(await bobMeta.text(), re);
  });

  it("shows a public verb's schema to an anonymous caller", async () => {
    const r = rig();
    const q = `${one("input_schema", JSON.stringify({ description: MARK }))}&exec=public`;
    assert.equal((await deploy(r, ROUTE, { as: "alice", query: q })).status, 201);
    await putPolicy(r, VERB, { read: ["public"], execute: ["public"] });
    assert.match(await (await discovery(r, null)).text(), new RegExp(MARK));
  });

  it("reflects __proto__ and constructor property names as own members", async () => {
    const r = rig();
    const text = '{"properties":{"__proto__":{"type":"string"},"constructor":{"type":"integer"}}}';
    assert.equal(
      (await deploy(r, ROUTE, { as: "alice", query: one("input_schema", text) })).status,
      201,
    );
    const doc = JSON.parse(await (await discovery(r, "alice")).text()) as {
      verbs: Record<string, unknown>[];
    };
    const e = doc.verbs.find((v) => String(v.route).endsWith("fido:noise"));
    const props = (member(e, "inputSchema") as { properties: object }).properties;
    assert.ok(Object.hasOwn(props, "__proto__"));
    assert.ok(Object.hasOwn(props, "constructor"));
    assert.equal(Object.getPrototypeOf(props), Object.prototype);
  });

  it("deploys a schema 60 levels deep and discovery still parses it", async () => {
    const r = rig();
    const deep = nest(60);
    assert.equal(
      (await deploy(r, ROUTE, { as: "alice", query: one("input_schema", JSON.stringify(deep)) }))
        .status,
      201,
    );
    const doc = JSON.parse(await (await discovery(r, "alice")).text()) as {
      verbs: Record<string, unknown>[];
    };
    const e = doc.verbs.find((v) => String(v.route).endsWith("fido:noise"));
    assert.deepEqual(member(e, "inputSchema"), deep);
  });
});

describe("verb schemas: documentation only", () => {
  it("a function whose input_schema says integer still runs on a string input", async () => {
    const r = rig();
    await putFn(r, "a:fn", { query: one("input_schema", '{"type":"integer"}') });
    const res = await r.call("GET", `/a:fn?input=${enc('"not an integer"')}`, { as: "alice" });
    assert.equal(res.status, 200);
    assert.equal(r.stub.calls.length, 1, "the runner was reached");
  });

  it("an action whose output_schema is false answers its body unchanged", async () => {
    const r = rig();
    await put(r, "a:act", { query: "output_schema=false" });
    const res = await r.call("POST", "/a:act", { as: "alice", body: "x" });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "out");
  });

  it("a verb may require verb-schemas", async () => {
    const r = rig();
    const res = await deploy(r, ROUTE, { as: "alice", query: "requires=verb-schemas" });
    assert.equal(res.status, 201, await res.clone().text());
  });
});

describe("verb schemas: the feature token", () => {
  const features = async (r: Rig) =>
    ((await (await discovery(r, "alice")).json()) as { service: { features: string[] } }).service
      .features;

  it("is advertised with a writable VerbStore and absent with a read-only one", async () => {
    assert.ok((await features(rig())).includes("verb-schemas"));
    const ro = rig({
      verbs: (v) =>
        keepStrict(
          {
            atomicConditional: true,
            list: v.list.bind(v),
            candidates: (...a) => v.candidates(...a),
            get: v.get.bind(v),
          },
          v,
        ),
    });
    assert.ok(!(await features(ro)).includes("verb-schemas"));
  });
});
