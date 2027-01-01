// #314 W3c (ADR 0026 sections 1, 6 and 7; ADR 0015 section 5; W3b decisions section 3, section 6 "W3c" item 3): the cc child runs
// VALIDATE on the pinned wasm_compiler's sync build and returns the envelope bytes. No JSPI: the compiler imports WASI only,
// so this runs on Node 22 as well. The reference is the in-process driver's wasmVerbs.compile.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { encodeFrame, FRAME_RUN } from "../src/frame.ts";
import { createWasmVerbs } from "../src/wasm.ts";
import { decodeEnvelope, encodeRun, encodeValidate, VALIDATE_TRAP } from "../src/wasmFrame.ts";
import { ensureGen, fileUrl } from "./helpers.ts";
import {
  b,
  compiledFixtures,
  emptyModule,
  errorOf,
  fixture,
  type Instantiate,
  loadCc,
  loadCompileChild,
  MiB,
  okValue,
  recorded,
  utf8,
  validateFrame,
  wrFwd,
} from "./wasm-child-helpers.ts";

const child = async () => loadCompileChild(await loadCc());
const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");

for (const name of Object.keys(recorded())) {
  test(`cc child: the envelope for ${name} decodes to the in-process compile's envelope`, async () => {
    const f = wrFwd();
    const out = await (await child()).run(validateFrame(name), f.fwd, { kind: "cc" });
    const env = decodeEnvelope(okValue(out));
    const { verbs } = await compiledFixtures();
    const ref = await verbs.compile(fixture(name), { recompile: false });
    assert.ok(ref.ok);
    assert.equal(env.hash, ref.value.artifactSha256);
    assert.equal(env.hash, recorded()[name], "the hash is not the one artifacts.json records");
    assert.deepEqual(env.imports, ref.value.imports);
    assert.deepEqual(env.functions, ref.value.functions);
    assert.equal(hex(env.artifact), hex(ref.value.artifact));
    assert.deepEqual(f.events, [], "the compile reached the front");
  });
}

// Fixtures the compiler refuses: the child returns the same {code, message} the in-process driver does, minted.
for (const name of ["sockets", "not-a-component"]) {
  test(`cc child: ${name} is refused exactly as the in-process compile refuses it`, async () => {
    const f = wrFwd();
    const out = await (await child()).run(validateFrame(name), f.fwd, { kind: "cc" });
    const { verbs } = await compiledFixtures();
    const ref = await verbs.compile(fixture(name), { recompile: false });
    assert.ok(!ref.ok, "the reference accepted it, so this proves nothing");
    assert.deepEqual(errorOf(out), ref.error);
    assert.deepEqual(f.events, []);
  });
}

// H14: the compiler's own stderr decides what a trap means. The seam is the one wasm-compile.test.ts uses for the driver:
// the environment getter writes the marker to the compiler's stderr and traps, which no component can cause cheaply.
function trapping(base: Instantiate, text: string | undefined, fired: { n: number }): Instantiate {
  return (get, imports) => {
    const k = Object.keys(imports).find((x) => x.startsWith("wasi:cli/environment")) as string;
    const s = Object.keys(imports).find((x) => x.startsWith("wasi:cli/stderr")) as string;
    assert.ok(k && s, "the child's imports hold no wasi:cli/environment and stderr");
    (imports[k] as { getEnvironment(): unknown }).getEnvironment = () => {
      fired.n++;
      if (text !== undefined)
        (imports[s] as { getStderr(): { blockingWriteAndFlush(b: Uint8Array): void } })
          .getStderr()
          .blockingWriteAndFlush(utf8(text));
      throw new WebAssembly.RuntimeError("unreachable");
    };
    return base(get, imports);
  };
}

for (const [label, text] of [
  ["a memory marker", `${VALIDATE_TRAP.markers[0]}9 bytes\n`],
  ["no marker", "something else failed\n"],
] as const) {
  test(`cc child: a trap after ${label} on stderr gives the in-process mapValidateTrap result, at deploy and on recompile`, async () => {
    const deps = await loadCc();
    const gen = ensureGen();
    for (const recompile of [false, true]) {
      const refFired = { n: 0 };
      const v = createWasmVerbs(
        { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) },
        () => false,
        (stubs) => {
          stubs["wasi:cli/environment"].getEnvironment = () => {
            refFired.n++;
            stubs["wasi:cli/stderr"].getStderr().blockingWriteAndFlush(utf8(text));
            throw new WebAssembly.RuntimeError("unreachable");
          };
        },
      );
      const ref = await v.compile(fixture("identity"), { recompile });
      assert.ok(!ref.ok);
      const fired = { n: 0 };
      const c = await loadCompileChild({
        ...deps,
        instantiate: trapping(deps.instantiate, text, fired),
      });
      const f = wrFwd();
      const out = await c.run(validateFrame("identity"), f.fwd, { kind: "cc", recompile });
      // The intercepts fired: a rename of the environment import breaks this loudly instead of passing without a trap.
      assert.equal(fired.n, 1, "the injected trap never ran in the child");
      assert.equal(refFired.n, 1, "the injected trap never ran in the reference");
      assert.deepEqual(errorOf(out), ref.error);
      assert.deepEqual(f.events, []);
    }
    // The marker means the memory refusal only at deploy; on recompile every trap is internal (H14).
    const fired = { n: 0 };
    const c = await loadCompileChild({
      ...deps,
      instantiate: trapping(deps.instantiate, `${VALIDATE_TRAP.markers[0]}9`, fired),
    });
    const deploy = errorOf(await c.run(validateFrame("identity"), wrFwd().fwd, { kind: "cc" }));
    assert.equal(deploy.code, "invalid-component");
    assert.equal(deploy.message, VALIDATE_TRAP.outOfMemory.message);
    const re = errorOf(
      await c.run(validateFrame("identity"), wrFwd().fwd, { kind: "cc", recompile: true }),
    );
    assert.equal(re.code, "internal");
  });
}

test("cc child: each compile instantiates the compiler anew", async () => {
  const deps = await loadCc();
  let n = 0;
  const c = await loadCompileChild({
    ...deps,
    instantiate: (get, imports) => {
      n++;
      return deps.instantiate(get, imports);
    },
  });
  for (let i = 0; i < 2; i++)
    okValue(await c.run(validateFrame("identity"), wrFwd().fwd, { kind: "cc" }));
  assert.equal(n, 2, "the child reused a compiler instance");
});

test("cc child: a kind other than cc is refused with nothing instantiated, and a frame that is not a VALIDATE frame too", async () => {
  const deps = await loadCc();
  let n = 0;
  const c = await loadCompileChild({
    ...deps,
    instantiate: (get, imports) => {
      n++;
      return deps.instantiate(get, imports);
    },
  });
  for (const kind of ["js", "wr", "evil", "", "CC", "__proto__", undefined, 3, null]) {
    const f = wrFwd();
    const out = await c.run(validateFrame("identity"), f.fwd, { kind });
    assert.equal(out.ok, false, `kind ${String(kind)} compiled`);
    assert.deepEqual(f.events, []);
  }
  assert.equal(n, 0, "a refused kind reached the compiler");
  const { env } = await compiledFixtures();
  const probe = env.probe as { hash: string; artifact: Uint8Array };
  const notValidate: unknown[] = [
    encodeRun({ hash: probe.hash, fuel: 1000, memory: 1 << 20, artifact: probe.artifact }),
    encodeFrame(FRAME_RUN, utf8("function invoke() {}"), b()),
    undefined,
    "frame",
    [1, 2, 3],
  ];
  for (const frame of notValidate)
    assert.equal((await c.run(frame as never, wrFwd().fwd, { kind: "cc" })).ok, false);
  assert.equal(n, 0, "a frame that is not VALIDATE reached the compiler");
  // The control: the same child compiles with kind cc, so the refusals above are about the kind and the frame.
  okValue(await c.run(validateFrame("identity"), wrFwd().fwd, { kind: "cc" }));
  assert.equal(n, 1);
  assert.ok(encodeValidate(fixture("identity"), MiB).length > 7);
});

test("cc child: getCoreModule returns a held module and throws on a missing, unknown or inherited name", async () => {
  const gen = ensureGen();
  const ig = (await import(fileUrl(gen, "integrity.js"))) as {
    wasmCompiler: Record<string, string>;
  };
  const names = Object.keys(ig.wasmCompiler).map((k) => k.slice(k.lastIndexOf("/") + 1));
  const [known, other] = names;
  assert.ok(known && other);
  const held = emptyModule();
  let get: ((n: string) => WebAssembly.Module) | undefined;
  const deps = await loadCc();
  const c = await loadCompileChild({
    instantiate: async (gt) => {
      get = gt;
      throw new Error("stop here");
    },
    modules: { [known]: held, "evil.core.wasm": emptyModule() },
  });
  void deps;
  await c.run(validateFrame("identity"), wrFwd().fwd, { kind: "cc" });
  assert.ok(get, "the glue was never handed getCoreModule");
  assert.equal(get(known), held);
  assert.throws(() => get?.(other), "a listed name the child was not given");
  assert.throws(() => get?.("evil.core.wasm"), "a name the integrity map does not list");
  for (const inherited of ["constructor", "__proto__", "toString"])
    assert.throws(() => get?.(inherited), inherited);
});

test("cc child: an instantiate that fails is a failure outcome that leaks none of its text", async () => {
  const c = await loadCompileChild({
    instantiate: async () => {
      throw new Error("SECRET-GLUE-DETAIL at /srv/gen/wasm_compiler.js");
    },
    modules: {},
  });
  const e = errorOf(await c.run(validateFrame("identity"), wrFwd().fwd, { kind: "cc" }));
  assert.equal(e.minted, true);
  assert.doesNotMatch(JSON.stringify(e), /SECRET-GLUE-DETAIL|\/srv\//);
});
