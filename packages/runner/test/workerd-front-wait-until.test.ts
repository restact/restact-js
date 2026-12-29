// The front hands waitUntil what the core asks it to hold, and holds no call by itself (#707). The core's half is
// core/test/buildHold.test.ts, and workerd's is core/test/workerdBuildFlight.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { IN, mk, opts, SRC, wasmCall } from "./workerd-front-helpers.ts";

test("wasmVerbs.hold passes its promise to waitUntil", async () => {
  const held: unknown[] = [];
  const { raw } = await mk({}, { waitUntil: (p: unknown) => void held.push(p) });
  const build = Promise.resolve("built");
  (raw.wasmVerbs as unknown as { hold(p: Promise<unknown>): void }).hold(build);
  assert.equal(held.length, 1);
  assert.equal(held[0], build);
});

test("no call is held by the driver itself", async () => {
  const held: unknown[] = [];
  const { driver, fake } = await mk({}, { waitUntil: (p: unknown) => void held.push(p) });
  await driver.wasmVerbs.compile(new Uint8Array(8), { recompile: true });
  await driver.wasmVerbs.invoke(new Uint8Array(8), IN, wasmCall());
  await driver.invoke(SRC, IN, opts());
  await driver.validate(SRC);
  assert.ok(fake.ops("tryAdmit").length >= 4, "each call reached the namespace");
  assert.deepEqual(held, []);
});
