import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner, TAG, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { VerbRunner } from "../src/index.ts";
import { rig } from "./dataPlane.helpers.ts";
import { put, verbProblem } from "./invoke.helpers.ts";
import { implicitRig, seed } from "./object.helpers.ts";

// A deployed async verb runs its promise jobs inside the call: the resolved value is the answer, a rejection is
// 422 script-error, and every write after an await, in a then or in a queueMicrotask lands with the call's commit.
type Driver = {
  name: string;
  make: () => Promise<{ invoke: VerbRunner["invoke"]; close(): Promise<void> }>;
};
const drivers: Driver[] = [
  { name: "in process", make: () => makeRunner() },
  { name: "pool", make: () => makePool() },
];

for (const d of drivers) {
  describe(`an async verb on the real runner, ${d.name}`, () => {
    let runner: Awaited<ReturnType<Driver["make"]>>;
    before(async () => {
      runner = await d.make();
    });
    after(() => runner.close());

    const post = (r: ReturnType<typeof rig>, route: string) =>
      r.call("POST", route, { as: "alice", body: "x" });
    const members = async (r: ReturnType<typeof implicitRig>) =>
      (await r.inner.getObject("/a/b"))?.members;

    it("answers 200 with its resolved value", async () => {
      const r = rig({ runner });
      await put(r, "a:v", { src: "async function invoke(input) { return { a: 1 }; }" });
      await put(r, "a:p", { src: "function invoke(input) { return Promise.resolve({ a: 1 }); }" });
      for (const route of ["/a:v", "/a:p"]) {
        const res = await post(r, route);
        assert.equal(res.status, 200, route);
        assert.equal(await res.text(), '{"a":1}', route);
      }
    });

    it("writes before and after an await, in a then and in a queueMicrotask all land", async () => {
      const r = implicitRig({ runner });
      await seed(r.inner, "/a/b", { members: {} });
      await put(r, "a/b:v", {
        src:
          "async function invoke(input) { obj.set('before', 'x'); await null; obj.set('after', 'y');" +
          " Promise.resolve().then(() => obj.set('then', 'z')); queueMicrotask(() => obj.set('micro', 'w')); return 'done'; }",
      });
      const res = await post(r, "/a/b:v");
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "done");
      assert.deepEqual(Object.keys((await members(r)) ?? {}).sort(), [
        "after",
        "before",
        "micro",
        "then",
      ]);
    });

    it("writes made in a then and a queueMicrotask of a sync verb land with the direct write", async () => {
      const r = implicitRig({ runner });
      await seed(r.inner, "/a/b", { members: {} });
      await put(r, "a/b:v", {
        src: "function invoke(input) { Promise.resolve().then(() => obj.set('then', 'x')); queueMicrotask(() => obj.set('micro', 'y')); obj.set('direct', 'z'); return 'done'; }",
      });
      assert.equal((await post(r, "/a/b:v")).status, 200);
      assert.deepEqual(Object.keys((await members(r)) ?? {}).sort(), ["direct", "micro", "then"]);
    });

    it("an async invoke that throws is 422 script-error with its message", async () => {
      const r = rig({ runner });
      await put(r, "a:t", { src: "async function invoke(input) { throw new Error('boom'); }" });
      const body = await verbProblem(await post(r, "/a:t"), 422, "script-error", ":t");
      assert.equal(body.detail, "the verb's script failed");
      assert.match(String((body.restact_failure as { message?: string })?.message), /boom/);
    });

    it("a sync invoke returning Promise.reject is 422 script-error with its message", async () => {
      const r = rig({ runner });
      await put(r, "a:r", {
        src: "function invoke(input) { return Promise.reject(new Error('boom')); }",
      });
      const body = await verbProblem(await post(r, "/a:r"), 422, "script-error", ":r");
      assert.equal(body.detail, "the verb's script failed");
      assert.match(String((body.restact_failure as { message?: string })?.message), /boom/);
    });

    // The runner's wire tag, as the sync verbs carry a host code; the status follows the code.
    const tagged = (code: string, message: string) =>
      `new Error(${JSON.stringify(`${TAG}${code}${String.fromCharCode(1)}${message}`)})`;

    it("an async throw tagged conflict is 409 conflict", async () => {
      const r = rig({ runner });
      await put(r, "a:c", {
        src: `async function invoke(input) { await null; throw ${tagged("conflict", "taken")}; }`,
      });
      await verbProblem(await post(r, "/a:c"), 409, "conflict", ":c");
    });

    it("a returned rejection tagged not-found is 404 not-found", async () => {
      const r = rig({ runner });
      await put(r, "a:f", {
        src: `function invoke(input) { return Promise.reject(${tagged("not-found", "gone")}); }`,
      });
      await verbProblem(await post(r, "/a:f"), 404, "not-found", ":f");
    });

    it("an untagged async throw is 422 script-error, not a host code", async () => {
      const r = rig({ runner });
      await put(r, "a:u", {
        src: "async function invoke(input) { await null; throw new Error('plain'); }",
      });
      await verbProblem(await post(r, "/a:u"), 422, "script-error", ":u");
    });

    it("an unhandled rejection fails the call even when invoke returns a value", async () => {
      const r = rig({ runner });
      await put(r, "a:s", {
        src: "function invoke(input) { Promise.reject(new Error('stray')); return 'fine'; }",
      });
      const body = await verbProblem(await post(r, "/a:s"), 422, "script-error", ":s");
      assert.equal(body.detail, "the verb's script failed");
      assert.match(String((body.restact_failure as { message?: string })?.message), /stray/);
    });

    it("a rejection after writes is 422 and the object is unchanged", async () => {
      const r = implicitRig({ runner });
      await seed(r.inner, "/a/b", { members: { n: 1 } });
      await put(r, "a/b:v", {
        src: "async function invoke(input) { obj.set('n', 2); await null; obj.set('m', 3); throw new Error('boom'); }",
      });
      await verbProblem(await post(r, "/a/b:v"), 422, "script-error");
      assert.deepEqual(await members(r), { n: 1 });
    });

    // 422 script-error, not 504 timeout, shows the runner gave up on its own before the deadline.
    it("an entry promise that never settles is 422 script-error, not a timeout", async () => {
      const r = rig({ runner });
      await put(r, "a:n", {
        src: "function invoke(input) { return new Promise(() => {}); }",
        query: "wall_ms=2000",
      });
      const body = await verbProblem(await post(r, "/a:n"), 422, "script-error", ":n");
      assert.equal(body.detail, "the verb's script failed");
      assert.match(
        String((body.restact_failure as { message?: string })?.message),
        /never settled/,
      );
    });

    it("an awaited infinite loop is 504 timeout and the host answers afterwards", async () => {
      const r = rig({ runner });
      await put(r, "a:l", {
        src: "async function invoke(input) { await null; for (;;) {} }",
        query: "wall_ms=1000",
      });
      await put(r, "ok:v", { src: verb("return 'up'") });
      const t0 = performance.now();
      await verbProblem(await post(r, "/a:l"), 504, "timeout", ":l");
      assert.ok(performance.now() - t0 < 5000, "ended near the deadline");
      assert.equal(await (await post(r, "/ok:v")).text(), "up");
    });

    it("an async handle on an http=true verb applies its status, headers and body", async () => {
      const r = rig({ runner, httpVerbs: {} });
      await put(r, "a:h", {
        src: "async function handle(i) { return { status: 201, headers: { 'content-language': 'fr' }, body: 'ok' }; }",
        query: "http=true",
      });
      const res = await post(r, "/a:h");
      assert.equal(res.status, 201);
      assert.equal(res.headers.get("content-language"), "fr");
      assert.equal(await res.text(), "ok");
    });
  });
}
