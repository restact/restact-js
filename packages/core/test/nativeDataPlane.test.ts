// ADR 0040 sections 9 to 11 at the core, where the stores are spies: a refusal at a native key, a shadow or the cascade
// reads and writes nothing it should not. The HTTP suite asserts the answers through both adapters.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { aliceOperator, rig, seed } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { enc, fixed, fn } from "./native.helpers.ts";

const JS = { "content-type": "text/javascript" };
const REACHED = ["get", "put", "putBound", "delete"];
type Spied = { calls: string[] };
const verbCalls = (r: ReturnType<typeof rig>) => (r.verbs as unknown as Spied).calls;

describe("a write at a native key reaches no store", () => {
  for (const route of ["a/x:f", ":search"]) {
    it(`${route}: POST /modules, PUT code, DELETE code and PUT policy are 403 NATIVE_KEY and the verb store is neither read nor written`, async () => {
      const r = rig({ nativeVerbs: [fn(route, () => enc("n"))], operator: aliceOperator });
      const q = encodeURIComponent(route);
      const attempts: [string, string, unknown][] = [
        ["POST", `/modules?verb=${q}&kind=function`, "ok"],
        ["PUT", `/${route}/code`, "ok"],
        ["DELETE", `/${route}/code`, undefined],
        ["PUT", `/${route}/policy`, { execute: ["public"] }],
      ];
      for (const [method, path, body] of attempts) {
        const res = await r.call(method, path, {
          as: "alice",
          headers: typeof body === "string" ? JS : {},
          ...(body === undefined ? {} : { body }),
        });
        const b = await assertProblem(res, 403, "forbidden");
        assert.equal(b.detail, fixed("NATIVE_KEY"), `${method} ${path}`);
      }
      assert.deepEqual(
        verbCalls(r).filter((c) => REACHED.includes(c)),
        [],
        "no get, put or delete",
      );
      assert.equal(
        (await r.innerVerbs.list()).items.length,
        0,
        "nothing was stored for the native key",
      );
      // The spy sees a permitted write, so the empty list is not a renamed method.
      const ok = await r.call("POST", "/modules?verb=a%2Fy%3Ag&kind=function", {
        as: "alice",
        headers: JS,
        body: "ok",
      });
      assert.equal(ok.status, 201, await ok.clone().text());
      assert.ok(verbCalls(r).some((c) => REACHED.includes(c)));
    });
  }
});

describe("a shadow refusal writes nothing", () => {
  it("shadow deny: 403 NATIVE_SHADOW from the route and the registry alone, with no verb store write", async () => {
    const r = rig({ nativeVerbs: [fn("users/{id}/timeline:rank", () => enc("n"))] });
    const res = await r.call(
      "POST",
      "/modules?verb=users%2Falice%2Ftimeline%3Arank&kind=function",
      { as: "alice", headers: JS, body: "ok" },
    );
    const b = await assertProblem(res, 403, "forbidden");
    assert.equal(b.detail, fixed("NATIVE_SHADOW"));
    assert.deepEqual(
      verbCalls(r).filter((c) => ["put", "putBound", "delete"].includes(c)),
      [],
    );
    assert.equal((await r.innerVerbs.list()).items.length, 0);
  });
});

describe("the cascade over a native anchor removes nothing", () => {
  it("a DELETE of the anchor object is refused and neither store is asked to delete", async () => {
    const r = rig({ nativeVerbs: [fn("feed:rank", () => enc("n"))] });
    // The owner may delete it, so only the native anchor can refuse; the control proves the setup deletes.
    const open = { read: ["public"], write: ["public"] };
    await seed(r.inner, "/feed", { owner: "alice", policy: open });
    await seed(r.inner, "/solo", { owner: "alice", policy: open });
    const control = await r.call("DELETE", "/solo", { as: "alice" });
    assert.ok(
      control.status >= 200 && control.status < 300,
      `control DELETE answered ${control.status}`,
    );
    r.spy.calls.length = 0;
    const res = await r.call("DELETE", "/feed", { as: "alice" });
    assert.equal(res.status, 403, await res.clone().text());
    assert.ok(await r.inner.getObject("/feed"), "the object remains");
    assert.ok(!r.spy.calls.includes("deleteObject"), "the object store saw no delete");
    assert.ok(!verbCalls(r).includes("delete"), "the verb store saw no delete");
  });
});
