// #314: the JSPI build runs a non-looping verb on the pinned local workerd (1.20261029.1), with async
// compose and clock imports. Uses the repo's bare-workerd harness (test/smoke/workerd-serve.ts, port 0, killed by
// its own child handle). No looping verb here: local workerd does not stop a native loop (ADR 0026, spike M13).
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ensureGen, fileUrl, PKG } from "./helpers.ts";
import { withWorkerd } from "./smoke/workerd-serve.ts";

const DIR = "js_runner_jspi";

test("the JSPI build runs a verb on workerd 1.20261029.1 with async compose and clock imports", {
  timeout: 150_000,
}, async (t) => {
  const gen = ensureGen();
  const { jspiRunner } = (await import(fileUrl(gen, "integrity.js"))) as {
    jspiRunner: Record<string, string>;
  };
  // Paths under gen/: the shared core modules at its root and the build's own in js_runner_jspi/.
  const cores = Object.keys(jspiRunner).sort();
  assert.ok(cores.length > 0, "gen/integrity.js lists no module for the JSPI build");

  // A temp root, so the generated worker never lands in the repo. workerd takes wasm only as modules in its config.
  const root = mkdtempSync(join(tmpdir(), "jspi-worker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const copy = (rel: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(PKG, rel), join(root, rel));
  };
  const srcFiles = readdirSync(join(PKG, "src"))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => `src/${f}`);
  for (const f of srcFiles) copy(f);
  copy("gen/integrity.js");
  copy(`gen/${DIR}/js_runner_jspi.js`);
  for (const c of cores) copy(`gen/${c}`);

  const imports = cores.map((c, i) => `import m${i} from "./gen/${c}";`).join("\n");
  const table = cores.map((c, i) => `  "${c}": m${i},`).join("\n");
  writeFileSync(
    join(root, "worker.js"),
    `import { instantiate } from "./gen/${DIR}/js_runner_jspi.js";
import { jspiRunner } from "./gen/integrity.js";
import { jspiCoreFile } from "./src/coreNames.ts";
import { createWasiStubs } from "./src/stubs.ts";
import { encodeFrame, FRAME_RUN } from "./src/frame.ts";
${imports}
const mods = {
${table}
};
const enc = (s) => new TextEncoder().encode(s);
export default {
  async fetch() {
    const lines = [];
    const check = (name, pass, detail) => lines.push((pass ? "ok " : "FAIL ") + name + (pass ? "" : " " + JSON.stringify(detail)));
    try {
      check("workerd has JSPI", typeof WebAssembly.Suspending === "function", typeof WebAssembly.Suspending);
      const want = Object.keys(jspiRunner).sort();
      check("the module set matches gen/integrity.js", JSON.stringify(Object.keys(mods).sort()) === JSON.stringify(want), want);
      const seen = [];
      let clockReads = 0;
      const stubs = createWasiStubs();
      stubs["wasi:clocks/monotonic-clock"].now = async () => { clockReads++; return BigInt(Math.round(performance.now() * 1e6)); };
      const refuse = () => { throw { code: "unsupported-feature", message: "not supplied" }; };
      const plugin = {};
      for (const i of ["compose", "event", "identity", "llm", "object", "request", "response"]) plugin["rest-act:plugin/" + i] = new Proxy({}, { get: () => refuse });
      plugin["rest-act:plugin/compose"] = { invoke: async (v) => { seen.push("compose:" + v); return enc("OUT"); }, invokeLimited: refuse };
      plugin["rest-act:plugin/host"] = { ...stubs["rest-act:plugin/host"], apiRoot: refuse };
      const root = await instantiate((n) => mods[jspiCoreFile("${DIR}", n)], { ...stubs, ...plugin });
      const src = "function invoke(i) { return compose('child', 'in') + '|' + i }";
      const out = new TextDecoder().decode(await root.invoke(encodeFrame(FRAME_RUN, enc(src), enc("x"))));
      check("the verb output", out === "OUT|x", out);
      check("the async compose import was called", seen.length === 1 && seen[0] === "compose:child", seen);
      check("the async clock import was called", clockReads > 0, clockReads);
    } catch (e) {
      lines.push("FAIL threw " + (e && e.stack || e));
    }
    return new Response(lines.join("\\n"));
  },
};
`,
  );

  const modules: [string, "esModule" | "wasm" | "data" | "json"][] = [["worker.js", "esModule"]];
  for (const f of srcFiles) modules.push([f, "esModule"]);
  modules.push(["gen/integrity.js", "esModule"], [`gen/${DIR}/js_runner_jspi.js`, "esModule"]);
  for (const c of cores) modules.push([`gen/${c}`, "wasm"]);
  let body = "";
  const code = await withWorkerd(root, modules, async (port, signal) => {
    body = await (await fetch(`http://127.0.0.1:${port}/`, { signal })).text();
    return !body.includes("FAIL") && body.includes("ok the verb output");
  });
  assert.equal(code, 0, body);
  for (const want of [
    "ok workerd has JSPI",
    "ok the async compose import was called",
    "ok the async clock import was called",
  ]) {
    assert.ok(body.includes(want), `missing "${want}" in:\n${body}`);
  }
});
