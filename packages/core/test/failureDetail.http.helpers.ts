// ADR 0045 over a real socket through an adapter, so the shared core logic is exercised through Hono and Express alike:
// each adapter's test file passes its own mount.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Core, createCore, memoryStore } from "../src/index.ts";
import { outErr, stubRunner } from "./helpers.ts";

const BASE = "/restact";
export type Mount = (core: Core) => Promise<{ origin: string; close(): Promise<void> }>;
const MESSAGE = "Error: SECRET-7f3a\n    at invoke (eval_script:3:10)\n";

export function failureDetailSuite(label: string, mount: Mount) {
  describe(`${label}: failure detail (ADR 0045)`, () => {
    it("the verb's owner gets restact_failure; another caller gets no part of it", async (t) => {
      const m = memoryStore();
      const runner = Object.assign(
        stubRunner(() => outErr("script-error", MESSAGE)),
        { preempts: true },
      );
      const core = createCore({
        basePath: BASE,
        runner,
        etagKey: "k".repeat(32),
        objects: m.objects,
        verbs: m.verbs,
        artifacts: m.artifacts,
        objectBinding: "implicit",
        principal: {
          configured: true,
          identityFields: ["authorization", "x-as"],
          challenge: 'Bearer realm="restact"',
          authenticate: (req) =>
            Promise.resolve({
              principal: {
                sub: req.headers.get("x-as"),
                roles: [],
                groups: [],
                scopes: [],
                claims: new Map(),
              },
            }),
        },
      });
      const srv = await mount(core);
      t.after(() => srv.close());
      const post = (as: string, path: string, body: string, type?: string) =>
        fetch(`${srv.origin}${BASE}/act${path}`, {
          method: "POST",
          headers: { "x-as": as, ...(type ? { "content-type": type } : {}) },
          body,
        });
      const dep = await post(
        "alice",
        "/modules?verb=a%3Av&kind=action&exec=public",
        "throws",
        "text/javascript",
      );
      assert.equal(dep.status, 201, await dep.clone().text());

      const mine = await post("alice", "/a:v", "x");
      assert.equal(mine.status, 422);
      const body = (await mine.json()) as Record<string, unknown>;
      assert.equal(body.detail, "the verb's script failed");
      assert.deepEqual(body.restact_failure, {
        message: MESSAGE,
        source: { name: "a:v" },
        line: 3,
        column: 10,
      });

      const theirs = await post("bob", "/a:v", "x");
      assert.equal(theirs.status, 422);
      const raw = await theirs.text();
      assert.doesNotMatch(raw, /SECRET|7f3a|eval_script|restact_failure/);
      assert.equal((JSON.parse(raw) as { detail?: string }).detail, "the verb's script failed");
      assert.equal(runner.calls.length, 2, "the verb ran for both");

      // The runner's invalid-verb-response text quotes what the verb returned.
      const TEXT = "handle returned 'SECRET-7f3a'; its keys are status, headers, body";
      runner.handler = () => outErr("invalid-verb-response", TEXT, true);
      const fixed = "the verb returned a response the server cannot send";
      const other = await post("bob", "/a:v", "x");
      assert.equal(other.status, 500);
      const hidden = await other.text();
      assert.doesNotMatch(hidden, /SECRET|7f3a|restact_failure/);
      assert.equal((JSON.parse(hidden) as { detail?: string }).detail, fixed);
      const owners = (await (await post("alice", "/a:v", "x")).json()) as Record<string, unknown>;
      assert.equal(owners.detail, fixed);
      assert.deepEqual(owners.restact_failure, { message: TEXT });
      assert.equal(runner.calls.length, 4, "the verb ran for both again");
    });
  });
}
