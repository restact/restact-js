// Shared by the workerd child tests (#314 W3, ADR 0026 sections 2, 5 and 7). Not a test file: the test glob is *.test.ts.
//
// The child entry under test is packages/runner/src/workerd/child.ts. It is loaded by a variable specifier so that the
// type check does not depend on a file that W3's implementation adds, and so each test fails on its own assertion.
//
// Contract the tests pin (the implementer may name internals freely, but not this):
//   createChild({ instantiate, modules }) -> { run(frame, fwd, opts) }
//     instantiate  the JSPI glue's instantiate(getCoreModule, imports) -> Promise<{ invoke(frame) }>
//     modules      compiled core modules keyed by the bare name the glue asks for (for example
//                  "js_runner_jspi.core.wasm"), not by the gen-relative "js_runner_jspi/..." key
//     run          resolves to the runner's Outcome<Uint8Array> and does not reject for a verb's outcome
//     frame        a complete runner frame as encodeFrame builds it, without a heap cap
//     fwd          { call(iface, fn, args) -> Promise, log(line), poll(seq) -> Promise }; iface is the plain interface
//                  name the runner's Imports use ("compose", "identity", ...), seq counts polls from 1
//     opts         { kind: "js", maxTicks?, heapBytes? }
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compileModules } from "../src/load.ts";
import { enc, ensureGen } from "./helpers.ts";

export type Outcome =
  | { ok: true; value: Uint8Array }
  | { ok: false; error: { code: string; message: string; minted: boolean } };
export type Root = { invoke(frame: Uint8Array): Promise<Uint8Array> };
export type Instantiate = (
  get: (name: string) => WebAssembly.Module,
  imports: Record<string, Record<string, unknown>>,
) => Promise<Root>;
export type Fwd = {
  call(iface: string, fn: string, args: unknown): Promise<unknown>;
  log(line: unknown): void;
  poll(seq: number): Promise<unknown>;
};
export type Child = { run(frame: Uint8Array, fwd: Fwd, opts: unknown): Promise<Outcome> };
export type ChildDeps = { instantiate: Instantiate; modules: Record<string, WebAssembly.Module> };

const CHILD = "../src/workerd/child.ts";
export async function createChild(deps: ChildDeps): Promise<Child> {
  const ns = (await import(CHILD)) as unknown as { createChild?: (d: ChildDeps) => Child };
  assert.equal(typeof ns.createChild, "function", "src/workerd/child.ts must export createChild");
  return (ns.createChild as (d: ChildDeps) => Child)(deps);
}

// Node 22 has no WebAssembly.Suspending even behind a flag, so the real-runner cases skip there with the reason.
export const hasJspi =
  typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === "function";
export const skipNoJspi = hasJspi
  ? false
  : `WebAssembly.Suspending is absent on Node ${process.version}; JSPI needs Node 24 or newer`;

const bare = (key: string) => key.slice(key.lastIndexOf("/") + 1);

// The names the glue may ask for, from the integrity map the child must hold itself to.
export async function jspiNames(): Promise<string[]> {
  const mod = (await import(join(ensureGen(), "integrity.js"))) as {
    jspiRunner: Record<string, string>;
  };
  return Object.keys(mod.jspiRunner).map(bare);
}

let loaded:
  | Promise<{ instantiate: Instantiate; modules: Record<string, WebAssembly.Module> }>
  | undefined;
// The real glue and the integrity-checked, compiled core modules; built once per test file.
export function loadJspi() {
  loaded ??= (async () => {
    const gen = ensureGen();
    const mod = (await import(join(gen, "integrity.js"))) as { jspiRunner: Record<string, string> };
    const compiled = await compileModules(
      { bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))) },
      mod.jspiRunner,
    );
    const glue = (await import(join(gen, "js_runner_jspi", "js_runner_jspi.js"))) as {
      instantiate: Instantiate;
    };
    return {
      instantiate: glue.instantiate,
      modules: Object.fromEntries(Object.entries(compiled).map(([k, m]) => [bare(k), m])),
    };
  })();
  return loaded;
}

// An empty but valid wasm module, for the cases that never run it.
export const emptyModule = () =>
  new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));

export type Seen = {
  instances: number;
  clockReads: number;
  frames: Uint8Array[];
  // The clock reads made when each poll was asked: the observable form of "every K ticks".
  pollReads: number[];
};

// Wraps an instantiate so the test can count what the child did with it: instances made, clock reads by the guest,
// and the frame the runner was handed. It builds a new imports object, so a frozen one from the child still works.
export function observe(base: Instantiate, seen: Seen): Instantiate {
  return async (get, imports) => {
    seen.instances++;
    const key = Object.keys(imports).find((k) => k.startsWith("wasi:clocks/monotonic-clock"));
    assert.ok(key, "the child's imports hold no wasi:clocks/monotonic-clock");
    const clock = imports[key] as { now: (...a: unknown[]) => unknown };
    const wrapped = {
      ...imports,
      [key]: {
        ...clock,
        now: (...a: unknown[]) => {
          seen.clockReads++;
          return clock.now(...a);
        },
      },
    };
    const root = await base(get, wrapped);
    return {
      invoke: (frame: Uint8Array) => {
        seen.frames.push(new Uint8Array(frame));
        return root.invoke(frame);
      },
    };
  };
}
export const newSeen = (): Seen => ({ instances: 0, clockReads: 0, frames: [], pollReads: [] });

// A recording stand-in for the executor's forwarder. `events` is one ordered timeline of everything the child sent, so
// a test can say what came before or after a poll's answer.
export function fakeFwd(
  seen: Seen,
  handlers: {
    poll?: (seq: number) => unknown;
    call?: (iface: string, fn: string, args: unknown) => unknown;
  } = {},
) {
  const events: string[] = [];
  const polls: number[] = [];
  const calls: { iface: string; fn: string; args: unknown }[] = [];
  const logs: unknown[] = [];
  const fwd: Fwd = {
    async call(iface, fn, args) {
      events.push(`call:${iface}.${fn}`);
      calls.push({ iface, fn, args });
      return handlers.call ? handlers.call(iface, fn, args) : enc("x");
    },
    log(line) {
      events.push("log");
      logs.push(line);
    },
    async poll(seq) {
      events.push(`poll:${seq}`);
      polls.push(seq);
      seen.pollReads.push(seen.clockReads);
      const answer = handlers.poll ? await handlers.poll(seq) : { stop: false, k: 256 };
      const a = answer as { stop?: unknown } | undefined;
      events.push(a?.stop === true ? "answered-stop" : "answered-go");
      return answer;
    },
  };
  return { fwd, events, polls, calls, logs };
}
