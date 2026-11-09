// The Node entry's defaults: no wasm option, so the fs-backed source is what loads the runner.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPool, createRunner } from "../src/node/index.ts";
import { ensureGen } from "./helpers.ts";
import { bytes, ok, text, verb } from "./invoke-helpers.ts";

test("node: createRunner and createPool load the runner with no wasm option", async () => {
  ensureGen();
  const r = createRunner();
  assert.equal(
    text(ok(await r.invoke(verb("return 'r'"), bytes(""), { deadlineMs: 20_000 }))),
    "r",
  );
  await r.close();
  const p = createPool();
  assert.equal(
    text(ok(await p.invoke(verb("return 'p'"), bytes(""), { deadlineMs: 20_000 }))),
    "p",
  );
  await p.close();
});
