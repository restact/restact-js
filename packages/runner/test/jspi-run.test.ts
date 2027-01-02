// #314: the JSPI build runs a verb whose host imports are async. Node needs JSPI (WebAssembly.Suspending):
// Node 22 does not have it even behind --experimental-wasm-jspi, Node 24 does, so the cases skip on 22 with the reason.
// Every rest-act:plugin import and wasi:clocks/monotonic-clock#now are async in this build (ADR 0026 components).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { jspiCoreFile } from "../src/coreNames.ts";
import { encodeFrame, FRAME_RUN } from "../src/frame.ts";
import { compileModules, pluginFunctions } from "../src/load.ts";
import { createWasiStubs } from "../src/stubs.ts";
import { enc, ensureGen, fileUrl } from "./helpers.ts";

const hasJspi =
  typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === "function";
const skip = hasJspi
  ? false
  : `WebAssembly.Suspending is absent on Node ${process.version}; JSPI needs Node 24 or newer`;

type Imports = Record<string, Record<string, (...a: never[]) => unknown>>;
type Root = { invoke(frame: Uint8Array): Promise<Uint8Array> };

async function instantiateJspi(plugin: Imports, clock: () => unknown) {
  const gen = ensureGen();
  const mod = (await import(fileUrl(gen, "integrity.js"))) as Record<
    string,
    Record<string, string>
  >;
  const map = mod.jspiRunner;
  assert.ok(map, "gen/integrity.js exports no jspiRunner map");
  const compiled = await compileModules(
    { bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))) },
    map,
  );
  const glue = (await import(fileUrl(gen, "js_runner_jspi", "js_runner_jspi.js"))) as {
    instantiate(get: (n: string) => WebAssembly.Module, imports: object): Promise<Root>;
  };
  const stubs = createWasiStubs();
  const clocks = stubs["wasi:clocks/monotonic-clock"] as { now: () => unknown };
  clocks.now = clock;
  return glue.instantiate(
    (name) => {
      const m = compiled[jspiCoreFile("js_runner_jspi", name)];
      if (!m) throw new Error(`missing core module ${name}`);
      return m;
    },
    {
      ...stubs,
      ...plugin,
      "rest-act:plugin/host": {
        ...plugin["rest-act:plugin/host"],
        ...(stubs["rest-act:plugin/host"] as object),
      },
    },
  );
}

// The same verb for the async and the sync control: compose, identity and object each cross a host import.
const VERB = `function invoke(input) {
  var out = compose('child', 'in');
  return [out, caller.subject(), obj.get('k')].join('|');
}`;
const run = async (root: Root) =>
  new TextDecoder().decode(await root.invoke(encodeFrame(FRAME_RUN, enc(VERB), enc(""))));

function plugin(wrap: <T>(v: T) => T | Promise<T>, seen: string[]): Imports {
  const refuse = (fn: string) => () => {
    throw { code: "unsupported-feature", message: `${fn} is not supplied` };
  };
  const all = Object.fromEntries(
    Object.entries(pluginFunctions).map(([i, fns]) => [
      `rest-act:plugin/${i}`,
      Object.fromEntries(fns.map((f) => [f, refuse(f)])),
    ]),
  ) as Imports;
  all["rest-act:plugin/compose"] = {
    ...all["rest-act:plugin/compose"],
    invoke: (async (v: string) => {
      seen.push(`compose:${v}`);
      return wrap(enc("OUT"));
    }) as never,
  };
  all["rest-act:plugin/identity"] = {
    ...all["rest-act:plugin/identity"],
    subject: (async () => {
      seen.push("subject");
      return wrap("alice");
    }) as never,
  };
  all["rest-act:plugin/object"] = {
    ...all["rest-act:plugin/object"],
    get: (async () => {
      seen.push("get");
      return wrap({ tag: "text", val: "v-k" });
    }) as never,
  };
  return all;
}

test("a verb runs on Node with JSPI, its compose, identity and object imports and the clock all async", {
  skip,
}, async () => {
  const seen: string[] = [];
  let clockReads = 0;
  const root = await instantiateJspi(
    plugin((v) => v, seen),
    () => {
      clockReads++;
      return Promise.resolve(BigInt(Math.round(performance.now() * 1e6)));
    },
  );
  assert.equal(await run(root), "OUT|alice|v-k");
  // The intercepts fired: an async import that was never reached would make the output above meaningless.
  assert.deepEqual(seen, ["compose:child", "subject", "get"]);
  assert.ok(clockReads > 0, "the async monotonic-clock import was never called");
});

test("control: the same verb on the JSPI build with synchronous imports gives the same output", {
  skip,
}, async () => {
  const sync = (v: unknown) => v;
  const seen: string[] = [];
  const all = plugin((v) => v, seen);
  all["rest-act:plugin/compose"] = {
    ...all["rest-act:plugin/compose"],
    invoke: (() => enc("OUT")) as never,
  };
  all["rest-act:plugin/identity"] = {
    ...all["rest-act:plugin/identity"],
    subject: (() => sync("alice")) as never,
  };
  all["rest-act:plugin/object"] = {
    ...all["rest-act:plugin/object"],
    get: (() => ({ tag: "text", val: "v-k" })) as never,
  };
  const root = await instantiateJspi(all, () => BigInt(Math.round(performance.now() * 1e6)));
  assert.equal(await run(root), "OUT|alice|v-k");
});

// Same lowering as the sync build (test/imports.test.ts): a thrown {code, message} becomes the catchable err arm.
test("an async import that rejects with a plain {code, message} reaches the guest as a catchable error", {
  skip,
}, async () => {
  const all = plugin((v) => v, []);
  all["rest-act:plugin/compose"] = {
    ...all["rest-act:plugin/compose"],
    invoke: (async () => {
      throw { code: "unsupported-feature", message: "no such verb" };
    }) as never,
  };
  const root = await instantiateJspi(all, () => BigInt(Math.round(performance.now() * 1e6)));
  const src =
    "function invoke(i){ try { compose('x', ''); return 'ran' } catch (e) { return 'caught:' + e.message } }";
  const out = new TextDecoder().decode(
    await root.invoke(encodeFrame(FRAME_RUN, enc(src), enc(""))),
  );
  assert.match(out, /^caught:.*unsupported-feature/);
});
