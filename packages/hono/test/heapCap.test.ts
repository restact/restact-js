// A script's mem_mb below 24 MiB is a real per-call heap cap end to end: core stores it, passes heapBytes, and the
// real runner (in process and on the pool) ends an over-limit call with 507 memory-limit.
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
const drivers = [
  { name: "createRunner", make: () => makeRunner() as Promise<unknown> as Promise<Closable> },
  { name: "createPool", make: () => makePool() as Promise<unknown> as Promise<Closable> },
] as const;

// Retains 8 MiB in 1 MiB typed arrays: it fits the 24 MiB heap and not a 2 MiB one.
const EIGHT =
  "function invoke(input) { var a = []; for (var i = 0; i < 8; i++) a.push(new Uint8Array(1 << 20)); return String(a.length); }";

for (const d of drivers) {
  describe(`script mem_mb below 24 MiB over Hono on the real runner, ${d.name}`, () => {
    let runner: Closable;
    let server: Awaited<ReturnType<typeof listen>>;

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
      server = await listen(app);
      for (const [name, query] of [
        ["capped", "&mem_mb=2"],
        ["free", ""],
      ]) {
        await anchored(server.origin, `a:${name}`);
        const res = await fetch(
          `${server.origin}${BASE}/act/modules?verb=${encodeURIComponent(`a:${name}`)}&kind=action${query}`,
          { method: "POST", headers: { "content-type": "text/javascript" }, body: EIGHT },
        );
        assert.equal(res.status, 201, `deploying ${name}: ${await res.text()}`);
      }
    });
    after(async () => {
      await server.close();
      await runner.close();
    });

    const post = (name: string) =>
      fetch(`${server.origin}${BASE}/act/a:${name}`, { method: "POST", body: "x" });

    it("an 8 MiB allocation under mem_mb=2 is 507 memory-limit", async () => {
      const res = await post("capped");
      const text = await res.text();
      assert.equal(res.status, 507, text);
      assert.equal(problemCode(text), "memory-limit");
    });

    it("the same source with no mem_mb runs on the full heap", async () => {
      const res = await post("free");
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), "8");
    });
  });
}
