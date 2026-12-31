// The generated glues (gen/) and the rewrite that makes them (scripts/glue.ts): one core instance per
// instantiation, no state shared between instances, and a refusal for any glue or module pair it does not know.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { jspiCoreFile } from "../src/coreNames.ts";
import { encodeFrame, FRAME_RUN } from "../src/frame.ts";
import { pluginFunctions } from "../src/plugin.ts";
import { createWasiStubs } from "../src/stubs.ts";
import { fuelImport, fuelImportAsync } from "../src/wasm.ts";
import { encodeRun, FUEL_IMPORT } from "../src/wasmFrame.ts";
import { ensureGen, PKG } from "./helpers.ts";
import { enc, makeJ, skipNoJspi, verb } from "./inprocess-jspi-helpers.ts";
import { fixture } from "./wasm-contract.ts";

type Root = { invoke(frame: Uint8Array): Uint8Array | Promise<Uint8Array> };
type Glue = {
  instantiate(get: (name: string) => WebAssembly.Module, imports: unknown): Root | Promise<Root>;
};
type Plugin = Record<string, Record<string, (...args: never[]) => unknown>>;
type Build = { name: string; dir: string; wasm: boolean; jspi: boolean };

const BUILDS: Build[] = [
  { name: "js_runner", dir: "", wasm: false, jspi: false },
  { name: "js_runner_jspi", dir: "js_runner_jspi", wasm: false, jspi: true },
  { name: "wasm_runner", dir: "wasm_runner", wasm: true, jspi: false },
  { name: "wasm_runner_jspi", dir: "wasm_runner_jspi", wasm: true, jspi: true },
];

// `called` records every import of the kind jco can suspend that the build reached.
async function loader(b: Build) {
  const gen = ensureGen();
  const glue = (await import(join(gen, b.dir, `${b.name}.js`))) as Glue;
  const cache = new Map<string, WebAssembly.Module>();
  const get = (name: string) => {
    let file = b.wasm ? `${b.dir}/${name}` : name;
    if (b.name === "js_runner_jspi") file = jspiCoreFile("js_runner_jspi", name);
    if (b.name === "wasm_runner_jspi") file = jspiCoreFile("wasm_runner_jspi", name);
    let m = cache.get(file);
    if (!m) {
      m = new WebAssembly.Module(readFileSync(join(gen, file)));
      cache.set(file, m);
    }
    return m;
  };
  return async (over: Plugin = {}, called: string[] = []) => {
    const plugin: Plugin = Object.fromEntries(
      Object.entries(pluginFunctions).map(([iface, fns]) => [
        `rest-act:plugin/${iface}`,
        Object.fromEntries(
          fns.map((fn) => [
            fn,
            (...args: never[]) => {
              called.push(`${iface}#${fn}`);
              return over[`rest-act:plugin/${iface}`]?.[fn]?.(...args);
            },
          ]),
        ),
      ]),
    );
    const compose = (_verb: string, input: Uint8Array) => {
      called.push("fuel#compose");
      return { tag: "ok" as const, val: input };
    };
    const stubs = createWasiStubs({}) as unknown as Plugin;
    const clock = stubs["wasi:clocks/monotonic-clock"];
    const now = clock?.now;
    assert.ok(clock && now, "the stubs supply no monotonic-clock now");
    const root = await glue.instantiate(get, {
      ...stubs,
      // Only the js build's JSPI transpile makes `now` suspending.
      "wasi:clocks/monotonic-clock": {
        ...clock,
        now: () => {
          called.push("clock#now");
          return now();
        },
      },
      ...plugin,
      ...(b.wasm && {
        [FUEL_IMPORT]: b.jspi
          ? fuelImportAsync(async (v, i) => compose(v, i))
          : fuelImport(compose),
      }),
    });
    return root;
  };
}

// Counts every core instance made, by either route the glue has.
async function countingInstances<T>(fn: () => Promise<T>): Promise<number> {
  const real = { instantiate: WebAssembly.instantiate, Instance: WebAssembly.Instance };
  let n = 0;
  WebAssembly.instantiate = ((...a: Parameters<typeof WebAssembly.instantiate>) => {
    n++;
    return real.instantiate(...a);
  }) as typeof WebAssembly.instantiate;
  WebAssembly.Instance = new Proxy(real.Instance, {
    construct(target, args, newTarget) {
      n++;
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    await fn();
  } finally {
    WebAssembly.instantiate = real.instantiate;
    WebAssembly.Instance = real.Instance;
  }
  return n;
}

let probe: Promise<{ artifact: Uint8Array; artifactSha256: string }> | undefined;
const compiledProbe = () =>
  (probe ??= (async () => {
    const r = await makeJ({ asyncImports: false });
    try {
      const o = await r.wasmVerbs.compile(fixture("probe"), { recompile: false });
      assert.ok(o.ok, "the probe must compile");
      return o.value;
    } finally {
      await r.close();
    }
  })());

const jsRun = (body: string) => encodeFrame(FRAME_RUN, enc(verb(body)), enc("hi"));
const wasmRun = async (...input: number[]) => {
  const p = await compiledProbe();
  return encodeRun({
    hash: p.artifactSha256,
    fuel: 100_000_000,
    memory: 16 * 1024 * 1024,
    artifact: p.artifact,
    input: Uint8Array.from(input),
    http: false,
  });
};
const call = async (root: Root, frame: Uint8Array) => root.invoke(frame);

for (const b of BUILDS) {
  const skip = b.jspi ? skipNoJspi : false;

  test(`${b.name}: one instantiation creates exactly one WebAssembly instance`, {
    skip,
  }, async () => {
    const make = await loader(b);
    assert.equal(await countingInstances(() => make()), 1);
  });

  // The glue makes Suspending imports without a may-block check, so this is what keeps SuspendError away.
  if (b.jspi)
    test(`${b.name}: instantiating calls no suspending import`, { skip }, async () => {
      const make = await loader(b);
      const called: string[] = [];
      const root = await make({}, called);
      assert.equal(called.length, 0, called.join());
      // The counters are wired: a verb reaches them.
      const frame = b.wasm
        ? await wasmRun(5, 1, "c".charCodeAt(0))
        : jsRun('publish("t", "n"); return "";');
      await call(root, frame);
      assert.ok(called.includes(b.wasm ? "fuel#compose" : "event#publish"), called.join());
    });

  test(`${b.name}: a failed instance leaves another of the build serving`, {
    skip,
  }, async () => {
    const make = await loader(b);
    let threw = 0;
    const a = await make({
      "rest-act:plugin/event": {
        publish: () => {
          threw++;
          throw new Error("host failure");
        },
      },
    });
    const c = await make();
    // Byte 3 traps the probe; the js verb's import fails on the host side.
    const bad = b.wasm ? await wasmRun(3) : jsRun('publish("t", "n"); return "";');
    const good = b.wasm ? await wasmRun(8) : jsRun("return input;");
    await assert.rejects(call(a, bad));
    if (!b.wasm) assert.equal(threw, 1);
    // Byte 8 counts in linear memory, so 1 also means the trapped instance left nothing behind.
    assert.deepEqual(await call(c, good), b.wasm ? Uint8Array.of(1, 0, 0, 0) : enc("hi"));
    // The js runner takes one call per instance; the wasm runner starts a fresh guest inside, so it is not asked.
    if (b.wasm) return;
    await assert.rejects(call(c, good), "a second call on the instance that succeeded");
    await assert.rejects(call(a, good), "a second call on the instance that failed");
  });
}

// ---- scripts/glue.ts --------------------------------------------------------------------------------------------------

type Lean = (
  glue: string,
  build: { name: string; jco: string; jspi: boolean; shim: Uint8Array; fixup: Uint8Array },
) => string;
const leanGlue = async () => ((await import("../scripts/glue.ts")) as { leanGlue: Lean }).leanGlue;

const temps: string[] = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

// jco's own output, as transpile.ts asks for it, before any rewrite.
function jco(name: string, extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "glue-"));
  temps.push(dir);
  const r = spawnSync(
    join(PKG, "node_modules", ".bin", "jco"),
    [
      "transpile",
      join(PKG, "vendor", "js_runner.wasm"),
      "-o",
      dir,
      "--instantiation",
      "async",
      "--no-nodejs-compat",
      "--name",
      name,
      ...extra,
    ],
    { encoding: "utf8", timeout: 90_000 },
  );
  assert.equal(r.status, 0, r.stderr);
  return {
    name,
    jspi: extra.length > 0,
    glue: readFileSync(join(dir, `${name}.js`), "utf8"),
    shim: new Uint8Array(readFileSync(join(dir, `${name}.core2.wasm`))),
    fixup: new Uint8Array(readFileSync(join(dir, `${name}.core3.wasm`))),
  };
}
type Input = ReturnType<typeof jco>;
const built = new Map<string, Input>();
function input(name: "js_runner" | "js_runner_jspi"): Input {
  let got = built.get(name);
  if (got) return got;
  if (name === "js_runner") got = jco(name);
  else {
    // Some of the plugin functions and `now` are enough to make jco emit the conditional helper.
    got = jco(name, [
      "--async-mode",
      "jspi",
      "--async-imports",
      "rest-act:plugin/event@0.1.0#publish",
      "wasi:clocks/monotonic-clock@0.2.12#now",
      "--async-exports",
      "invoke",
    ]);
  }
  built.set(name, got);
  return got;
}
const JCO = (
  JSON.parse(
    readFileSync(join(PKG, "node_modules/@bytecodealliance/jco/package.json"), "utf8"),
  ) as { version: string }
).version;
const lean = async (i: Input, over: Partial<Input & { jco: string }> = {}) =>
  (await leanGlue())(over.glue ?? i.glue, {
    name: i.name,
    jco: over.jco ?? JCO,
    jspi: i.jspi,
    shim: over.shim ?? i.shim,
    fixup: over.fixup ?? i.fixup,
  });
const refusedBy = (name: string) => (e: unknown) =>
  e instanceof Error && e.message.startsWith(`${name}: `);

for (const name of ["js_runner", "js_runner_jspi"] as const) {
  test(`leanGlue (${name}): deterministic, drops the shim and fixup, and refuses its own output`, async () => {
    const i = input(name);
    assert.match(i.glue, /\bexports[02]\b/, "jco's glue no longer has the pair this rewrites");
    const out = await lean(i);
    assert.equal(await lean(i), out);
    assert.doesNotMatch(out, /\bexports[02]\b/);
    await assert.rejects(lean(i, { glue: out }), refusedBy(name));
  });
}

// `find` picks one whole piece of jco's text.
const PIECES: { what: string; on: "js_runner" | "js_runner_jspi"; find: RegExp }[] = [
  {
    what: "unlink's shim instantiation",
    on: "js_runner",
    find: /^.*\(\{exports: exports0\} = yield instantiateCore\(yield module1\)\);\n/m,
  },
  {
    what: "a trampoline entry",
    on: "js_runner",
    find: /^\t+\["7"\]: (?:Object\.assign\()?trampoline\d+.*\n/m,
  },
  {
    what: "a Context class",
    on: "js_runner",
    find: /^\tclass ContextRepTable extends RepTable \{\n[\s\S]*?\n\t\}\n/m,
  },
  {
    what: "the conditional helper",
    on: "js_runner_jspi",
    find: /^const \$cm\$conditionalSuspendingHostImport = [\s\S]*?\}\)\.exports\.run;\n/m,
  },
];
for (const p of PIECES) {
  test(`leanGlue: refuses a glue with ${p.what} missing or doubled`, async () => {
    const i = input(p.on);
    await lean(i); // the control: the untouched glue is accepted
    const found = p.find.exec(i.glue)?.[0];
    assert.ok(found, `jco's glue has no ${p.what}`);
    const missing = i.glue.replace(found, () => "");
    const doubled = i.glue.replace(found, () => found + found);
    await assert.rejects(lean(i, { glue: missing }), refusedBy(i.name), "missing");
    await assert.rejects(lean(i, { glue: doubled }), refusedBy(i.name), "doubled");
  });
}

// The rewritten class shares its parent's prototype, so a static nobody re-sets would be lost.
test("leanGlue: refuses a shared class that has a static nothing re-sets", async () => {
  const i = input("js_runner");
  await lean(i);
  const head = "return class AsyncTask {\n";
  assert.ok(i.glue.includes(head), "jco's glue has no shared AsyncTask class");
  const glue = i.glue.replace(head, `${head}\t\tstatic added = 1;\n`);
  await assert.rejects(lean(i, { glue }), refusedBy(i.name));
});

// The sections of a core module, as [id, header start, body start, end].
function sections(b: Uint8Array) {
  const out: [number, number, number, number][] = [];
  for (let p = 8; p < b.length; ) {
    const start = p;
    const id = b[p++] as number;
    let size = 0;
    for (let shift = 0; ; shift += 7) {
      const c = b[p++] as number;
      size |= (c & 0x7f) << shift;
      if (c < 0x80) break;
    }
    out.push([id, start, p, p + size]);
    p += size;
  }
  return out;
}

test("leanGlue: refuses a fixup module that fills the table in another order", async () => {
  const i = input("js_runner");
  await lean(i);
  const [, , body] = sections(i.fixup).find(([id]) => id === 9) ?? [0, 0, 0, 0];
  // One active segment: count, flags, `i32.const 0; end`, the function count, then the function indices.
  const first = body + 6;
  assert.deepEqual([...i.fixup.subarray(body, body + 5)], [1, 0, 0x41, 0, 0x0b]);
  assert.deepEqual([...i.fixup.subarray(first, first + 2)], [0, 1]);
  const fixup = i.fixup.slice();
  fixup.set([1, 0], first);
  assert.ok(WebAssembly.validate(fixup));
  await assert.rejects(lean(i, { fixup }), refusedBy(i.name));
});

test("leanGlue: refuses a fixup module that does not start _initialize", async () => {
  const i = input("js_runner");
  await lean(i);
  const start = sections(i.fixup).find(([id]) => id === 8);
  assert.ok(start, "the fixup has no start section");
  const fixup = Uint8Array.from([...i.fixup.subarray(0, start[1]), ...i.fixup.subarray(start[3])]);
  assert.ok(WebAssembly.validate(fixup));
  await assert.rejects(lean(i, { fixup }), refusedBy(i.name));
});

// The first function that passes its first two parameters on, with the two swapped: still valid, still the right callee.
test("leanGlue: refuses a shim that hands its arguments over in another order", async () => {
  const i = input("js_runner");
  await lean(i);
  const [, , body, end] = sections(i.shim).find(([id]) => id === 10) ?? [0, 0, 0, 0];
  const GET = 0x20;
  let at = body;
  while (at < end && [GET, 0, GET, 1].some((x, k) => i.shim[at + k] !== x)) at++;
  assert.ok(at < end, "no shim function passes two parameters");
  const shim = i.shim.slice();
  shim.set([GET, 1, GET, 0], at);
  assert.ok(WebAssembly.validate(shim));
  await assert.rejects(lean(i, { shim }), refusedBy(i.name));
});

test("leanGlue: refuses a conditional helper that does more than the one it replaces", async () => {
  const i = input("js_runner_jspi");
  await lean(i);
  const slow = "slow: new context.WebAssembly.Suspending(fn)";
  assert.ok(i.glue.includes(slow), "jco's glue has no suspending path");
  const glue = i.glue.replace(
    slow,
    "slow: new context.WebAssembly.Suspending((...a) => (check(context), fn(...a)))",
  );
  await assert.rejects(lean(i, { glue }), refusedBy(i.name));
});

test("leanGlue: refuses the glue of a jco it was not written for", async () => {
  const i = input("js_runner");
  await assert.rejects(lean(i, { jco: "1.44.1" }), refusedBy(i.name));
});

// Each of these is dropped by the rewrite, so a changed one would vanish without a trace.
for (const [what, from, to] of [
  [
    "another initializer",
    "Object.assign(exports1._initialize, { _jcoMaySuspend: false })",
    "exports1._initialize && (() => { throw new Error('init refused'); })",
  ],
  ["no table", '["$imports"]: exports0.$imports', '["$imports"]: null'],
  [
    "one more binding",
    '["$imports"]: exports0.$imports',
    '["$imports"]: exports0.$imports, extra: probe()',
  ],
] as const)
  for (const name of ["js_runner", "js_runner_jspi"] as const)
    test(`leanGlue (${name}): refuses a fixup given ${what}`, async () => {
      const i = input(name);
      await lean(i);
      assert.equal(i.glue.split(from).length, 2, "the glue does not have the piece once");
      await assert.rejects(lean(i, { glue: i.glue.replace(from, () => to) }), refusedBy(name));
    });

test("leanGlue: refuses a glue that takes its fixup from another module", async () => {
  const i = input("js_runner");
  await lean(i);
  const from = 'const module2 = getCoreModule("js_runner.core3.wasm");';
  assert.ok(i.glue.includes(from));
  const glue = i.glue.replace(from, () => from.replace("core3", "core4"));
  await assert.rejects(lean(i, { glue }), refusedBy(i.name));
});
