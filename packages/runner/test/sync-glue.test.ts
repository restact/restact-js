// jco's glue for the synchronous builds asks WebAssembly.promising for results it never reads. Where the engine has no
// JSPI it must not call it: each such call throws, at about 5 ms a throw (#796).
import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFrame, FRAME_RUN } from "../src/frame.ts";
import { loadRunner } from "../src/load.ts";
import { enc, makeJ, okV, skipNoJspi, source, verb } from "./inprocess-jspi-helpers.ts";
import { fixture, recorded } from "./wasm-contract.ts";

const wasmGlobal = WebAssembly as unknown as { promising?: (...a: unknown[]) => unknown };

// Counts every call that reaches the engine's WebAssembly.promising, then does what the engine would do.
async function countingPromising(fn: (calls: () => number) => Promise<void>): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(WebAssembly, "promising");
  const real = wasmGlobal.promising;
  let calls = 0;
  Object.defineProperty(WebAssembly, "promising", {
    configurable: true,
    writable: true,
    value: (...a: unknown[]) => {
      calls++;
      if (!real) throw new TypeError("WebAssembly.promising is not a function");
      return real.apply(WebAssembly, a);
    },
  });
  try {
    await fn(() => calls);
  } finally {
    if (original) Object.defineProperty(WebAssembly, "promising", original);
    else delete wasmGlobal.promising;
  }
}

// Makes the engine one without WebAssembly.promising and counts the reads of it. The glue's typeof check is one read per
// instantiation; a call on top of it, which would throw, is another.
async function withoutPromising(fn: (reads: () => number) => Promise<void>): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(WebAssembly, "promising");
  let reads = 0;
  Object.defineProperty(WebAssembly, "promising", {
    configurable: true,
    get: () => {
      reads++;
      return undefined;
    },
  });
  try {
    await fn(() => reads);
  } finally {
    if (original) Object.defineProperty(WebAssembly, "promising", original);
    else delete wasmGlobal.promising;
  }
}

const echo = () => encodeFrame(FRAME_RUN, enc("function invoke(i){return i}"), enc("hi"));

const wasmCall = (name: string) => ({
  deadlineMs: 60_000,
  expectedSha256: recorded()[name] as string,
  fuel: 100_000_000,
  memoryBytes: 32 * 1024 * 1024,
});

// Each own property's descriptor fields, to compare by identity: deepStrictEqual does not find Node 24's
// WebAssembly.JSTag equal to itself.
const ownProperties = () =>
  new Map(
    Reflect.ownKeys(WebAssembly).map((key) => {
      const d = Object.getOwnPropertyDescriptor(WebAssembly, key) as PropertyDescriptor;
      return [String(key), [d.value, d.get, d.set, d.writable, d.enumerable, d.configurable]];
    }),
  );

for (const mode of ["instantiate", "instantiateSync"] as const) {
  test(`${mode} of the synchronous js build does not call an absent promising`, async () => {
    const runner = await loadRunner(source().wasm);
    await withoutPromising(async (reads) => {
      const inst = await runner[mode]();
      assert.ok(reads() <= 1, `${reads()} reads of WebAssembly.promising`);
      assert.deepEqual(inst.invoke(echo()), enc("hi"));
    });
  });
}

test("a wasm compile and invoke on the synchronous builds do not call an absent promising", async () => {
  await withoutPromising(async (reads) => {
    const runner = await makeJ({ asyncImports: false });
    try {
      const compiled = await runner.wasmVerbs.compile(fixture("probe"), { recompile: false });
      assert.ok(compiled.ok, JSON.stringify(!compiled.ok && compiled.error));
      const compileReads = reads();
      // Byte 0 of the probe echoes the rest of the input.
      const input = Uint8Array.of(0, ...enc("hi"));
      const out = await runner.wasmVerbs.invoke(compiled.value.artifact, input, wasmCall("probe"));
      assert.equal(okV(out), "hi");
      const invokeReads = reads() - compileReads;
      assert.ok(
        compileReads <= 1 && invokeReads <= 1,
        `reads of WebAssembly.promising: ${compileReads} in compile, ${invokeReads} in invoke`,
      );
    } finally {
      await runner.close();
    }
  });
});

test("the JSPI build still uses the engine's promising", { skip: skipNoJspi }, async () => {
  await countingPromising(async (calls) => {
    const runner = await makeJ({ asyncImports: true });
    try {
      let composed = 0;
      const out = await runner.invoke(verb("return compose('child', 'in');"), enc(""), {
        deadlineMs: 60_000,
        imports: {
          compose: {
            invoke: async () => {
              composed++;
              return enc("later");
            },
          },
        },
      });
      assert.equal(okV(out), "later");
      assert.equal(composed, 1, "the async import must have been called");
      assert.ok(calls() > 0, "the JSPI build must reach WebAssembly.promising");
    } finally {
      await runner.close();
    }
  });
});

test("a get or set left on Object.prototype does not stop a synchronous instantiation", async () => {
  const runner = await loadRunner(source().wasm);
  for (const name of ["get", "set"]) {
    Object.defineProperty(Object.prototype, name, { configurable: true, value: () => undefined });
    let out: Uint8Array;
    try {
      out = runner.instantiateSync().invoke(echo());
    } finally {
      delete (Object.prototype as Record<string, unknown>)[name];
    }
    assert.deepEqual(out, enc("hi"), name);
  }
});

test("instantiating the synchronous builds leaves the WebAssembly global as it was", async () => {
  const before = ownProperties();
  const js = await loadRunner(source().wasm);
  await js.instantiate();
  js.instantiateSync();
  const runner = await makeJ({ asyncImports: false });
  try {
    const compiled = await runner.wasmVerbs.compile(fixture("probe"), { recompile: false });
    assert.ok(compiled.ok, "the compiler must have been instantiated");
    const out = await runner.wasmVerbs.invoke(
      compiled.value.artifact,
      Uint8Array.of(0),
      wasmCall("probe"),
    );
    assert.ok(out.ok, "the wasm runtime must have been instantiated");
  } finally {
    await runner.close();
  }
  const after = ownProperties();
  assert.deepEqual([...after.keys()], [...before.keys()]);
  for (const [name, fields] of after) {
    for (const [i, field] of fields.entries()) assert.equal(field, before.get(name)?.[i], name);
  }
});
