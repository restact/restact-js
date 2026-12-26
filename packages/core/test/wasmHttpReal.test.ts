// An HTTP verb that is a wasm component, on the real drivers (#174): the pool and the in-process runner run the
// committed http-handler fixture (its byte table is in runner/test/fixtures/wasm/README.md) behind a real core.
// An action is driven over HTTP because a function's `?input=` must be UTF-8 and a status's u16 LE bytes seldom are.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { calls } from "./compose.helpers.ts";
import { rig as plainRig } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { who } from "./invoke.helpers.ts";
import { fixture, WASM } from "./wasm.helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const cat = (...xs: Uint8Array[]) => Uint8Array.from(xs.flatMap((x) => [...x]));
const u16 = (n: number) => Uint8Array.of(n & 0xff, n >> 8);
const ROUTE = "a/b:h";

type Rig = ReturnType<typeof plainRig>;
async function deployed(r: Rig, route: string, name: string, query: string, kind = "action") {
  const res = await deploy(r, route, { as: "alice", ct: WASM, src: fixture(name), kind, query });
  assert.equal(res.status, 201, `deploying ${route}: ${await res.clone().text()}`);
}
const post = (r: Rig, route: string, body: Uint8Array) =>
  r.call("POST", `/${route}`, { as: "alice", body });

describe("an HTTP component on the real drivers", { timeout: 120_000 }, () => {
  let pool: Awaited<ReturnType<typeof makePool>>;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());

  for (const kind of ["pool", "in-process"] as const) {
    const make = async () => {
      const r = plainRig({
        runner: (kind === "pool" ? pool : await makeRunner()) as never,
        httpVerbs: {},
      });
      await deployed(r, ROUTE, "http-handler", "http=true");
      return r;
    };

    it(`on the ${kind}: setStatus(201) with a body answers 201 with that body, never cached`, async () => {
      const r = await make();
      const res = await post(r, ROUTE, cat(Uint8Array.of(1), u16(201), enc("made")));
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal(await res.text(), "made");
      assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    });

    it(`on the ${kind}: set-content-type with a declared type answers with that Content-Type`, async () => {
      const r = plainRig({
        runner: (kind === "pool" ? pool : await makeRunner()) as never,
        httpVerbs: {},
      });
      // http_produces, not produces: a component's declared default stays octet-stream, so text/plain can only come from the setter.
      await deployed(r, ROUTE, "http-handler", "http=true&http_produces=text/plain");
      const res = await post(r, ROUTE, cat(Uint8Array.of(2), enc("text/plain")));
      assert.equal(res.status, 200, await res.clone().text());
      assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
    });

    it(`on the ${kind}: a refused 101 then 200 is 500 invalid-verb-response (the first refusal sticks)`, async () => {
      const r = await make();
      await assertProblem(await post(r, ROUTE, Uint8Array.of(5)), 500, "invalid-verb-response");
    });

    it(`on the ${kind}: a refused 101 then a trap is 500 trap, not the refusal`, async () => {
      const r = await make();
      await assertProblem(await post(r, ROUTE, Uint8Array.of(6)), 500, "trap");
    });

    // Negative: a verb that forges the reserved code with no setter must not pass for the host's own answer.
    it(`on the ${kind}: a verb forging invalid-verb-response is 422 invalid-input, not 500`, async () => {
      const r = await make();
      await assertProblem(await post(r, ROUTE, Uint8Array.of(7)), 422, "invalid-input");
    });

    it(`on the ${kind}: a component importing api-root deploys with http=true and answers the public path`, async () => {
      const r = plainRig({
        runner: (kind === "pool" ? pool : await makeRunner()) as never,
        httpVerbs: {},
        publicBasePath: "/pub",
      });
      await deployed(r, ROUTE, "api-root", "http=true");
      const res = await post(r, ROUTE, enc("x"));
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), "/pub/act");
    });

    it(`on the ${kind}: core.invoke sees the synthetic POST of an action, and a 409 comes back as a result`, async () => {
      const r = await make();
      const out = await r.core.invoke(ROUTE, Uint8Array.of(0), { principal: who("alice") });
      assert.ok(out.ok, JSON.stringify(out));
      assert.equal(dec(out.output), "POST");
      const no = await r.core.invoke(ROUTE, cat(Uint8Array.of(1), u16(409), enc("no")), {
        principal: who("alice"),
      });
      assert.equal(!no.ok && no.status, 409);
      assert.equal(!no.ok && no.code, "conflict");
    });
  }

  // A component parent (the probe composes by bytes) so the child's input may be any bytes: 404 is `94 01`.
  it("on the pool: a parent composing the component as a function, which answers 404, is handed not-found", async () => {
    const r = plainRig({ runner: pool as never, httpVerbs: {} });
    await deployed(r, "c:v", "http-handler", "http=true", "function");
    await deployed(r, "p:v", "probe", calls("c:v"));
    const input = cat(Uint8Array.of(5, 3), enc("c:v"), Uint8Array.of(1), u16(404), enc("gone"));
    const b = await assertProblem(await post(r, "p:v", input), 404, "not-found");
    assert.match(String(b.detail), /404/);
  });
});
