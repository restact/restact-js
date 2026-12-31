// Adapter for the dispatch tests (ADR 0023 section 3): a scheduler on the fake executor from scheduler-helpers.ts, with
// raw message builders and the WIT signatures read from jco's typings. The dispatch module is exercised through the
// scheduler's seam, so a rename of src/dispatch.ts's internals is a one-place edit here.
//
// ASSUMED SURFACE
//   src/dispatch.ts exports WIT_ARG_TYPES: { [iface]: { [fn]: readonly string[] } }, the type text of each argument
//   exactly as jco's .d.ts prints it ("string", "number", "boolean", "PropertyValue | undefined", ...), with
//   "Uint8Array" for the WIT payload, and compose.invoke listing its two guest arguments (remainingMs is the host's).
//   Raw messages an executor posts to the scheduler's onMessage:
//     { t: "bridge", id, iface, fn, args }            an import request
//     { t: "log", e: { stream, level?, line } }       line is RAW text, cut just past 4 KiB by the executor
//     { t: "done", outcome, stray }                   the one outcome; stray is true when a reply was left unread
//   A breach is a protocol-breach event, the executor's end() and, for a call in progress, a host-error outcome.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Outcome } from "./contract.ts";
import { plainExports } from "./helpers.ts";
import { bytes } from "./invoke-helpers.ts";
import {
  type Ev,
  FakeClock,
  type FakeExec,
  fakeFactory,
  flush,
  loadScheduler,
  type Sched,
  watch,
} from "./scheduler-helpers.ts";

export type Entry = { stream: string; level?: string; line: string; truncated: boolean };
export type Imp = Record<string, Record<string, unknown>>;
export type Spec = {
  deadlineMs?: number;
  correlationId?: string;
  imports?: Imp;
  onLog?: (e: Entry) => void; // this call's own sink, in place of the rig's
};

export async function loadDispatch(): Promise<{
  WIT_ARG_TYPES: Record<string, Record<string, readonly string[]>>;
}> {
  let ns: Record<string, unknown>;
  try {
    // A variable specifier: the module does not exist yet, and a literal path would fail typecheck, not the test.
    const path = "../src/dispatch.ts";
    ns = (await import(path)) as Record<string, unknown>;
  } catch (e) {
    assert.fail("src/dispatch.ts must exist and load: " + (e as Error).message);
  }
  assert.equal(typeof ns.WIT_ARG_TYPES, "object", "src/dispatch.ts must export WIT_ARG_TYPES");
  return ns as never;
}

export type RigOpts = {
  size?: number;
  maxWorkers?: number;
  sink?: ((e: Entry) => void) | null; // the pool-level onLog; null leaves it out
  onEvent?: ((e: Ev) => void) | null; // null leaves it out, so the default sink runs
  endMode?: "auto" | "manual";
};

export async function makeRig(o: RigOpts = {}) {
  const { createScheduler } = await loadScheduler();
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: o.endMode });
  const events: Ev[] = [];
  const logs: Entry[] = [];
  const opts: Record<string, unknown> = {
    factory: f,
    size: o.size ?? 1,
    maxWorkers: o.maxWorkers ?? o.size ?? 1,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  };
  if (o.onEvent !== null) {
    opts.onEvent = (e: Ev) => {
      events.push(e);
      o.onEvent?.(e);
    };
  }
  if (o.sink !== null) {
    opts.onLog = (e: Entry) => {
      logs.push(e);
      o.sink?.(e);
    };
  }
  const s = createScheduler(opts) as Sched;
  // The executor that serves the call: the newest one, since size is small in every test.
  const call = async (j: Spec = {}) => {
    const w = watch(
      s.submit({
        kind: "run",
        source: "function invoke() {}",
        input: bytes(""),
        imports: j.imports,
        correlationId: j.correlationId,
        deadlineMs: j.deadlineMs ?? 60_000,
        onLog: j.onLog,
      } as never),
    );
    await flush();
    const exec = f.execs[f.execs.length - 1] as FakeExec;
    assert.ok(exec, "the fake factory was never asked to start: the test proved nothing");
    return { w, exec };
  };
  // A call that may never reach an executor (a refused one): no executor is awaited.
  const raw = (j: Spec = {}) => {
    const w = watch(
      s.submit({
        kind: "run",
        source: "function invoke() {}",
        input: bytes(""),
        imports: j.imports,
        correlationId: j.correlationId,
        deadlineMs: j.deadlineMs ?? 60_000,
      } as never),
    );
    return w;
  };
  const finish = async () => {
    const closing = s.close();
    await clock.advance(120_000);
    await closing;
  };
  const breaches = () => events.filter((e) => e.kind === "protocol-breach");
  return { s, f, clock, events, logs, call, raw, finish, breaches };
}
export type Rig = Awaited<ReturnType<typeof makeRig>>;

// Raw messages.
export const bridgeMsg = (id: unknown, iface: unknown, fn: unknown, args: unknown) => ({
  t: "bridge",
  id,
  iface,
  fn,
  args,
});
export const logMsg = (stream: unknown, level: unknown, line: unknown) => ({
  t: "log",
  e: level === undefined ? { stream, line } : { stream, level, line },
});
export const doneMsg = (outcome: unknown, stray = false) => ({ t: "done", outcome, stray });
export const okOut = (s = "ok") => ({ ok: true, value: bytes(s) });
export const errOut = (code: string, message: string, minted = true) => ({
  ok: false,
  error: { code, message, minted },
});
export const pv = (val = "v") => ({ tag: "text", val });

// An import that has not answered yet: the executor is blocked in the bridge until release().
export function hold(value: unknown = pv()) {
  let release!: () => void;
  const gate = new Promise<unknown>((r) => {
    release = () => r(value);
  });
  return { release, imports: { object: { get: () => gate } } as Imp };
}
// An import that records its calls.
export function spy(result: unknown = pv()) {
  const calls: unknown[][] = [];
  return {
    calls,
    fn: function (this: unknown, ...a: unknown[]) {
      calls.push(a);
      return result;
    },
  };
}

export const code = (o: Outcome<unknown> | undefined) =>
  o === undefined ? "pending" : o.ok ? "ok" : o.error.code;

// One protocol-breach, with the executor destroyed and the call's id on the event.
export function assertBreach(
  r: Rig,
  classification: string,
  exec: FakeExec,
  correlationId?: string | null,
) {
  const b = r.breaches();
  assert.equal(
    b.length,
    1,
    "expected exactly one protocol-breach event, got " + JSON.stringify(r.events),
  );
  assert.equal(b[0]?.classification, classification);
  assert.equal(b[0]?.security, true);
  if (correlationId !== undefined) assert.equal(b[0]?.correlationId, correlationId);
  assert.equal(exec.endCalls, 1, "the executor was not destroyed");
}

// WIT signatures, read from jco's typings so the tests do not share the table's own mistakes.
export type Sig = { iface: string; fn: string; params: string[] };
const norm = (t: string) =>
  t
    .replace(/\s+/g, " ")
    .replace(/\bPayload\b/g, "Uint8Array")
    .trim();
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if ("<[({".includes(ch)) depth++;
    if (">])}".includes(ch)) depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
export function witSignatures(): Sig[] {
  const dirs = ["../gen/interfaces/", "../gen/wasm_runner/interfaces/"].map((d) =>
    fileURLToPath(new URL(d, import.meta.url)),
  );
  const seen = new Map<string, Sig>();
  for (const dir of dirs) {
    for (const file of readdirSync(dir)) {
      const m = /^rest-act-plugin-(\w+)\.d\.ts$/.exec(file);
      if (!m || m[1] === "types") continue;
      const iface = m[1] as string;
      for (const line of plainExports(readFileSync(dir + file, "utf8")).split("\n")) {
        const f = /^export function (\w+)\((.*)\): .+;$/.exec(line);
        // host.log is the runner's own stub, never dispatched.
        if (!f || (iface === "host" && f[1] === "log")) continue;
        const params = splitTop(f[2] as string).map((p) => norm(p.slice(p.indexOf(":") + 1)));
        seen.set(iface + "." + f[1], { iface, fn: f[1] as string, params });
      }
    }
  }
  assert.ok(seen.size > 30, "jco's typings were not found in gen/: the table was not checked");
  return [...seen.values()];
}
