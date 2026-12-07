// ADR 0041: a schema of about 2 KiB with query-significant characters survives the real HTTP path through Express.
// The rules themselves are owned and tested in packages/core/test/deploySchemas.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { anchored, BASE, listen, MAJORS, rig } from "./harness.ts";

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
          `${s.origin}${BASE}/v1/modules?verb=${encodeURIComponent(ROUTE)}&kind=function&input_schema=${encodeURIComponent(text)}`,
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
        const meta = (await (await fetch(`${s.origin}${BASE}/v1/${ROUTE}/meta`)).json()) as Record<
          string,
          unknown
        >;
        assert.deepEqual(((meta.verb ?? meta) as Record<string, unknown>).inputSchema, want);
        assert.ok(r.fetched.length > 0, "core.fetch was reached");
      } finally {
        await s.close();
      }
    });
  });
}
