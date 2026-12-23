// What an /mcp request's body may hold while its tool call waits: not the body, its text or its parsed tree (#829).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const child = fileURLToPath(new URL("./mcpRetention.child.ts", import.meta.url));

// A parsed tree of this shape is over 20 times its body. The encoded input a call keeps is at most the body's length, so
// the bound leaves room for it and for collector noise.
const BOUND = 5;

describe("mcp: what a waiting tool call holds of its request body", () => {
  for (const [name, which, ran] of [
    ["call_action with a dense input, while the runner holds it", "run", 1],
    ["call_action with a dense input, while the verb lookup holds it", "lookup", 0],
    ["a dense params._meta the call does not need, while the runner holds it", "meta", 1],
    ["a dense unknown member of the message, while the runner holds it", "member", 1],
    ["get_object, while its store read is held", "object", 0],
  ] as const) {
    it(`${name} (#829)`, () => {
      const flags = ["--expose-gc", "--max-old-space-size=1024"];
      const r = spawnSync(process.execPath, [...flags, child, which], {
        encoding: "utf8",
        timeout: 120_000,
      });
      assert.equal(r.status, 0, r.stderr);
      const got = JSON.parse(r.stdout) as Record<"length" | "held" | "ranAtSample", number>;
      assert.equal(got.ranAtSample, ran, "the call was sampled at the step the case names");
      assert.ok(got.length > 1_000_000, `the body was ${got.length} bytes`);
      assert.ok(
        got.held <= BOUND * got.length,
        `a ${got.length} byte body left ${got.held} held: ${(got.held / got.length).toFixed(1)}x`,
      );
    });
  }
});
