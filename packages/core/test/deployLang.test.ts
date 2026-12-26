// `lang` on `POST /act/modules` when the request has no Content-Type (#967).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deploy, putCode, ROUTE, rig, SRC, stored, VERB } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { COMPONENT, wasmRig } from "./wasm.helpers.ts";

const lang = (v: string) => `lang=${encodeURIComponent(v)}`;
const WASM = "application/wasm";

describe("an upload with lang and no Content-Type", () => {
  for (const v of ["text/javascript", "application/javascript", "Text/JavaScript; charset=UTF-8"]) {
    for (const [where, make] of [
      ["with a wasm driver", wasmRig],
      ["without one", rig],
    ] as const) {
      it(`takes ${v} as JavaScript, ${where}`, async () => {
        const r = make();
        const res = await deploy(r, ROUTE, { as: "alice", ct: null, query: lang(v) });
        assert.equal(res.status, 201);
        const [rec] = await stored(r);
        assert.equal(rec?.lang, "text/javascript");
        assert.deepEqual(rec?.code, new TextEncoder().encode(SRC));
      });
    }
  }

  it("takes application/wasm as a component, with a component's limits", async () => {
    const r = wasmRig();
    const query = `${lang(WASM)}&fuel=1000&mem_mb=1`;
    const res = await deploy(r, ROUTE, { as: "alice", ct: null, query, src: COMPONENT });
    assert.equal(res.status, 201);
    assert.equal(r.wasm.compiles.length, 1);
    assert.equal((await stored(r))[0]?.lang, WASM);
  });

  for (const [what, make, query, src, status, code] of [
    ["an unknown language", wasmRig, lang("text/x-python"), SRC, 415, "unsupported-language"],
    ["an empty lang", wasmRig, "lang=", SRC, 415, "unsupported-language"],
    ["no lang", wasmRig, "", SRC, 415, "unsupported-language"],
    [
      "another charset",
      wasmRig,
      lang("text/javascript; charset=latin1"),
      SRC,
      415,
      "invalid-input",
    ],
    ["a component without a driver", rig, lang(WASM), COMPONENT, 501, "unsupported-feature"],
    [
      "source that is not UTF-8",
      wasmRig,
      lang("text/javascript"),
      new Uint8Array([0x27, 0xff, 0x27]),
      400,
      "invalid-input",
    ],
  ] as const) {
    it(`refuses ${what} ${status}`, async () => {
      const r = make();
      const res = await deploy(r, ROUTE, { as: "alice", ct: null, query, src });
      await assertProblem(res, status, code);
      assert.deepEqual(await stored(r), []);
    });
  }
});

describe("an upload with both", () => {
  for (const [ct, v] of [
    ["text/javascript", WASM],
    [WASM, "text/javascript"],
    ["text/javascript", ""],
  ] as const) {
    it(`refuses Content-Type ${ct} with lang "${v}" 400`, async () => {
      const r = wasmRig();
      const res = await deploy(r, ROUTE, { as: "alice", ct, query: lang(v), src: COMPONENT });
      const b = await assertProblem(res, 400, "invalid-input");
      assert.equal(b.detail, "parameter lang does not match the Content-Type");
      assert.equal(r.wasm.compiles.length, 0);
      assert.deepEqual(await stored(r), []);
    });
  }

  for (const ct of ["text/plain", ""]) {
    it(`refuses Content-Type "${ct}" 415, whatever lang says`, async () => {
      const r = wasmRig();
      const o = { as: "alice", ct, query: lang("text/javascript") } as const;
      await assertProblem(await deploy(r, ROUTE, o), 415, "unsupported-language");
    });
  }
});

it("PUT .../code without a Content-Type is 415", async () => {
  const r = rig();
  assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
  const res = await putCode(r, VERB, { as: "alice", ct: null });
  await assertProblem(res, 415, "unsupported-language");
});
