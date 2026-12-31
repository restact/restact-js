// Shared by the W5c front tests (ADR 0026 sections 2, 4, 6 and 7; W5 decisions sections 1, 4, 6 and 7). Not a test file:
// the test glob is *.test.ts.
//
// The front under test is packages/runner/src/workerd/index.ts. It is loaded by a variable specifier so that a missing
// module fails each test on its own assertion and `pnpm typecheck` does not depend on a file the implementation adds.
//
// The fake namespace stands in for the executor binding. It crosses every value through structuredClone, as RPC does,
// except the two things RPC passes by reference: the bridge handed to session.run, and the session handed back by an
// admit. What a call records is a clone of what the front sent, so a function or a getter the front tried to send fails
// the call the way the platform would.
//
// Assumed shape of the namespace calls (the decisions fix the names, W5d fixes the executor's side):
//   namespace.idFromName(name) -> id          namespace.get(id) -> stub
//   stub.tryAdmit(arg) / stub.admit(arg) -> { status: "admitted", session } | { status: "busy" } | { status: "unavailable", message }
//   stub.cancelAdmit(ticket)
//   session.run(frame, bridge, cpuMs, kind, opts) -> RunResult   session.cancel(token)   session.release()   session[Symbol.dispose]()
//   arg is { slot, level, wire, kind } for tryAdmit and { ticket, slot, level, wire, kind } for admit.
import assert from "node:assert/strict";

export class FakeRpcTarget {}

export type Err = { code: string; message: string; minted: boolean };
export type Outcome<T = Uint8Array> = { ok: true; value: T } | { ok: false; error: Err };
export type Ev = {
  kind: string;
  slot: number | null;
  correlationId: string | null;
  classification: string;
  security: boolean;
  dropped: number;
  fix?: string;
  untrustedHead?: string;
};
export type CallOpts = {
  deadlineMs: number;
  signal?: AbortSignal;
  imports?: unknown;
  onLog?: (e: unknown) => unknown;
  heapBytes?: number;
  correlationId?: string;
  tree?: unknown;
  http?: boolean;
};
export type WasmCallOpts = CallOpts & { expectedSha256: string; fuel: number; memoryBytes: number };
export type Driver = {
  readonly preempts?: boolean;
  readonly preemptsReason?: string;
  readonly asyncImports?: boolean;
  readonly httpFrames?: boolean;
  readonly heapCap?: boolean;
  readonly fuelClamp?: boolean;
  readonly memoryLimitBytes?: unknown;
  validate(
    source: string,
    opts?: { signal?: AbortSignal; correlationId?: string; tree?: unknown },
  ): Promise<Outcome<void>>;
  invoke(source: string, input: Uint8Array, opts: CallOpts): Promise<Outcome>;
  readonly wasmVerbs: {
    readonly pin: unknown;
    readonly maxComponentBytes: number;
    readonly maxMemoryBytes: number;
    compile(
      component: Uint8Array,
      opts: { recompile: boolean; signal?: AbortSignal; correlationId?: string; tree?: unknown },
    ): Promise<Outcome<unknown>>;
    invoke(artifact: Uint8Array, input: Uint8Array, opts: WasmCallOpts): Promise<Outcome>;
  };
  close(): Promise<void>;
};
export type Create = (o: Record<string, unknown>) => Driver;

const FRONT = "../src/workerd/index.ts";
export async function loadFront(): Promise<Create> {
  const ns = (await import(FRONT).catch(() => undefined)) as
    | { createWorkerdDriver?: Create }
    | undefined;
  assert.equal(
    typeof ns?.createWorkerdDriver,
    "function",
    "src/workerd/index.ts must export createWorkerdDriver",
  );
  return (ns as { createWorkerdDriver: Create }).createWorkerdDriver;
}

export type Bridge = {
  call(iface: string, fn: string, args: unknown): Promise<unknown> | unknown;
  log(line: unknown): unknown;
  poll(seq: unknown): Promise<unknown> | unknown;
};
export type RunRec = {
  frame: Uint8Array;
  bridge: Bridge;
  cpuMs: number;
  kind: string;
  opts: Record<string, unknown>;
  sentAt: number;
};
export type SessionRec = {
  slot: string;
  runs: RunRec[];
  cancels: unknown[];
  released: number;
  disposed: number;
  // The session calls in arrival order: "run", "cancel", "release", "dispose".
  order: string[];
};
export type AdmitArg = {
  ticket?: unknown;
  slot?: unknown;
  level?: unknown;
  wire?: unknown;
  kind?: unknown;
};
export type Op = {
  op: "idFromName" | "get" | "tryAdmit" | "admit" | "cancelAdmit";
  slot: string;
  arg?: unknown;
};

export const BUSY = Symbol("busy");
export const GRANT = Symbol("grant");

// A behaviour answers with BUSY, GRANT (a new session), or any other value, which is sent back as it is.
export type Behaviour = {
  idFromName?(name: string): unknown;
  get?(name: string): unknown;
  tryAdmit?(slot: string, arg: AdmitArg, n: number): unknown;
  admit?(slot: string, arg: AdmitArg): unknown;
  cancelAdmit?(slot: string, ticket: unknown): unknown;
  run?(rec: RunRec, s: SessionRec): unknown;
  cancel?(token: unknown): unknown;
  release?(): unknown;
  dispose?(): unknown;
};

export const okRun = (bytes: Uint8Array = Uint8Array.of(7)) => ({
  kind: "result" as const,
  value: { ok: true as const, value: bytes },
});

export function fakeNamespace(b: Behaviour = {}) {
  const log: Op[] = [];
  const sessions: SessionRec[] = [];
  const ids = new WeakSet<object>();
  let tries = 0;

  const grant = (slot: string) => {
    const rec: SessionRec = {
      slot,
      runs: [],
      cancels: [],
      released: 0,
      disposed: 0,
      order: [],
    };
    sessions.push(rec);
    class Session extends FakeRpcTarget {
      async run(frame: unknown, bridge: unknown, cpuMs: unknown, kind: unknown, opts: unknown) {
        const r: RunRec = {
          frame: structuredClone(frame) as Uint8Array,
          bridge: bridge as Bridge,
          cpuMs: structuredClone(cpuMs) as number,
          kind: structuredClone(kind) as string,
          opts: structuredClone(opts) as Record<string, unknown>,
          sentAt: performance.now(),
        };
        rec.runs.push(r);
        rec.order.push("run");
        return structuredClone(b.run ? await b.run(r, rec) : okRun());
      }
      cancel(token: unknown) {
        rec.cancels.push(structuredClone(token));
        rec.order.push("cancel");
        return b.cancel?.(token);
      }
      release() {
        rec.released++;
        rec.order.push("release");
        return b.release?.();
      }
      [Symbol.dispose]() {
        rec.disposed++;
        rec.order.push("dispose");
        return b.dispose?.();
      }
    }
    return new Session();
  };
  const out = (slot: string, r: unknown): unknown => {
    if (r === BUSY) return { status: "busy" };
    if (r === GRANT) return { status: "admitted", session: grant(slot) };
    return structuredClone(r);
  };
  const stub = (slot: string) => ({
    async tryAdmit(arg: unknown) {
      const a = structuredClone(arg) as AdmitArg;
      log.push({ op: "tryAdmit", slot, arg: a });
      const n = tries++;
      return out(slot, b.tryAdmit ? await b.tryAdmit(slot, a, n) : GRANT);
    },
    async admit(arg: unknown) {
      const a = structuredClone(arg) as AdmitArg;
      log.push({ op: "admit", slot, arg: a });
      return out(slot, b.admit ? await b.admit(slot, a) : GRANT);
    },
    cancelAdmit(ticket: unknown) {
      const t = structuredClone(ticket);
      log.push({ op: "cancelAdmit", slot, arg: t });
      return b.cancelAdmit?.(slot, t);
    },
  });
  const ns = {
    idFromName(name: string) {
      log.push({ op: "idFromName", slot: name });
      b.idFromName?.(name);
      const id = { name };
      ids.add(id);
      return id;
    },
    get(id: { name: string }) {
      assert.ok(ids.has(id), "namespace.get was given an id that idFromName did not make");
      log.push({ op: "get", slot: id.name });
      b.get?.(id.name);
      return stub(id.name);
    },
  };
  const ops = (op: Op["op"]) => log.filter((o) => o.op === op);
  return { ns, log, sessions, ops };
}
export type Fake = ReturnType<typeof fakeNamespace>;

// 32 ASCII bytes: the shortest tenantKey the front takes. A hosted test host sets one with externallyContained.
export const TENANT_KEY = "k0".repeat(16);

/** The slot prefix the front derives for tenant t under key: the first 32 hex characters of
 * HMAC-SHA-256(key, "restact-js/workerd-slot/v1" + 0x00 + t). Computed here with Web Crypto, not taken from the front. */
export async function slotPrefix(key: string | Uint8Array, t: string): Promise<string> {
  const raw = typeof key === "string" ? new TextEncoder().encode(key) : new Uint8Array(key);
  const k = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const msg = new TextEncoder().encode("restact-js/workerd-slot/v1\0" + t);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, msg));
  return [...mac]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
}

/** Every slot name the front put on the wire: namespace calls and admit arguments. */
export function slotsSeen(fake: { log: Op[] }): string[] {
  const out = new Set<string>();
  for (const o of fake.log) {
    out.add(o.slot);
    const s = (o.arg as { slot?: unknown } | undefined)?.slot;
    if (typeof s === "string") out.add(s);
  }
  return [...out].sort();
}

export const SRC = "function invoke(input) { return input; }";
export const IN = Uint8Array.of(1, 2, 3);
export const TENANT = "ab12".repeat(4); // 16 lowercase hex
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type Deferred<T = unknown> = {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
};
export function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

// Polls a condition so a test never sleeps a fixed time for work that is not tied to a clock.
export async function until(cond: () => boolean, what: string, ms = 3000): Promise<void> {
  const t0 = performance.now();
  while (!cond()) {
    if (performance.now() - t0 > ms) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

// Whether a promise has settled, without waiting for one that will not.
export async function isSettled(p: Promise<unknown>, ms = 30): Promise<boolean> {
  const none = Symbol("pending");
  return (await Promise.race([p, sleep(ms).then(() => none)])) !== none;
}

// The front refuses an invoke with no tree, so a test that is not about trees reaches the front through this wrapper:
// it adds a fresh root token to an invoke whose options name no `tree` member. A test that sets `tree` (even to
// undefined) is passed through as it is. validate and compile keep their optional tree and are not touched.
export function withTree(d: Driver): Driver {
  const add = (o: unknown) =>
    typeof o === "object" && o !== null && !("tree" in o)
      ? { ...o, tree: { token: crypto.randomUUID() } }
      : o;
  const bound = <T extends object>(t: T, k: string | symbol) => {
    const v = Reflect.get(t, k);
    return typeof v === "function" ? v.bind(t) : v;
  };
  const wasm = new Proxy(d.wasmVerbs, {
    get: (t, k) =>
      k === "invoke"
        ? (a: Uint8Array, i: Uint8Array, o: never) => t.invoke(a, i, add(o) as never)
        : bound(t, k),
  });
  return new Proxy(d, {
    get: (t, k) =>
      k === "invoke"
        ? (s: string, i: Uint8Array, o: never) => t.invoke(s, i, add(o) as never)
        : k === "wasmVerbs"
          ? wasm
          : bound(t, k),
  });
}

export type Rig = Awaited<ReturnType<typeof mk>>;
// A driver over a fake namespace, with the options a trusted test host sets. `extra` may override any of them.
// `driver` adds a tree to each invoke (see withTree); `raw` is the front as it is.
export async function mk(b: Behaviour = {}, extra: Record<string, unknown> = {}) {
  const create = await loadFront();
  const fake = fakeNamespace(b);
  const events: Ev[] = [];
  const raw = create({
    executor: fake.ns,
    RpcTarget: FakeRpcTarget,
    waitUntil: () => {},
    uncontained: true,
    budget: false,
    onEvent: (e: Ev) => events.push(e),
    // externallyContained needs a tenantKey; a test that checks the refusal passes tenantKey: undefined itself.
    ...(extra.externallyContained === true && !("tenantKey" in extra)
      ? { tenantKey: TENANT_KEY }
      : {}),
    ...extra,
  });
  return { driver: withTree(raw), raw, fake, events, create };
}

export const isErr = (o: Outcome<unknown>, code: string): boolean =>
  !o.ok && o.error.code === code && o.error.minted === true;
export function errOf(o: Outcome<unknown>): Err {
  assert.ok(!o.ok, `expected a failure, got ${JSON.stringify(o)}`);
  return o.error;
}

// The 64 lowercase hex digits a wasm call must carry, and its other bounds; the fakes never run the artifact.
export const HASH = "0".repeat(64);
export const MiB = 1024 * 1024;
export const wasmCall = (o: Partial<WasmCallOpts> = {}): WasmCallOpts => ({
  deadlineMs: 5000,
  expectedSha256: HASH,
  fuel: 1_000_000,
  memoryBytes: 4 * MiB,
  ...o,
});

export const opts = (o: Record<string, unknown> = {}) => ({ deadlineMs: 5000, ...o });
export const NAMES = (tenant: string, level: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${tenant}:${level}:${i}`);

// One call per slot is not enough to see every start slot, so many calls; the slot a call lands on is random.
export async function levels(extra: Record<string, unknown>, tenant?: string) {
  const { driver, fake } = await mk({}, extra);
  for (let i = 0; i < 80; i++) {
    const o = await driver.invoke(
      SRC,
      IN,
      opts(tenant ? { tree: { token: "t" + i, tenant } } : {}),
    );
    assert.equal(o.ok, true, JSON.stringify(o));
  }
  const admits = fake.ops("tryAdmit");
  assert.ok(admits.length > 0, "no tryAdmit reached the namespace");
  return {
    slots: [...new Set(admits.map((t) => t.slot))].sort(),
    levels: [...new Set(admits.map((t) => (t.arg as AdmitArg).level))],
  };
}

// ---- the BUDGET namespace stand-in (ADR 0026 section 10, #317) ----
// The front's budget calls: namespace.idFromName("restact-budget"), namespace.get(id), stub.lease(req), stub.give(req).
// Like the executor fake, every value crosses structuredClone, as RPC does. A behaviour answers a lease with any value
// (sent back as it is), a promise, or a throw; the default answers what a healthy object does and grants what was asked.
export type LeaseReq = { v: unknown; needMs: number; wantMs: number; figureMs: number };
export type GiveReq = { v: unknown; day: string; ms: number };
export type BudgetOp = { op: "idFromName" | "get" | "lease" | "give"; arg?: unknown };
export type BudgetBehaviour = {
  lease?(req: LeaseReq, n: number): unknown;
  give?(req: GiveReq): unknown;
};

export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
// What a healthy object answers: the whole ask, for the UTC day that holds the front's wall clock now.
export const grantAsked = (req: LeaseReq) => ({
  status: "granted",
  grantedMs: req.wantMs,
  day: isoDay(Date.now()),
  endsAt: Date.now() + 6 * 3_600_000,
});

export function fakeBudgetNamespace(b: BudgetBehaviour = {}) {
  const log: BudgetOp[] = [];
  const leases: LeaseReq[] = [];
  const gives: GiveReq[] = [];
  const ids = new WeakSet<object>();
  const stub = {
    async lease(req: unknown) {
      const r = structuredClone(req) as LeaseReq;
      const n = leases.length;
      leases.push(r);
      log.push({ op: "lease", arg: r });
      return structuredClone(b.lease ? await b.lease(r, n) : grantAsked(r));
    },
    async give(req: unknown) {
      const r = structuredClone(req) as GiveReq;
      gives.push(r);
      log.push({ op: "give", arg: r });
      return structuredClone(b.give ? await b.give(r) : {});
    },
  };
  const ns = {
    idFromName(name: string) {
      log.push({ op: "idFromName", arg: name });
      const id = { name };
      ids.add(id);
      return id;
    },
    get(id: { name: string }) {
      assert.ok(
        ids.has(id),
        "the budget namespace's get was given an id that idFromName did not make",
      );
      log.push({ op: "get", arg: id.name });
      return stub;
    },
  };
  return { ns, log, leases, gives };
}
export type FakeBudget = ReturnType<typeof fakeBudgetNamespace>;

// ---- the composed-tree cases (late-frame, root-end): a tree, a frame of it and the core's compose import ----
export const NOTHING_RAN = "the executor was unavailable and nothing ran";
export const TREE = { token: "R", tenant: TENANT };

export const never = () => new Promise<never>(() => {});
export const owner = (raw: Driver, o: Record<string, unknown> = {}) =>
  raw.invoke(SRC, IN, { deadlineMs: 5000, ...o, tree: TREE });
// What the core does for a composed call: a nested frame of the live tree, through the public driver.
export const nest = (raw: Driver, o: Record<string, unknown> = {}) =>
  raw.invoke(SRC, IN, { deadlineMs: 5000, ...o, tree: { ...TREE, nested: true } });
// The compose import the core hands a frame: awaits the route's work (the child's outcome), then answers.
export const imports = (routes: Record<string, () => Promise<unknown>>) => ({
  compose: {
    invoke: async (route: string) => {
      await routes[route]?.();
      return IN;
    },
  },
});
export const compose = (rec: RunRec, route: string) =>
  rec.bridge.call("compose", "invoke", [route, IN]);

// Timers the front arms with a delay of at least `minMs`, and which of them are still armed.
export function watchTimers(minMs: number) {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const armed = new Set<unknown>();
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: unknown[]) => {
    const h = realSet(fn, ms, ...a);
    if ((ms ?? 0) >= minMs) armed.add(h);
    return h;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((h: Parameters<typeof clearTimeout>[0]) => {
    armed.delete(h);
    return realClear(h);
  }) as typeof clearTimeout;
  return {
    armed: () => armed.size,
    stop() {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
      for (const h of armed) realClear(h as Parameters<typeof clearTimeout>[0]);
    },
  };
}
