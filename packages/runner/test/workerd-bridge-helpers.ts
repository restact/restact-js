// Helpers for the FrameBridge tests (W5 decisions section 2, ADR 0026 sections 2 and 5).
//
// ASSUMED SEAM, a one-place edit here if the module is shaped differently. src/workerd/bridge.ts exports
//   createFrameBridge(o) -> { target, outcome, markSent(), expire(), finish(result) }
//     o.RpcTarget       the base class the front injects; target is a private subclass instance of it
//     o.kind            "js" | "wr" | "cc"; o.validate true marks a js VALIDATE frame
//     o.imports         the call's imports, as the scheduler's job.imports; o.onLog the call's sink
//     o.deadlineAt, o.now   the front's clock; o.emit(pendingEvent) receives operator events
//     o.correlationId   goes on events; o.onSettle() runs once, when the frame settles by any route
//   target            reached by RPC: call(iface, fn, args), log(line), poll(seq) on the prototype, nothing else
//   outcome           a Promise of the frame's Outcome, resolved once, never rejected
//   markSent()        the front sent session.run now (the poll rule's sentAt)
//   expire()          the front's timer or the call's signal fired: settles timeout
//   finish(result)    the executor's RunResult arrived (section 5)
// A breach emits one { kind: "protocol-breach", security: true, classification: <dispatch's Breach> } event.
import assert from "node:assert/strict";
import type { Outcome } from "./contract.ts";

export class FakeRpcTarget {}

export type Ev = {
  kind: string;
  slot: number | null;
  correlationId: string | null;
  classification: string;
  security: boolean;
};
export type RunResult =
  | { kind: "result"; value: unknown }
  | { kind: "error"; code: string; message: string; [k: string]: unknown };
export type Bridge = {
  target: {
    call(iface: string, fn: string, args: unknown): Promise<unknown> | unknown;
    log(line: unknown): unknown;
    poll(seq: unknown): Promise<unknown> | unknown;
  };
  outcome: Promise<Outcome<unknown>>;
  markSent(): void;
  expire(): void;
  finish(r: unknown): unknown;
};
export type BridgeOpts = {
  RpcTarget: unknown;
  kind: "js" | "wr" | "cc";
  validate?: boolean;
  imports?: unknown;
  onLog?: (e: unknown) => unknown;
  deadlineAt: number;
  now: () => number;
  emit: (e: Ev) => void;
  correlationId?: string;
  onSettle?: () => void;
};

export async function loadBridge(): Promise<(o: BridgeOpts) => Bridge> {
  let ns: Record<string, unknown>;
  try {
    // A variable specifier: the module does not exist yet, and a literal path would fail typecheck, not the test.
    const path = "../src/workerd/bridge.ts";
    ns = (await import(path)) as Record<string, unknown>;
  } catch (e) {
    assert.fail(`src/workerd/bridge.ts must exist and load: ${(e as Error).message}`);
  }
  assert.equal(
    typeof ns.createFrameBridge,
    "function",
    "src/workerd/bridge.ts must export createFrameBridge",
  );
  return ns.createFrameBridge as never;
}

export const LIMIT = 60_000;

export async function mk(o: Partial<BridgeOpts> = {}) {
  const make = await loadBridge();
  const clock = { t: 0 };
  const events: Ev[] = [];
  let settles = 0;
  const b = make({
    RpcTarget: FakeRpcTarget,
    kind: "js",
    deadlineAt: LIMIT,
    now: () => clock.t,
    emit: (e) => events.push(e),
    correlationId: "corr-1",
    onSettle: () => settles++,
    ...o,
  });
  // RPC crosses every argument and every answer through structured clone.
  const rpc = {
    call: async (iface: unknown, fn: unknown, args: unknown) =>
      structuredClone(
        await b.target.call(...(structuredClone([iface, fn, args]) as [string, string, unknown])),
      ),
    log: async (line: unknown) => structuredClone(await b.target.log(structuredClone(line))),
    poll: async (seq: unknown) => structuredClone(await b.target.poll(structuredClone(seq))),
  };
  return { b, clock, events, rpc, settles: () => settles };
}
export type Rig = Awaited<ReturnType<typeof mk>>;

export const flush = async () => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};
// Whether a promise has settled, without waiting for one that will not.
export async function isSettled(p: Promise<unknown>): Promise<boolean> {
  const none = Symbol("pending");
  const r = await Promise.race([p, new Promise((res) => setImmediate(() => res(none)))]);
  return r !== none;
}
// An import that has not answered until release().
export function held(value: unknown = { tag: "text", val: "v" }) {
  let release!: () => void;
  const gate = new Promise<unknown>((r) => {
    release = () => r(value);
  });
  const calls: unknown[][] = [];
  const imports = {
    object: {
      get: (...a: unknown[]) => {
        calls.push(a);
        return gate;
      },
    },
  };
  return { release, imports, calls };
}
export const okBytes = (s = "ok") => ({
  kind: "result",
  value: { ok: true, value: new TextEncoder().encode(s) },
});
export const errResult = (code: string, message: string, minted = true) => ({
  kind: "result",
  value: { ok: false, error: { code, message, minted } },
});

// Exactly one security event of this kind, and none other.
export function assertBreach(events: Ev[], classification?: string) {
  assert.equal(events.length, 1, `expected exactly one event, got ${JSON.stringify(events)}`);
  const e = events[0] as Ev;
  assert.equal(e.kind, "protocol-breach");
  assert.equal(e.security, true);
  assert.equal(e.correlationId, "corr-1");
  if (classification !== undefined) assert.equal(e.classification, classification);
}
