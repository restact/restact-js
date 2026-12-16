import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { VerbRunner } from "../src/index.ts";
import { rig } from "./dataPlane.helpers.ts";
import { put } from "./invoke.helpers.ts";
import { implicitRig, seed } from "./object.helpers.ts";

// Pins the vendored runner (restactd c2bf9b50): it does not run promise jobs, so a deployed async verb answers
// 200 with `{}` and any write after an await is dropped. A re-pin that carries restactd#2136 changes these
// answers; update this file and docs/authoring-verbs.md in that PR (#677).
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

    it("answers 200 with {} rather than its resolved value", async () => {
      const r = rig({ runner });
      await put(r, "a:v", { src: "async function invoke(input) { return { a: 1 }; }" });
      await put(r, "a:s", { src: verb("return { a: 1 }") });
      const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "{}");
      // The sync twin proves the verb deploys and answers its value on the same rig.
      const sync = await r.call("POST", "/a:s", { as: "alice", body: "x" });
      assert.equal(await sync.text(), '{"a":1}');
    });

    it("keeps the write before the first await, drops the one after, and still answers 200", async () => {
      const r = implicitRig({ runner });
      await seed(r.inner, "/a/b", { members: {} });
      await put(r, "a/b:v", {
        src: "async function invoke(input) { obj.set('before', 'x'); await null; obj.set('after', 'y'); return 'done'; }",
      });
      const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "{}");
      const members = (await r.inner.getObject("/a/b"))?.members;
      assert.deepEqual(Object.keys(members ?? {}), ["before"]);
    });

    it("drops writes made in a then and a queueMicrotask of a sync verb; the direct write lands", async () => {
      const r = implicitRig({ runner });
      await seed(r.inner, "/a/b", { members: {} });
      await put(r, "a/b:v", {
        src: "function invoke(input) { Promise.resolve().then(() => obj.set('then', 'x')); queueMicrotask(() => obj.set('micro', 'y')); obj.set('direct', 'z'); return 'done'; }",
      });
      const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
      assert.equal(res.status, 200);
      const members = (await r.inner.getObject("/a/b"))?.members;
      assert.deepEqual(Object.keys(members ?? {}), ["direct"]);
    });

    // The thrown or rejected error is lost with the promise, so these answer 200 where a sync throw would not.
    it("an async invoke that throws answers 200 with {}", async () => {
      const r = rig({ runner });
      await put(r, "a:t", { src: "async function invoke(input) { throw new Error('boom'); }" });
      const res = await r.call("POST", "/a:t", { as: "alice", body: "x" });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "{}");
    });

    it("a sync invoke returning Promise.reject answers 200 with {}", async () => {
      const r = rig({ runner });
      await put(r, "a:r", {
        src: "function invoke(input) { return Promise.reject(new Error('boom')); }",
      });
      const res = await r.call("POST", "/a:r", { as: "alice", body: "x" });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "{}");
    });

    it("an async handle on an http=true verb answers 200 with an empty body", async () => {
      const r = rig({ runner, httpVerbs: {} });
      await put(r, "a:h", {
        src: "async function handle(i) { return { status: 201, body: 'ok' }; }",
        query: "http=true",
      });
      const res = await r.call("POST", "/a:h", { as: "alice", body: "x" });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "");
    });
  });
}
