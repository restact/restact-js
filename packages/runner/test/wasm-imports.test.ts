// The runtime build's declared imports (gen/ is the jco output of the vendored pair, built by ensure-gen) are all
// bound by the runner: an unbound one fails at instantiate, not at the first call.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pluginFunctions } from "../src/load.ts";
import { PKG } from "./helpers.ts";

const gen = (...p: string[]) => readFileSync(join(PKG, "gen", "wasm_runner", ...p), "utf8");
const exported = (src: string) => [...src.matchAll(/export function (\w+)/g)].map((m) => m[1]);

test("every plugin function the runtime build imports is wired", () => {
  for (const iface of ["object", "request", "response", "event", "identity", "llm"] as const) {
    const fns = exported(gen("interfaces", `rest-act-plugin-${iface}.d.ts`));
    assert.ok(fns.length > 0, `${iface} typings declare no functions`);
    const wired: readonly string[] = pluginFunctions[iface];
    const missing = fns.filter((f) => !wired.includes(f as string));
    assert.deepEqual(missing, [], `${iface} functions not in pluginFunctions`);
  }
});

test("the runtime build imports fuel and not compose", () => {
  const d = gen("wasm_runner.d.ts");
  assert.match(d, /"restactd:wasm-runner\/fuel@0\.1\.0":/);
  assert.doesNotMatch(d, /"rest-act:plugin\/compose@0\.1\.0":/);
  assert.deepEqual(exported(gen("interfaces", "restactd-wasm-runner-fuel.d.ts")).sort(), [
    "compose",
    "settle",
  ]);
});
