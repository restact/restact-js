// CONTRACT: `src/load.ts` exports
//   class RunnerIntegrityError extends Error   (message names the offending module)
//   loadRunner(source?: { bytes(name: string): Promise<Uint8Array> } | { modules: Record<string, WebAssembly.Module> })
//     : Promise<RunnerComponent>
//   RunnerComponent.instantiate(opts?: { onLog?: (e: LogEntry) => void }): Promise<{ invoke(payload: Uint8Array): Uint8Array }>
// loadRunner hashes every core module it fetches via `bytes(name)` with crypto.subtle and compares to
// gen/integrity.json; a mismatch rejects with RunnerIntegrityError before anything is compiled.
// `invoke` is jco's export: it throws a ComponentError carrying `.payload = {code, message}` on `err`.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadRunner, RunnerIntegrityError } from "../src/load.ts";
import { ensureGen } from "./helpers.ts";

test("a core module whose bytes miss gen/integrity.json is refused with RunnerIntegrityError", async () => {
  const gen = ensureGen();
  const cores = readdirSync(gen).filter((f) => f.endsWith(".wasm"));
  const victim = cores[0];
  assert.ok(victim, "gen has no core modules");
  const requested: string[] = [];
  const bytes = async (name: string) => {
    requested.push(name);
    const b = new Uint8Array(readFileSync(join(gen, name)));
    if (name === victim) b[b.length - 1] = (b[b.length - 1] ?? 0) ^ 0xff;
    return b;
  };
  await assert.rejects(loadRunner({ bytes }), (e) => {
    assert.ok(e instanceof RunnerIntegrityError);
    assert.match((e as Error).message, new RegExp(victim.replace(/\./g, "\\.")));
    return true;
  });
  assert.ok(requested.includes(victim), "the tampered fetch must have been exercised");
});

test("untampered bytes load (control: the refusal above is the integrity check, not a broken loader)", async () => {
  const gen = ensureGen();
  const bytes = async (name: string) => new Uint8Array(readFileSync(join(gen, name)));
  await loadRunner({ bytes });
});
