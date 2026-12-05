// `nested` on the workerd front's tree (ADR 0023 amendment 2026-12-04, #301): the front accepts a boolean and refuses anything
// else as host-error before any RPC, like every other malformed part of a tree. It does not use the flag.
import assert from "node:assert/strict";
import { test } from "node:test";
import { IN, isErr, mk, okRun, SRC, TENANT, wasmCall } from "./workerd-front-helpers.ts";

const opts = (o: Record<string, unknown> = {}) => ({ deadlineMs: 5000, ...o });

test("workerd front: a non-boolean nested is host-error before any RPC, on all four calls", async () => {
  const { driver, fake } = await mk();
  for (const nested of ["true", 1, 0, null, {}, []]) {
    const tree = { token: "t", tenant: TENANT, nested };
    const label = "nested " + JSON.stringify(nested);
    assert.ok(
      isErr(await driver.invoke(SRC, IN, opts({ tree })), "host-error"),
      label + ": invoke",
    );
    assert.ok(
      isErr(await driver.validate(SRC, { tree } as never), "host-error"),
      label + ": validate",
    );
    assert.ok(
      isErr(await driver.wasmVerbs.invoke(new Uint8Array(8), IN, wasmCall({ tree })), "host-error"),
      label + ": wasm invoke",
    );
    assert.ok(
      isErr(
        await driver.wasmVerbs.compile(new Uint8Array(8), { recompile: false, tree } as never),
        "host-error",
      ),
      label + ": compile",
    );
  }
  assert.deepEqual(fake.log, [], "a malformed tree reached the namespace");
});

test("workerd front: a boolean nested is accepted and the tree still takes one session", async () => {
  const { driver, fake } = await mk({ run: () => okRun() });
  for (const nested of [true, false]) {
    const o = await driver.invoke(
      SRC,
      IN,
      opts({ tree: { token: "t" + nested, tenant: TENANT, nested } }),
    );
    assert.equal(o.ok, true, "nested " + nested + ": " + JSON.stringify(o));
  }
  assert.equal(
    fake.sessions.length,
    2,
    "each tree is its own session; nested does not change slot admission",
  );
});
