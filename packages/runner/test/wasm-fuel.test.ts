// `fuelImport` (src/wasm.ts): the host side of restactd:wasm-runner/fuel (restactd wasm-runner.md "Per-frame
// mode"). compose forwards to the embedder's invoke with two arguments, maps a refusal to the WIT err arm, and
// hands the lent fuel straight back. No wasm here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fuelImport, fuelImportAsync } from "../src/wasm.ts";

const fuel = (invoke: (...a: unknown[]) => unknown) =>
  fuelImport(invoke, () => assert.fail("composeLimited was called"));

test("fuel.compose returns the wiring's ok reply and back equal to lent", () => {
  for (const lent of [0n, 7n, 2n ** 64n - 1n]) {
    const calls: unknown[][] = [];
    const input = Uint8Array.of(9);
    const f = fuel((...a) => {
      calls.push(a);
      return { tag: "ok", val: Uint8Array.of(1, 2) };
    });
    assert.deepEqual(f.compose("v", input, lent), {
      reply: { tag: "ok", val: Uint8Array.of(1, 2) },
      back: lent,
    });
    // Exactly two arguments: lent must never reach the embedder.
    assert.deepEqual(calls, [["v", input]]);
  }
});

for (const [name, make] of [
  ["fuelImport", fuelImport],
  ["fuelImportAsync", fuelImportAsync],
] as const) {
  test(`${name}: composeLimited forwards the limits and never the lent fuel, and compose is not called`, async () => {
    const calls: unknown[][] = [];
    const input = Uint8Array.of(9);
    const f = make(
      (() => assert.fail("compose was called")) as never,
      ((...a: unknown[]) => {
        calls.push(a);
        return { tag: "ok", val: Uint8Array.of(1) };
      }) as never,
    );
    const limits = [{ fuel: 5n }, { wallMs: 100 }, { fuel: 5n, wallMs: 100 }];
    for (const l of limits) {
      assert.deepEqual(await f.composeLimited("v", input, l, 7n), {
        reply: { tag: "ok", val: Uint8Array.of(1) },
        back: 7n,
      });
    }
    assert.deepEqual(
      calls,
      limits.map((l) => ["v", input, l]),
    );
  });

  test(`${name}: composeLimited returns a refusal as err, and rethrows a host failure`, async () => {
    const val = { code: "unsupported-feature", message: "m" };
    let thrown: unknown = Object.assign(new Error("m"), { payload: val });
    const f = make(
      (() => assert.fail("compose was called")) as never,
      (() => {
        throw thrown;
      }) as never,
    );
    assert.deepEqual(await f.composeLimited("v", Uint8Array.of(), {}, 7n), {
      reply: { tag: "err", val },
      back: 7n,
    });
    thrown = new Error("x");
    await assert.rejects(
      async () => f.composeLimited("v", Uint8Array.of(), {}, 7n),
      (e) => e === thrown,
    );
  });
}

test("fuel.compose returns a refusal as err, with back equal to lent", () => {
  const refusal = Object.assign(new Error("m"), { payload: { code: "forbidden", message: "m" } });
  const f = fuel(() => {
    throw refusal;
  });
  assert.deepEqual(f.compose("v", Uint8Array.of(), 7n), {
    reply: { tag: "err", val: { code: "forbidden", message: "m" } },
    back: 7n,
  });
});

test("fuel.compose rethrows a host failure", () => {
  // A refusal needs string code and message; anything else is the host failing and must not become a verb err.
  const plain = new Error("x");
  const numeric = Object.assign(new Error("y"), { payload: { code: 5, message: "m" } });
  for (const thrown of [plain, numeric]) {
    const f = fuel(() => {
      throw thrown;
    });
    assert.throws(
      () => f.compose("v", Uint8Array.of(), 1n),
      (e) => e === thrown,
    );
  }
});

test("fuel.settle does nothing and calls nothing", () => {
  let called = false;
  const f = fuel(() => {
    called = true;
  });
  assert.equal(f.settle(5n), undefined);
  assert.equal(called, false);
});
