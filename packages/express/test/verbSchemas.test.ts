// ADR 0041: a schema of about 2 KiB with query-significant characters survives the real HTTP path through Express.
// The rules themselves are owned and tested in packages/core/test/deploySchemas.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { anchored, BASE, listen, MAJORS, problemCode, rig } from "./harness.ts";

const ROUTE = "library:schemaVerb";

function schema() {
  const properties: Record<string, unknown> = {};
  for (let i = 0; i < 30; i++) {
    properties[`p${i}`] = { type: "string", description: `a+b & c # d % é ${i}: 1+1=2; 100%` };
  }
  return { type: "object", properties, required: ["p0"] };
}

for (const [name, ex] of MAJORS) {
  describe(`${name}: verb schemas over HTTP`, () => {
    it("deploys a 2 KiB schema with +, &, #, % and é and reads it back from discovery and meta", async () => {
      const r = rig(ex);
      const s = await listen(r.app);
      try {
        const want = schema();
        const text = JSON.stringify(want);
        assert.ok(text.length > 1800, `the schema is ${text.length} characters`);
        await anchored(s.origin, ROUTE);
        const dep = await fetch(
          `${s.origin}${BASE}/act/modules?verb=${encodeURIComponent(ROUTE)}&kind=function&input_schema=${encodeURIComponent(text)}`,
          {
            method: "POST",
            headers: { "content-type": "text/javascript" },
            body: "export default () => 1",
          },
        );
        assert.equal(dep.status, 201, await dep.clone().text());
        const doc = (await (await fetch(`${s.origin}${BASE}/.well-known/restact`)).json()) as {
          verbs: { route: string; verb?: Record<string, unknown> }[];
        };
        const e = doc.verbs.find((v) => v.route.replace(/^\//, "") === ROUTE);
        assert.ok(e, "the verb is listed");
        assert.deepEqual(((e.verb ?? e) as Record<string, unknown>).inputSchema, want);
        const meta = (await (await fetch(`${s.origin}${BASE}/act/${ROUTE}/meta`)).json()) as Record<
          string,
          unknown
        >;
        assert.deepEqual(((meta.verb ?? meta) as Record<string, unknown>).inputSchema, want);
        assert.ok(r.fetched.length > 0, "core.fetch was reached");
      } finally {
        await s.close();
      }
    });

    // The approved draft's refusals and large-number reading, through the real HTTP path and Express.
    async function deployWith(origin: string, route: string, query: string) {
      await anchored(origin, route);
      return fetch(
        `${origin}${BASE}/act/modules?verb=${encodeURIComponent(route)}&kind=function&${query}`,
        {
          method: "POST",
          headers: { "content-type": "text/javascript" },
          body: "export default () => 1",
        },
      );
    }

    it("refuses an identifier hidden in an unknown keyword, an earlier-draft keyword and a %2F in a $ref with 400", async () => {
      const r = rig(ex);
      const s = await listen(r.app);
      try {
        let n = 0;
        for (const text of [
          '{"x-foo":{"$id":"urn:x"}}',
          '{"definitions":{}}',
          '{"$defs":{"a":{"properties":{"b":{}}}},"items":{"$ref":"#/$defs/a%2Fproperties/b"}}',
          '{"$defs":{"a b":{}},"items":{"$ref":"#/$defs/a b"}}',
        ]) {
          const res = await deployWith(
            s.origin,
            `library:refused${n++}`,
            `input_schema=${encodeURIComponent(text)}`,
          );
          assert.equal(res.status, 400, `${text}: ${await res.clone().text()}`);
          assert.equal(problemCode(await res.text()), "invalid-input");
        }
        assert.ok(r.fetched.length > 0, "core.fetch was reached");
      } finally {
        await s.close();
      }
    });

    it("accepts a 32-level schema within 4096 encoded bytes and reads it back", async () => {
      const r = rig(ex);
      const s = await listen(r.app);
      try {
        // Pad one 32-level schema to exactly 4096 percent-encoded bytes, the draft's floor.
        const build = (pad: number) => {
          let v: unknown = { description: "a".repeat(pad) };
          for (let i = 1; i < 32; i++) v = { not: v };
          return v;
        };
        let pad = 0;
        while (encodeURIComponent(JSON.stringify(build(pad + 1))).length <= 4096) pad++;
        const deep = build(pad);
        const encoded = encodeURIComponent(JSON.stringify(deep));
        assert.equal(encoded.length, 4096);
        const route = "library:floor";
        const target = `${BASE}/act/modules?verb=${encodeURIComponent(route)}&kind=function&input_schema=${encoded}`;
        assert.ok(target.length < 8000, `the request target is ${target.length} bytes`);
        const dep = await deployWith(s.origin, route, `input_schema=${encoded}`);
        assert.equal(dep.status, 201, await dep.clone().text());
        const meta = (await (await fetch(`${s.origin}${BASE}/act/${route}/meta`)).json()) as Record<
          string,
          unknown
        >;
        const m = (meta.verb ?? meta) as Record<string, unknown>;
        assert.deepEqual(m.inputSchema, deep);
      } finally {
        await s.close();
      }
    });

    it("accepts a large integer in a schema and reads it back as its binary64 value", async () => {
      const r = rig(ex);
      const s = await listen(r.app);
      try {
        const text = '{"maximum":9007199254740993}';
        const dep = await deployWith(
          s.origin,
          "library:big",
          `input_schema=${encodeURIComponent(text)}`,
        );
        assert.equal(dep.status, 201, await dep.clone().text());
        const meta = (await (
          await fetch(`${s.origin}${BASE}/act/library:big/meta`)
        ).json()) as Record<string, unknown>;
        assert.deepEqual(
          ((meta.verb ?? meta) as Record<string, unknown>).inputSchema,
          JSON.parse(text),
        );
      } finally {
        await s.close();
      }
    });
  });
}
