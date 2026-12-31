// What a runner or wasm driver that keeps a call's options holds of the request: never the Request itself.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const child = fileURLToPath(new URL("./optionsRetention.child.ts", import.meta.url));

function run(which: string) {
  const r = spawnSync(process.execPath, ["--expose-gc", "--max-old-space-size=512", child, which], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as { alive: boolean; kept: number };
}

describe("kept call options do not keep the request alive", () => {
  for (const [who, which] of [
    ["a runner", "script"],
    ["a wasm driver", "wasm"],
  ] as const) {
    it(`${who} that keeps its invoke options, imports deleted`, () => {
      assert.deepEqual(run(which), { alive: false, kept: 1 });
    });

    it(`the harness sees a request ${who}'s kept options do reach`, () => {
      assert.deepEqual(run(`${which}-pinned`), { alive: true, kept: 1 });
    });
  }

  it("a finished deadline's kept done() frees the async context it was made in", () => {
    assert.deepEqual(run("done"), { alive: false, kept: 1 });
  });
});
