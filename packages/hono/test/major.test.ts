// The suite runs on Hono 4, and on Hono 5 under `pnpm test:hono5`. A run that loads the other major proves nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import * as five from "hono-5";
import { bundleApp } from "./external-helpers.ts";
import { HONO } from "./harness.ts";

const manifest = (dir: string) =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../node_modules/${dir}/package.json`, import.meta.url)),
      "utf8",
    ),
  ) as { version: string; peerDependencies?: Record<string, string> };

it("the tests load the Hono the run names", () => {
  assert.ok(HONO === "hono" || HONO === "hono-5", HONO);
  assert.equal((Hono as unknown) === five.Hono, HONO === "hono-5");
  assert.match(manifest(HONO).version, HONO === "hono-5" ? /^5\./ : /^4\./);
});

it("the bundled app holds the same Hono", async () => {
  // Only Hono 4 has app.mount().
  assert.equal((await bundleApp()).includes("applicationHandler"), HONO === "hono");
});
