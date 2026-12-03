// Helpers for the FrameBridge tests (ADR 0026 sections 2 and 5, W5 decisions section 2). Every value crosses
// structuredClone in `rpc`, as an RPC does; `b.target` is the raw object for tests that need the unwrapped reply.
import assert from "node:assert/strict";
import { type BridgeEvent, createFrameBridge, type FrameBridge } from "../src/workerd/bridge.ts";

export class FakeRpcTarget {}

export type Ev = BridgeEvent;
export type RunResult =
  | { kind: "result"; value: unknown }
  | { kind: "error"; code: string; message: string; [k: string]: unknown };
// The target is typed to its three RPC methods; the options stay as the module declares them.
export type Bridge = Omit<FrameBridge, "target"> & {
  target: {
    call(iface: string, fn: string, args: unknown): Promise<unknown> | unknown;
    log(line: unknown): unknown;
    poll(seq: unknown): Promise<unknown> | unknown;
  };
};
export type BridgeOpts = Parameters<typeof createFrameBridge>[0];

export const LIMIT = 60_000;

export async function mk(o: Partial<BridgeOpts> = {}) {
  const clock = { t: 0 };
  const events: Ev[] = [];
  let settles = 0;
  const b = createFrameBridge({
    RpcTarget: FakeRpcTarget,
    kind: "js",
    deadlineAt: LIMIT,
    now: () => clock.t,
    emit: (e) => events.push(e),
    correlationId: "corr-1",
    onSettle: () => settles++,
    ...o,
  }) as Bridge;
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
