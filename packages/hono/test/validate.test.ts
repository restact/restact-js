// #106 black box: a deploy of unparsable JavaScript through restact(core) on a Hono app, on the real runner.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Principal, PrincipalProvider } from "@restact/core";
import { Hono } from "hono";
import { createCore, memoryStore } from "../../core/src/index.ts";
import { makeRunner } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { restact } from "../src/index.ts";
import { anchored, BASE, listen, problemCode } from "./harness.ts";

const ALICE: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };
type Closable = { close(): Promise<void> };
// What each driver answers for a source nested past its parser stack: the in-process host's own guard reports the
// memory-limit, while the pool worker's runner reports its stack overflow as a syntax error with its own text.
const drivers = [
  {
    name: "createRunner",
    make: () => makeRunner({}) as Promise<unknown> as Promise<Closable>,
    deep: /^the runtime ran out of memory parsing the source$/,
  },
  {
    name: "createPool",
    make: () => makePool({}) as Promise<unknown> as Promise<Closable>,
    deep: /^Error: Maximum call stack size exceeded\s*$/,
  },
] as const;

for (const d of drivers) {
  describe(`deploy of a syntax error, real runner ${d.name}`, () => {
    let runner: Closable;
    let srv: Awaited<ReturnType<typeof listen>>;
    before(async () => {
      runner = await d.make();
      const m = memoryStore();
      const principal: PrincipalProvider = {
        configured: true,
        identityFields: ["authorization"],
        challenge: 'Bearer realm="restact"',
        authenticate: () => Promise.resolve({ principal: ALICE }),
      };
      const core = createCore({
        basePath: BASE,
        runner: runner as never,
        // The in-process runner cannot preempt (ADR 0019); the pool can and needs no opt-in.
        ...(d.name === "createRunner" ? { trustedVerbs: true } : {}),
        etagKey: "k".repeat(32),
        objects: m.objects,
        verbs: m.verbs,
        artifacts: m.artifacts,
        principal,
      });
      const app = new Hono();
      app.all(`${BASE}/*`, restact(core));
      srv = await listen(app);
    });
    after(async () => {
      await srv.close();
      await runner.close();
    });

    const post = async (route: string, src: string) => {
      await anchored(srv.origin, route);
      return fetch(
        `${srv.origin}${BASE}/v1/modules?verb=${encodeURIComponent(route)}&kind=action`,
        {
          method: "POST",
          headers: { "content-type": "text/javascript" },
          body: src,
        },
      );
    };

    it("is 422 invalid-source with a position in the detail, and the verb is not stored", async () => {
      const res = await post("a:bad", "export default (");
      const body = await res.text();
      assert.equal(res.status, 422, body);
      assert.equal(problemCode(body), "invalid-source");
      assert.match((JSON.parse(body) as { detail: string }).detail, /verb:1:17/);
      assert.equal((await fetch(`${srv.origin}${BASE}/v1/a:bad/meta`)).status, 404);
    });

    it("a source the parser cannot hold in memory is 422 invalid-source and is not stored", async () => {
      // Far deeper than any driver's parser stack (about 3100 levels in a pool worker), under the 256 KiB cap.
      const res = await post("a:deep", `export default ${"[".repeat(200_000)}`);
      const body = await res.text();
      assert.equal(res.status, 422, body);
      assert.equal(problemCode(body), "invalid-source");
      assert.match((JSON.parse(body) as { detail: string }).detail, d.deep);
      assert.equal((await fetch(`${srv.origin}${BASE}/v1/a:deep/meta`)).status, 404);
    });

    it("valid source still deploys with 201", async () => {
      assert.equal((await post("a:good", "export default () => 1")).status, 201);
    });
  });
}
