// #314 W3c (ADR 0026 sections 1 and 6, W3b decisions sections 2 and 3, section 6 "W3c" items 4 and the leaf move): the wr and cc
// bundles. Each passes the js bundle's checks (workerd-ship.test.ts) against its own entry closure, glue and map. Memory: one
// bundle is read per case and cc's cores are about 9 MB of base64, so no case holds all three; run under the 2G limit.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bundleDigest, childBuildOf } from "../src/workerd/digest.ts";
import { ensureGen, fileUrl, PKG } from "./helpers.ts";
import { KINDS, loadKindBundle } from "./workerd-kinds-helpers.ts";
import {
  closure,
  loadBundle,
  loadIntegrity,
  loadScan,
  resolveIn,
  sha256,
  stripped,
} from "./workerd-ship-helpers.ts";

const rewritten = (file: string) =>
  stripped(file).replace(/(\bfrom\s*)(["'])(\.{1,2}\/[^"']*?)\.ts\2/g, "$1$2$3.js$2");

for (const [kind, spec] of Object.entries(KINDS)) {
  test(`${kind}: the entry's closure holds the files it runs and none of the dead weight`, async () => {
    ensureGen();
    const scan = await loadScan();
    const { files, unresolved } = closure(scan, spec.entries);
    assert.deepEqual(unresolved, [], "a relative specifier points at a file that does not exist");
    const have = [...files.keys()];
    // The control: a closure that reaches none of these would pass every refusal below by being empty.
    for (const f of spec.mustReach)
      assert.ok(have.includes(f), `${f} is not reached; have ${have.join(", ")}`);
    for (const f of spec.mustNotReach)
      assert.ok(!have.includes(f), `${f} is in the ${kind} closure and would ship dead`);
    for (const p of spec.mustNotPrefix)
      assert.deepEqual(
        have.filter((f) => f.startsWith(p)),
        [],
        `the ${kind} closure reaches ${p}`,
      );
  });

  test(`${kind}: nothing in the closure imports node: or cloudflare:, a bare module or import()`, async () => {
    ensureGen();
    const scan = await loadScan();
    const { files } = closure(scan, spec.entries);
    assert.ok(
      files.size >= spec.mustReach.length - 1,
      "the closure is empty, so this would pass vacuously",
    );
    const bad: string[] = [];
    for (const [f, { specs, code }] of files) {
      for (const s of specs) if (!s.startsWith(".")) bad.push(`${f} imports ${s}`);
      if (/\bimport\s*\(/.test(code)) bad.push(`${f} calls import()`);
    }
    assert.deepEqual(bad, []);
  });

  test(`${kind}: the bundle exports the agreed shapes and its module set is the main module, the closure and the glue`, async () => {
    ensureGen();
    const b = await loadKindBundle(kind as "wr" | "cc");
    const scan = await loadScan();
    assert.match(b.mainModule, /\.js$/);
    assert.equal(b.compatibilityDate, "2026-10-01");
    for (const [k, v] of Object.entries(b.modules)) {
      assert.match(k, /\.js$/, `module name ${k} is not a .js name`);
      assert.equal(typeof v, "string", `module ${k} is not a plain string`);
    }
    for (const [k, v] of Object.entries(b.cores)) {
      assert.match(k, /\.wasm$/);
      assert.match(v, /^[A-Za-z0-9+/]+={0,2}$/, `core ${k} is not base64`);
    }
    const { files } = closure(scan, spec.entries);
    const want = new Set([
      b.mainModule,
      spec.glue,
      ...[...files.keys()].map((f) => f.replace(/\.ts$/, ".js")),
    ]);
    assert.deepEqual(new Set(Object.keys(b.modules)), want);
    // Every relative specifier resolves to a module or core, and none names a .ts file.
    const known = new Set([...Object.keys(b.modules), ...Object.keys(b.cores)]);
    const bad: string[] = [];
    for (const [name, text] of Object.entries(b.modules))
      for (const s of scan(text).specs) {
        if (!s.startsWith(".")) continue;
        if (s.endsWith(".ts")) bad.push(`${name} imports ${s}, a .ts name`);
        else if (!known.has(resolveIn(name, s))) bad.push(`${name} imports ${s}, no such key`);
      }
    assert.deepEqual(bad, []);
    // cloudflare:workers is the only bare specifier, only in the main module, which declares class Runner.
    const bare: string[] = [];
    for (const [name, text] of Object.entries(b.modules))
      for (const s of scan(text).specs)
        if (!s.startsWith(".")) bare.push(`${name === b.mainModule ? "main" : name}: ${s}`);
    assert.deepEqual(bare, ["main: cloudflare:workers"]);
    const main = scan(b.modules[b.mainModule] as string).code;
    assert.match(main, /\bclass\s+Runner\b/);
    assert.match(main, /\bextends\b/);
  });

  test(`${kind}: the cores are this kind's under gen/, base64 of the bytes its integrity map hashes, and the glue hashes to ${spec.glueField}`, async () => {
    ensureGen();
    const b = await loadKindBundle(kind as "wr" | "cc");
    const i = (await loadIntegrity()) as unknown as Record<string, unknown>;
    const map = i[spec.map] as Record<string, string> | undefined;
    assert.ok(map, `integrity.js has no ${spec.map}`);
    assert.deepEqual(
      Object.keys(b.cores).sort(),
      Object.keys(map)
        .map((k) => `gen/${k}`)
        .sort(),
    );
    for (const k of Object.keys(b.cores))
      assert.ok(
        spec.corePrefixes.some((p) => k.startsWith(p)),
        `${k} is not a ${kind} core`,
      );
    for (const [key, b64] of Object.entries(b.cores))
      assert.equal(
        sha256(Buffer.from(b64, "base64")),
        map[key.slice("gen/".length)],
        `core ${key} does not decode to the pinned bytes`,
      );
    assert.equal(sha256(b.modules[spec.glue] as string), i[spec.glueField]);
    assert.equal(
      b.modules[spec.glue],
      readFileSync(join(PKG, spec.glue), "utf8"),
      "the glue ships byte for byte",
    );
  });

  test(`${kind}: the shipped integrity module holds the map the child checks itself against`, async () => {
    ensureGen();
    const b = await loadKindBundle(kind as "wr" | "cc");
    const i = (await loadIntegrity()) as unknown as Record<string, unknown>;
    const text = b.modules["gen/integrity.js"];
    assert.equal(typeof text, "string");
    const shipped = (await import(
      `data:text/javascript;base64,${Buffer.from(text as string).toString("base64")}`
    )) as Record<string, unknown>;
    assert.deepEqual(shipped[spec.map], i[spec.map]);
  });

  test(`${kind}: each src module in the bundle is the stripped, specifier-rewritten text of its file`, async () => {
    ensureGen();
    const b = await loadKindBundle(kind as "wr" | "cc");
    const names = Object.keys(b.modules).filter((n) => n.startsWith("src/"));
    assert.ok(names.length >= 5, `only ${names.length} src modules in the bundle`);
    for (const name of names)
      assert.equal(
        b.modules[name],
        rewritten(join(PKG, name.replace(/\.js$/, ".ts"))),
        `${name} is not the stripped text of its source`,
      );
  });

  test(`${kind}: ${spec.digest} is the digest of the bundle over the pinned core hashes`, async () => {
    ensureGen();
    const b = await loadKindBundle(kind as "wr" | "cc");
    const i = (await loadIntegrity()) as unknown as Record<string, string | Record<string, string>>;
    assert.match(String(i[spec.digest]), /^[0-9a-f]{64}$/, spec.digest);
    const hashes = Object.fromEntries(
      Object.entries(b.cores).map(([k, v]) => [
        k,
        createHash("sha256").update(Buffer.from(v, "base64")).digest("hex"),
      ]),
    );
    assert.equal(await bundleDigest(b, hashes), i[spec.digest]);
  });
}

test("childBuild is the 16 hex characters over every present child digest, and each kind moves it", async () => {
  ensureGen();
  const i = await loadIntegrity();
  const d = i as unknown as {
    jsChild: string;
    wrChild?: string;
    ccChild?: string;
    childBuild: string;
  };
  assert.match(String(d.wrChild), /^[0-9a-f]{64}$/, "wrChild");
  assert.match(String(d.ccChild), /^[0-9a-f]{64}$/, "ccChild");
  assert.equal(new Set([d.jsChild, d.wrChild, d.ccChild]).size, 3, "two kinds share a digest");
  assert.match(d.childBuild, /^[0-9a-f]{16}$/);
  assert.equal(
    d.childBuild,
    await childBuildOf({ jsChild: d.jsChild, wrChild: d.wrChild, ccChild: d.ccChild }),
  );
  // The id's build part must change when any one child does, or a fixed wr or cc is never loaded over an old isolate.
  for (const drop of ["jsChild", "wrChild", "ccChild"] as const) {
    const without = {
      jsChild: d.jsChild,
      wrChild: d.wrChild,
      ccChild: d.ccChild,
      [drop]: undefined,
    };
    assert.notEqual(
      await childBuildOf(without),
      d.childBuild,
      `dropping ${drop} left childBuild unchanged`,
    );
  }
});

test("the js bundle still ships neither wasm kind's glue, cores or child", async () => {
  ensureGen();
  const b = await loadBundle();
  for (const name of [...Object.keys(b.modules), ...Object.keys(b.cores)])
    assert.doesNotMatch(name, /wasm_runner|wasm_compiler|wasm-child|compile-child/, name);
});

// The leaf move: the child closures must not reach wasm.ts (it imports both glues), so WASM_CODES, mapValidateTrap and the
// fuel reply mapping live in a leaf, and wasm.ts re-exports them with no behaviour change.
const LEAVES = ["src/wasmCodes.ts", "src/wasmFrame.ts"];
test("WASM_CODES and mapValidateTrap live in a leaf the children can ship, and wasm.ts re-exports the same values", async () => {
  ensureGen();
  const wasm = (await import("../src/wasm.ts")) as Record<string, unknown>;
  const found: string[] = [];
  for (const rel of LEAVES.filter((f) => existsSync(join(PKG, f)))) {
    const ns = (await import(fileUrl(PKG, rel))) as Record<string, unknown>;
    if (ns.WASM_CODES !== undefined && typeof ns.mapValidateTrap === "function") {
      found.push(rel);
      assert.equal(
        wasm.WASM_CODES,
        ns.WASM_CODES,
        `wasm.ts re-exports a different WASM_CODES than ${rel}`,
      );
      assert.equal(
        wasm.mapValidateTrap,
        ns.mapValidateTrap,
        `wasm.ts re-exports a different mapValidateTrap than ${rel}`,
      );
    }
  }
  assert.equal(
    found.length,
    1,
    `WASM_CODES and mapValidateTrap are not in exactly one of ${LEAVES.join(", ")}: ${found}`,
  );
  // No behaviour change: the four codes the runtime build mints, and H14's two texts.
  assert.deepEqual([...(wasm.WASM_CODES as Set<string>)].sort(), [
    "cpu-budget",
    "internal",
    "memory-limit",
    "trap",
  ]);
  const map = wasm.mapValidateTrap as (o: { capture: Uint8Array; recompile: boolean }) => {
    code: string;
    minted: boolean;
  };
  const cap = new TextEncoder().encode("out of memory");
  assert.equal(map({ capture: cap, recompile: false }).code, "invalid-component");
  assert.equal(map({ capture: cap, recompile: true }).code, "internal");
  assert.equal(typeof wasm.fuelImport, "function", "wasm.ts must still export fuelImport");
});

test("the leaf's own closure reaches no glue, no loader and no wasm.ts", async () => {
  ensureGen();
  const scan = await loadScan();
  const ns = await Promise.all(
    LEAVES.filter((f) => existsSync(join(PKG, f))).map(
      async (rel) => [rel, (await import(fileUrl(PKG, rel))) as Record<string, unknown>] as const,
    ),
  );
  const leaf = ns.find(([, m]) => m.WASM_CODES !== undefined)?.[0];
  assert.ok(leaf, "no leaf exports WASM_CODES");
  const { files } = closure(scan, [leaf]);
  for (const f of files.keys()) {
    assert.ok(!["src/wasm.ts", "src/load.ts", "src/runner.ts"].includes(f), `${leaf} reaches ${f}`);
    assert.ok(!f.startsWith("gen/wasm_") && !f.startsWith("gen/js_runner"), `${leaf} reaches ${f}`);
  }
});
