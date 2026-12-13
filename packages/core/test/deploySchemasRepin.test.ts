// ADR 0041 section 7: a component re-pinned on its first call after a runner upgrade keeps both schemas.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deploy, ROUTE, stored } from "./deploy.helpers.ts";
import { COMPONENT, ENV_SHA2, envelope, spyPuts, steerStore, wasmRig } from "./wasm.helpers.ts";

const enc = encodeURIComponent;
const IN = { type: "object", properties: { n: { type: "integer" } }, required: ["n"] };
const OUT = { type: "string", description: "a greeting" };

describe("verb schemas: artifact repin", () => {
  it("keeps inputSchema and outputSchema when the record is rewritten", async () => {
    const sp = spyPuts();
    const store = steerStore();
    const r = wasmRig({ artifacts: store.wrap, verbs: sp.wrap });
    const query = `input_schema=${enc(JSON.stringify(IN))}&output_schema=${enc(JSON.stringify(OUT))}`;
    const dep = await deploy(r, ROUTE, {
      as: "alice",
      ct: "application/wasm",
      src: COMPONENT,
      query,
    });
    assert.equal(dep.status, 201, await dep.clone().text());
    const decl = async () => (await stored(r))[0] as { declarations: Record<string, unknown> };
    assert.deepEqual((await decl()).declarations.inputSchema, IN, "stored before the repin");
    r.wasm.pin = "pin-fake-2";
    r.wasm.next = () => envelope({ artifactSha256: ENV_SHA2, artifact: new Uint8Array([8, 8]) });
    sp.puts.length = 0;
    const call = await r.call("POST", `/${ROUTE}`, { as: "alice", body: "hi" });
    assert.equal(call.status, 200, await call.clone().text());
    assert.equal(sp.puts.length, 1, "the repin wrote the record, so the test exercises it");
    const after = (await decl()).declarations;
    assert.deepEqual(after.inputSchema, IN, "inputSchema survives the repin");
    assert.deepEqual(after.outputSchema, OUT, "outputSchema survives the repin");
  });
});
