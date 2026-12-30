// defineExecutor and the L1 retire hook (ADR 0026 sections 1, 2, 7 and 8; issue #336). Fakes stand in for the Durable
// Object base class, the RpcTarget base class and LOADER. Every value crosses structuredClone as it would over RPC,
// except what RPC passes by reference: the session an admit grants, the front's bridge and the forwarder a child receives.
//
// Modules under test, loaded by variable specifier so a missing one fails on its own assertion:
//
//   src/workerd/durable.ts   export defineExecutor(Base, RpcTarget, { build, code(kind) }) -> class extends Base
//     new Cls(ctx, env)      calls super(ctx, env); env must own LOADER and nothing else, else it throws at construction.
//     tryAdmit({ slot, level, wire, kind })          -> { status: "admitted", session } | { status: "busy" } | { status: "unavailable", message, reason? }
//     admit({ ticket, slot, level, wire, kind })     queues FIFO; same answers but never busy
//     kind is the call that opens the tree. verify(kind) checks that kind's bundle: at admit for the request's kind,
//     and before a frame of another kind runs.
//     cancelAdmit(ticket)                      ends a waiting admit, which answers unavailable
//     The first admit fixes slot and level; the Executor is built then. Another slot or level is unavailable.
//     level "L1" retires each isolate after its call (retire.ts); "L2" never does.
//     A wire other than WIRE_VERSION is unavailable with reason: "wire-mismatch" (the machine field the front reads; its
//     message still names the fix). Any other refusal carries no such reason.
//     Session and forwarder are RpcTarget subclasses: methods on the prototype, state in # fields,
//     [Symbol.dispose] calls release.
//   src/workerd/retire.ts    export createRetire({ loader, code(kind) }) -> (id, stub) => Promise<void>
//     stub.getEntrypoint("Runner", { limits: { cpuMs: 50 } }).retire(); then, every 25 ms and all within 2,000 ms,
//     loader.get(id, code') with a code' that marks "ran" and returns code(kind-of-id)(), and run(<empty frame>, fwd,
//     { kind: "-" }) on it with cpuMs 50 and a fwd whose methods all throw. Resolves only when that get set the mark.
//     Expiry, a throw or any text from the child rejects with a fixed text that is never the abort message.
//     It reads global setTimeout (and may read Date.now) at call time, so fake timers drive it.
// biome-ignore-all lint/suspicious/noExplicitAny: the fakes and the forged arguments are loose on purpose
import assert from "node:assert/strict";
import { mock, test as nodeTest } from "node:test";
import { WIRE_VERSION } from "../src/workerd/wireVersion.ts";

const realSetTimeout = globalThis.setTimeout;
// A call that never answers must fail its own test, not stall the file. The timer is the real one, captured before any
// test installs fake timers.
const test = (name: string, fn: () => Promise<void>) =>
  nodeTest(name, async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hang = new Promise<never>((_, reject) => {
      timer = realSetTimeout(() => reject(new Error("test never settled")), 20_000);
    });
    try {
      await Promise.race([fn(), hang]);
    } finally {
      clearTimeout(timer);
      mock.timers.reset();
    }
  });

const MiB = 1024 * 1024;
const SECRET = "child-secret-text-7f3a";
const ABORT = "abortIsolate() was called.";
const FIX = "deploy the front and the executor script from one @restact/runner version";
const flush = () => new Promise<void>((r) => setImmediate(r));
const settle = async () => {
  for (let i = 0; i < 5; i++) await flush();
};
const none = Symbol("pending");
const isSettled = async (p: Promise<unknown>) =>
  (await Promise.race([p, flush().then(() => none)])) !== none;

type Deferred<T = unknown> = { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void };
function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

type Exec = {
  tryAdmit(a: unknown): Promise<any>;
  admit(a: unknown): Promise<any>;
  cancelAdmit(t: unknown): unknown;
};
type Cls = new (ctx: unknown, env: unknown) => Exec;
type DefineExecutor = (
  Base: unknown,
  Rpc: unknown,
  o: { build: string; code(kind: string): unknown; verify?: (kind: string) => Promise<void> },
) => Cls;
type CreateRetire = (o: {
  loader: unknown;
  code(kind: string): unknown;
}) => (id: string, stub: unknown) => Promise<void>;

async function loadModule<T>(spec: string, name: string): Promise<T> {
  const ns = (await import(spec).catch(() => undefined)) as Record<string, unknown> | undefined;
  assert.equal(typeof ns?.[name], "function", spec + " must export " + name);
  return ns?.[name] as T;
}
const loadDefine = () => loadModule<DefineExecutor>("../src/workerd/durable.ts", "defineExecutor");
const loadRetire = () => loadModule<CreateRetire>("../src/workerd/retire.ts", "createRetire");

// A fake loader. An isolate is created by the first get of an id, or by the first get after its end; getCode runs only
// then, as on the platform. A frame's child stays pending until the test ends it. A probe run (kind "-") is answered
// at once and kept apart.
type Child = { id: string; cpuMs: unknown; frame: Uint8Array; fwd: any; opts: any; done: Deferred };
function fakeLoader() {
  const created: string[] = [];
  const gets: { id: string; code: unknown }[] = [];
  const entries: { id: string; name: string; cpuMs: unknown }[] = [];
  const children: Child[] = [];
  const probes: Child[] = [];
  const retires: { id: string; cpuMs: unknown }[] = [];
  const dead = new Set<string>();
  const f = {
    created,
    gets,
    entries,
    children,
    probes,
    retires,
    /** What retire() does to the isolate: end it at once, after n ms of the (fake) clock, or never. */
    dies: "now" as "now" | "never" | number,
    retireRejects: undefined as unknown,
    retireReturnsNothing: false,
    /** retire() never answers, or answers after n ms of the (fake) clock. */
    retireNeverAnswers: false,
    retireDelay: 0,
    /** A probe's run never answers, though getCode may already have run. */
    probeNeverAnswers: false,
    failGet: undefined as unknown,
    failEntrypoint: undefined as unknown,
    probeAnswer: { ok: false, error: { code: "host-error", message: "refused kind" } } as unknown,
    seen: new Set<string>(),
    loader: {
      get(id: string, getCode: unknown) {
        if (f.failGet) throw f.failGet;
        gets.push({ id, code: getCode });
        if (!f.seen.has(id) || dead.has(id)) {
          f.seen.add(id);
          dead.delete(id);
          created.push(id);
          try {
            const r = (getCode as any)?.();
            Promise.resolve(r).catch(() => {});
          } catch {
            // a failing getCode is the platform's to report
          }
        }
        return {
          getEntrypoint(name: string, options: any) {
            if (f.failEntrypoint) throw f.failEntrypoint;
            const cpuMs = options?.limits?.cpuMs;
            entries.push({ id, name, cpuMs });
            return {
              run(frame: Uint8Array, fwd: any, opts: any) {
                const c: Child = {
                  id,
                  cpuMs,
                  frame: structuredClone(frame),
                  fwd,
                  opts: structuredClone(opts),
                  done: deferred(),
                };
                if (c.opts?.kind === "-") {
                  probes.push(c);
                  if (f.probeNeverAnswers) return new Promise(() => {});
                  return Promise.resolve(structuredClone(f.probeAnswer));
                }
                children.push(c);
                return c.done.promise;
              },
              retire() {
                retires.push({ id, cpuMs });
                if (f.retireReturnsNothing) return undefined;
                if (f.dies === "now") dead.add(id);
                else if (f.dies !== "never") globalThis.setTimeout(() => dead.add(id), f.dies);
                if (f.retireNeverAnswers) return new Promise(() => {});
                if (f.retireDelay > 0)
                  return new Promise<void>((r) => globalThis.setTimeout(r, f.retireDelay));
                return f.retireRejects === undefined
                  ? Promise.resolve()
                  : Promise.reject(f.retireRejects);
              },
            };
          },
        };
      },
    },
  };
  return f;
}
type Fake = ReturnType<typeof fakeLoader>;

const CODE: Record<string, unknown> = {
  js: { mainModule: "js-main" },
  wr: { mainModule: "wr-main" },
  cc: { mainModule: "cc-main" },
};
const codeOf = (kind: string) => () => Promise.resolve({ ...(CODE[kind] as object), kind });

// What an RPC stub does to a result: a clone, except the session, which travels as a stub of its own.
const crossed = (r: any) => {
  if (r === null || typeof r !== "object") return r;
  const { session, ...rest } = r;
  const c = structuredClone(rest);
  return session === undefined ? c : { ...c, session };
};
const asStub = (exec: Exec) => ({
  tryAdmit: async (a: unknown) => crossed(await exec.tryAdmit(structuredClone(a))),
  admit: async (a: unknown) => crossed(await exec.admit(structuredClone(a))),
  cancelAdmit: async (t: unknown) => structuredClone(await exec.cancelAdmit(structuredClone(t))),
});
const asSession = (s: any) => ({
  raw: s,
  run: async (frame: Uint8Array, bridge: unknown, cpuMs: unknown, kind: unknown, opts: unknown) =>
    structuredClone(
      await s.run(structuredClone(frame), bridge, cpuMs, kind, structuredClone(opts)),
    ),
  cancel: (t: unknown) => s.cancel(structuredClone(t)),
  release: () => s.release(),
  dispose: () => s[Symbol.dispose](),
});
type Sess = ReturnType<typeof asSession>;

class FakeRpc {}
const bridge = () => ({
  calls: [] as unknown[][],
  call(...a: unknown[]) {
    this.calls.push(a);
    return { k: "ok", v: Uint8Array.of(9) };
  },
  log: () => undefined,
  poll: () => ({ stop: false, k: 256 }),
});
const A = { slot: "acme:L2:0", level: "L2", wire: WIRE_VERSION, kind: "js" };

async function rig(env?: Record<string, unknown>, verify?: (kind: string) => Promise<void>) {
  const define = await loadDefine();
  const fake = fakeLoader();
  const bases: { ctx: unknown; env: unknown }[] = [];
  class Base {
    constructor(ctx: unknown, e: unknown) {
      bases.push({ ctx, env: e });
    }
  }
  const Cls = define(Base, FakeRpc, {
    build: "b1",
    code: (k) => CODE[k],
    ...(verify ? { verify } : {}),
  });
  const ctx = {};
  const exec = new Cls(ctx, env ?? { LOADER: fake.loader });
  const stub = asStub(exec);
  const admit = async (a: unknown = A): Promise<Sess> => {
    const r = await stub.tryAdmit(a);
    assert.equal(r.status, "admitted", JSON.stringify(r));
    return asSession(r.session);
  };
  return { Cls, exec, stub, fake, bases, ctx, admit };
}
const run = (s: Sess, n: number, frame: Uint8Array = Uint8Array.of(n)) =>
  s.run(frame, bridge(), 1000, "js", { token: "t" + n });
// Symbol.dispose prints differently across Node versions, so it is named here.
const keyName = (k: string | symbol) => (k === Symbol.dispose ? "dispose" : String(k));
const methodsOf = (proto: object) =>
  Reflect.ownKeys(proto)
    .filter((k) => k !== "constructor")
    .map(keyName);
const ownMethods = (proto: object) => methodsOf(proto).sort();

// ---------------------------------------------------------------------------------------------------------------------
// Construction and admission

test("a construction with an env that holds LOADER alone succeeds and passes ctx and env to the base class", async () => {
  const { bases, ctx, fake } = await rig();
  assert.equal(bases.length, 1, "the base class was not constructed once");
  assert.equal(bases[0]?.ctx, ctx);
  const baseEnv = bases[0]?.env as any;
  assert.equal(baseEnv?.LOADER, fake.loader);
});

test("an env with any binding beyond LOADER refuses at construction, hidden keys included", async () => {
  const define = await loadDefine();
  class Base {
    constructor(_c: unknown, _e: unknown) {}
  }
  const Cls = define(Base, FakeRpc, { build: "b1", code: (k) => CODE[k] });
  const fake = fakeLoader();
  const hidden = { LOADER: fake.loader };
  Object.defineProperty(hidden, "KV", { value: {}, enumerable: false });
  const cases: [string, unknown][] = [
    ["an extra enumerable binding", { LOADER: fake.loader, SECRETS: {} }],
    ["an extra non-enumerable binding", hidden],
    ["an extra symbol key", { LOADER: fake.loader, [Symbol("x")]: 1 }],
    ["a binding in place of LOADER", { OTHER: {} }],
  ];
  for (const [label, env] of cases)
    assert.throws(() => new Cls({}, env), /LOADER/, label + " constructed an executor");
});

test("the executor class exposes tryAdmit, admit and cancelAdmit and nothing else of its own", async () => {
  const { Cls } = await rig();
  assert.deepEqual(ownMethods(Cls.prototype), ["admit", "cancelAdmit", "tryAdmit"]);
});

test("the first admit builds the executor with that slot and level; another slot or level is unavailable", async () => {
  const { stub, fake, admit } = await rig();
  const s = await admit(A);
  void run(s, 1);
  await settle();
  assert.ok(
    fake.gets[0]?.id.startsWith("js:b1:acme:L2:0:"),
    "the child id must carry the front's slot name: " + fake.gets[0]?.id,
  );
  s.release();
  fake.children[0]?.done.resolve({ ok: true, value: Uint8Array.of(1) });
  await settle();
  for (const [label, a] of [
    ["another slot", { ...A, slot: "other:L2:1" }],
    ["another level", { ...A, level: "L1" }],
  ] as const) {
    for (const op of ["tryAdmit", "admit"] as const) {
      const r = await stub[op]({ ...a, ticket: "tk-" + label });
      assert.equal(r.status, "unavailable", label + " via " + op + ": " + JSON.stringify(r));
      assert.equal(r.session, undefined);
    }
  }
  const again = await stub.tryAdmit(A);
  assert.equal(again.status, "admitted", "the fixed slot and level stay admissible after refusals");
});

test("a refused admit does not fix the slot or level", async () => {
  const { stub } = await rig();
  const bad = [
    undefined,
    null,
    "slot",
    {},
    { slot: 1, level: "L2", wire: WIRE_VERSION, kind: "js" },
    { slot: "a:L2:0", level: "L3", wire: WIRE_VERSION, kind: "js" },
    { slot: "a:L2:0", level: "L2", wire: "1", kind: "js" },
    { slot: "", level: "L2", wire: WIRE_VERSION, kind: "js" },
    { slot: "a:L2:0", level: "L2", wire: WIRE_VERSION + 1, kind: "js" },
  ];
  for (const a of bad) {
    const r = await stub.tryAdmit(a);
    assert.equal(r.status, "unavailable", JSON.stringify(a) + " -> " + JSON.stringify(r));
  }
  const r = await stub.tryAdmit({ slot: "b:L2:3", level: "L2", wire: WIRE_VERSION, kind: "js" });
  assert.equal(r.status, "admitted", "a bad admit fixed the executor's slot: " + JSON.stringify(r));
});

test("a missing or unknown kind is a bad admit request: nothing checked, fixed or loaded", async () => {
  const v = kindVerifier(["js", "wr", "cc"]);
  const { stub, fake } = await rig(undefined, v.verify);
  const { kind: _, ...bare } = A;
  const kinds = [undefined, null, "", "JS", "xx", "-", "__proto__", "constructor", 1, {}, ["js"]];
  for (const a of [bare, ...kinds.map((kind) => ({ ...A, kind }))]) {
    for (const op of ["tryAdmit", "admit"] as const) {
      const r = await stub[op]({ ...a, slot: "bad:L1:9", level: "L1", ticket: "t" });
      if (r.session) asSession(r.session).release();
      assert.equal(r.status, "unavailable", op + " " + JSON.stringify(a));
      assert.equal(r.message, "bad admit request", op + " " + JSON.stringify(a));
    }
  }
  assert.deepEqual(v.calls, [], "a refused request reached the bundle check");
  assert.equal(fake.gets.length, 0);
  assert.equal((await stub.tryAdmit(A)).status, "admitted", "a bad kind fixed the slot or level");
});

test("a front on wire 1 is a wire mismatch, and the kind is not read", async () => {
  const v = kindVerifier(["js"]);
  const { exec } = await rig(undefined, v.verify);
  assert.equal(WIRE_VERSION, 2);
  let reads = 0;
  const hostile = (wire: number) => ({
    slot: "acme:L2:0",
    level: "L2",
    wire,
    ticket: "t",
    get kind(): string {
      reads++;
      throw new Error("kind read before the wire version");
    },
  });
  for (const wire of [1, WIRE_VERSION + 1]) {
    for (const op of ["tryAdmit", "admit"] as const) {
      // Straight to the object: a structuredClone would read the getter itself.
      const r = await exec[op](hostile(wire));
      assert.equal(r.status, "unavailable", op + " wire " + wire);
      assert.equal(r.reason, "wire-mismatch", op + " wire " + wire + ": " + JSON.stringify(r));
    }
  }
  assert.equal(reads, 0);
  assert.deepEqual(v.calls, []);
});

test("a wire mismatch is refused with a machine reason and the fix, on tryAdmit and on admit, and runs nothing", async () => {
  const { stub, fake } = await rig();
  for (const wire of [WIRE_VERSION + 1, WIRE_VERSION - 1, 0]) {
    for (const op of ["tryAdmit", "admit"] as const) {
      const r = await stub[op]({ ...A, wire, ticket: "w" + wire });
      assert.equal(r.status, "unavailable", op + " wire " + wire);
      assert.equal(r.reason, "wire-mismatch", op + " wire " + wire + ": " + JSON.stringify(r));
      assert.ok(String(r.message).includes(FIX), String(r.message));
      assert.equal(r.session, undefined);
    }
  }
  assert.equal(fake.gets.length, 0, "a refused admit reached the loader");
  const other = await stub.tryAdmit({ ...A, slot: "x:L2:9", ...{} });
  assert.equal(other.status, "admitted");
  const refused = await stub.tryAdmit({ ...A, slot: "y:L2:9" });
  assert.equal(refused.status, "unavailable");
  assert.notEqual(
    refused.reason,
    "wire-mismatch",
    "another refusal must not claim a wire mismatch",
  );
});

test("a session exposes run, cancel, release and dispose, with no state of its own", async () => {
  const { admit } = await rig();
  const s = await admit();
  const raw = s.raw;
  assert.ok(raw instanceof FakeRpc, "the session must be an RpcTarget subclass");
  assert.deepEqual(Reflect.ownKeys(raw), [], "the session holds state as own properties");
  const protos: object[] = [];
  for (
    let p = Object.getPrototypeOf(raw);
    p && p !== FakeRpc.prototype;
    p = Object.getPrototypeOf(p)
  )
    protos.push(p);
  assert.ok(protos.length >= 1);
  const names = protos.flatMap(methodsOf);
  assert.deepEqual(names.sort(), ["cancel", "dispose", "release", "run"]);
});

test("the forwarder a child receives exposes call, log and poll only, with no state of its own", async () => {
  const { admit, fake } = await rig();
  const s = await admit();
  void run(s, 1);
  await settle();
  const fwd = fake.children[0]?.fwd;
  assert.ok(fwd, "no child started");
  assert.ok(fwd instanceof FakeRpc, "the forwarder must be an RpcTarget subclass");
  assert.deepEqual(Reflect.ownKeys(fwd), []);
  const names: string[] = [];
  for (
    let p = Object.getPrototypeOf(fwd);
    p && p !== FakeRpc.prototype;
    p = Object.getPrototypeOf(p)
  )
    names.push(...methodsOf(p));
  assert.deepEqual(names.sort(), ["call", "log", "poll"]);
});

test("disposing a session releases it: queued frames answer unavailable and the slot frees once the child ends", async () => {
  const { admit, stub, fake } = await rig();
  const s = await admit();
  const running = run(s, 1);
  await settle();
  // Fill the ids so a frame waits in the queue.
  const filler = [2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => run(s, n));
  await settle();
  const queued = run(s, 11);
  await settle();
  assert.equal(await isSettled(queued), false, "the eleventh frame must wait for an id");
  s.dispose();
  const q = await queued;
  assert.equal(q.kind, "error");
  assert.equal(q.code, "unavailable");
  assert.equal((await stub.tryAdmit(A)).status, "busy", "the slot freed while a child still ran");
  for (const c of fake.children) c.done.resolve({ ok: true, value: Uint8Array.of(1) });
  await Promise.all([running, ...filler]);
  await settle();
  assert.equal((await stub.tryAdmit(A)).status, "admitted", "dispose did not free the slot");
});

test("dispose after release is harmless", async () => {
  const { admit, stub } = await rig();
  const s = await admit();
  s.release();
  s.dispose();
  s.dispose();
  assert.equal((await stub.tryAdmit(A)).status, "admitted");
});

// ---------------------------------------------------------------------------------------------------------------------
// Waiting admits and cancelAdmit

const waiting = (stub: ReturnType<typeof asStub>, ticket: unknown) => stub.admit({ ...A, ticket });

test("cancelAdmit ends a waiting admit as unavailable and the slot never goes to it", async () => {
  const { stub, admit } = await rig();
  const holder = await admit();
  const w1 = waiting(stub, "w1");
  const w2 = waiting(stub, "w2");
  await settle();
  assert.equal(await isSettled(w1), false);
  await stub.cancelAdmit("w1");
  const r1 = await w1;
  assert.equal(r1.status, "unavailable", JSON.stringify(r1));
  holder.release();
  const r2 = await w2;
  assert.equal(r2.status, "admitted", "the next waiter was skipped: " + JSON.stringify(r2));
  asSession(r2.session).release();
  await settle();
  assert.equal((await stub.tryAdmit(A)).status, "admitted", "the cancelled ticket held the slot");
});

test("cancelAdmit for an unknown, finished or malformed ticket changes nothing", async () => {
  const { stub, admit } = await rig();
  const holder = await admit();
  const w = waiting(stub, "live");
  await settle();
  for (const t of ["nope", undefined, null, 5, {}, ["live"]]) await stub.cancelAdmit(t);
  assert.equal(await isSettled(w), false, "a stray cancel ended a live waiter");
  holder.release();
  const got = await w;
  assert.equal(got.status, "admitted");
  const s = asSession(got.session);
  await stub.cancelAdmit("live"); // after the grant: the session stays usable
  assert.equal(
    (await stub.tryAdmit(A)).status,
    "busy",
    "cancelAdmit after the grant freed the slot",
  );
  s.release();
});

test("a ticket must be a string and a live ticket cannot be reused", async () => {
  const { stub, admit } = await rig();
  const holder = await admit();
  for (const t of [undefined, null, 7, {}, ""]) {
    const r = await waiting(stub, t);
    assert.equal(r.status, "unavailable", "ticket " + JSON.stringify(t) + " was accepted");
  }
  const first = waiting(stub, "dup");
  await settle();
  const second = await waiting(stub, "dup");
  assert.equal(second.status, "unavailable", "a live ticket was accepted twice");
  assert.equal(await isSettled(first), false, "the reused ticket ended the first waiter");
  await stub.cancelAdmit("dup");
  assert.equal((await first).status, "unavailable");
  holder.release();
});

test("at most 16 tickets wait; the 17th is refused at once and a cancelled place can be reused", async () => {
  const { stub, admit } = await rig();
  const holder = await admit();
  const waits = Array.from({ length: 16 }, (_, i) => waiting(stub, "w" + i));
  await settle();
  for (const w of waits) assert.equal(await isSettled(w), false);
  const over = await waiting(stub, "w16");
  assert.equal(over.status, "unavailable", "a 17th waiting ticket was accepted");
  assert.equal(over.reason, "queue-full");
  await stub.cancelAdmit("w3");
  assert.equal(((await waits[3]) as any).status, "unavailable");
  const late = waiting(stub, "w17");
  await settle();
  assert.equal(await isSettled(late), false, "the freed place was not reusable");
  // FIFO among the live tickets: w0, w1, w2, then w4 (w3 was cancelled).
  holder.release();
  const order: string[] = [];
  for (const i of [0, 1, 2, 4]) {
    const r = await waits[i];
    assert.equal(r.status, "admitted", "waiter w" + i);
    order.push("w" + i);
    asSession(r.session).release();
  }
  assert.deepEqual(order, ["w0", "w1", "w2", "w4"]);
  for (const t of ["w5", "w6", "w7", "w8", "w9", "w10", "w11", "w12", "w13", "w14", "w15", "w17"])
    await stub.cancelAdmit(t);
});

// ---------------------------------------------------------------------------------------------------------------------
// Bytes held per slot

const CAP = 32 * MiB;
const out = (): { ok: true; value: Uint8Array } => ({ ok: true, value: Uint8Array.of(1) });
// Ten running frames hold every id of the slot, so the next frames wait in the queue, where their bytes are held.
async function saturate(s: Sess, fake: Fake, tag: string, n = 10) {
  const before = fake.children.length;
  const running = Array.from({ length: n }, (_, i) =>
    s.run(Uint8Array.of(1), bridge(), 1000, "js", { token: tag + "r" + i }),
  );
  for (let i = 0; i < 50 && fake.children.length < before + n; i++) await flush();
  assert.equal(fake.children.length, before + n, "the ids were not all leased");
  return { running, first: before };
}
const bigFrame = () => new Uint8Array(8 * MiB);
const queueBig = (s: Sess, tag: string, n: number) =>
  Array.from({ length: n }, (_, i) =>
    s.run(bigFrame(), bridge(), 1000, "js", { token: tag + "q" + i }),
  );
const endAll = (fake: Fake) => {
  for (const c of fake.children) c.done.resolve(out());
};

test("frames queued past 32 MiB for one slot are refused with nothing run; 32 MiB exactly is held", async () => {
  const { admit, fake } = await rig();
  const s = await admit();
  const { running } = await saturate(s, fake, "a");
  const queued = queueBig(s, "a", 4);
  await settle();
  for (const q of queued)
    assert.equal(await isSettled(q), false, "a frame within the cap did not wait");
  const started = fake.children.length;
  const over = await s.run(Uint8Array.of(1), bridge(), 1000, "js", { token: "over" });
  assert.equal(over.kind, "error");
  assert.equal(over.code, "unavailable");
  assert.match(over.message, /nothing ran/);
  assert.equal(fake.children.length, started, "a refused frame reached a child");
  endAll(fake);
  await Promise.all(running);
  await settle();
  endAll(fake);
  await Promise.all(queued);
});

test("a single frame over 32 MiB is refused with nothing run, and one of exactly 32 MiB is accepted", async () => {
  const { admit, fake } = await rig();
  const s = await admit();
  const over = await s.run(new Uint8Array(CAP + 1), bridge(), 1000, "js", { token: "big" });
  assert.equal(over.kind, "error");
  assert.equal(over.code, "unavailable");
  assert.equal(fake.children.length, 0, "an oversize frame reached a child");
  const edge = s.run(new Uint8Array(CAP), bridge(), 1000, "js", { token: "edge" });
  await settle();
  assert.equal(fake.children.length, 1, "a frame of exactly the cap was refused");
  assert.equal(fake.children[0]?.frame.byteLength, CAP);
  endAll(fake);
  await edge;
});

test("a frame's bytes stop counting once it is handed to a child", async () => {
  const { admit, fake } = await rig();
  const s = await admit();
  const one = await saturate(s, fake, "a");
  const queued = queueBig(s, "a", 4);
  await settle();
  // The ten running frames end; the four big frames start, so none is held by the executor any more.
  for (const c of fake.children.slice(one.first, one.first + 10)) c.done.resolve(out());
  await Promise.all(one.running);
  await settle();
  assert.equal(fake.children.length, 14, "the queued frames did not start");
  // Four ids hold the big frames now; six more running frames fill the slot again.
  await saturate(s, fake, "b", 6);
  const again = queueBig(s, "b", 4);
  await settle();
  for (const q of again)
    assert.equal(
      await isSettled(q),
      false,
      "bytes already handed over still counted against the cap",
    );
  endAll(fake);
  await settle();
  endAll(fake);
  await Promise.all([...queued, ...again]);
});

test("a cancelled queued frame returns its bytes to the slot", async () => {
  const { admit, fake } = await rig();
  const s = await admit();
  await saturate(s, fake, "a");
  const queued = queueBig(s, "a", 4);
  await settle();
  s.cancel("aq2");
  assert.equal((await queued[2])?.code, "unavailable");
  const extra = s.run(bigFrame(), bridge(), 1000, "js", { token: "extra" });
  await settle();
  assert.equal(await isSettled(extra), false, "the cancelled frame's bytes still counted");
  endAll(fake);
  await settle();
  endAll(fake);
  await Promise.all([queued[0], queued[1], queued[3], extra]);
});

test("a released session's queued bytes do not count against the slot's next session", async () => {
  const { admit, fake, stub } = await rig();
  const s1 = await admit();
  const first = await saturate(s1, fake, "a");
  const q1 = queueBig(s1, "a", 4);
  await settle();
  s1.release();
  for (const q of q1) assert.equal((await q).code, "unavailable");
  for (const c of fake.children) c.done.resolve(out());
  await Promise.all(first.running);
  await settle();
  const r = await stub.tryAdmit(A);
  assert.equal(r.status, "admitted", "the slot did not free: " + JSON.stringify(r));
  const s2 = asSession(r.session);
  await saturate(s2, fake, "b");
  const q2 = queueBig(s2, "b", 4);
  await settle();
  for (const q of q2)
    assert.equal(await isSettled(q), false, "bytes of a released session still counted");
  endAll(fake);
  await settle();
  endAll(fake);
  await Promise.all(q2);
});

// ---------------------------------------------------------------------------------------------------------------------
// The L1 retire hook (#336): fake timers, fakes only; the real abortIsolate is never called.

const advance = async (ms: number) => {
  for (let t = 0; t < ms; t += 5) {
    await flush();
    mock.timers.tick(5);
  }
  await flush();
};
const track = (p: Promise<unknown>) => {
  const s = { done: false, ok: false, err: undefined as any };
  p.then(
    () => {
      s.done = true;
      s.ok = true;
    },
    (e) => {
      s.done = true;
      s.err = e;
    },
  );
  return s;
};
async function hook(setup?: (f: Fake) => void) {
  const create = await loadRetire();
  const fake = fakeLoader();
  const retire = create({ loader: fake.loader, code: codeOf });
  const id = "js:b1:acme:L1:0:0";
  const stub = fake.loader.get(id, codeOf("js")); // the isolate the call ran in
  fake.failGet = undefined;
  setup?.(fake);
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  return { fake, retire, id, stub };
}

test("retire resolves once the probe lands on a fresh isolate, not when retire() replies", async () => {
  const { fake, retire, id, stub } = await hook((f) => {
    f.dies = 100;
  });
  const p = track(retire(id, stub));
  await advance(50);
  assert.equal(p.done, false, "it settled before the old isolate ended");
  await advance(250);
  assert.equal(p.ok, true, "no fresh isolate was observed: " + String(p.err));
  assert.ok(fake.retires.length === 1, "retire() was called " + fake.retires.length + " times");
  assert.ok(fake.created.length >= 2, "no isolate was created after the old one ended");
});

test("the probe retries every 25 ms and gives up on nothing before the bound", async () => {
  const { fake, retire, id, stub } = await hook((f) => {
    f.dies = "never";
  });
  const p = track(retire(id, stub));
  await advance(20);
  const early = fake.gets.length;
  assert.ok(early <= 3, "probing is not paced: " + early + " gets in the first 20 ms");
  await advance(480);
  const mid = fake.gets.length;
  assert.ok(mid >= 12 && mid <= 30, "about one get per 25 ms expected, got " + mid + " in 500 ms");
  assert.equal(p.done, false);
  await advance(1400); // 1,900 ms in
  assert.equal(p.done, false, "it settled before 2,000 ms");
  await advance(200);
  assert.equal(p.done, true, "it did not settle by 2,100 ms");
});

test("every limit the hook sets is cpuMs 50, on retire() and on each probe", async () => {
  const { fake, retire, id, stub } = await hook((f) => {
    f.dies = 60;
  });
  const p = track(retire(id, stub));
  await advance(300);
  assert.equal(p.ok, true, String(p.err));
  const mine = fake.entries.slice(1); // the first entry would be the test's own, but it made none
  assert.ok(mine.length >= 2, "expected retire() and at least one probe");
  for (const e of fake.entries) {
    assert.equal(e.name, "Runner");
    assert.equal(e.cpuMs, 50, "an entrypoint for " + e.id + " has cpuMs " + e.cpuMs);
  }
  assert.equal(fake.retires[0]?.cpuMs, 50);
  assert.ok(fake.probes.length >= 1, "no probe ran");
  for (const pr of fake.probes) assert.equal(pr.cpuMs, 50);
});

test("the probe runs an empty frame of kind - with a forwarder that throws on every method", async () => {
  const { fake, retire, id, stub } = await hook((f) => {
    f.dies = 30;
  });
  const p = track(retire(id, stub));
  await advance(300);
  assert.equal(p.ok, true, String(p.err));
  const pr = fake.probes[0];
  assert.ok(pr, "no probe ran");
  assert.equal(pr.frame.byteLength, 0);
  assert.equal(pr.opts.kind, "-");
  assert.equal(pr.id, id, "the probe must land on the retired id");
  for (const m of ["call", "log", "poll"] as const) {
    const r: string = await Promise.resolve()
      .then((): unknown => pr.fwd[m]("compose", "invoke", []))
      .then(
        () => "returned",
        () => "threw",
      );
    assert.equal(r, "threw", "forwarder." + m + " answered: the old isolate could reach a bridge");
  }
});

test("the probe's code is the child's real code, so the fresh isolate it makes serves the next frame", async () => {
  const { fake, retire, id, stub } = await hook((f) => {
    f.dies = 30;
  });
  const p = track(retire(id, stub));
  await advance(300);
  assert.equal(p.ok, true, String(p.err));
  const probeGet = fake.gets.find((g, i) => i > 0 && g.code !== fake.gets[0]?.code);
  assert.ok(
    probeGet,
    "the probe's get passed the caller's own callback, so nothing marks the creation",
  );
  const code = probeGet.code as () => Promise<unknown>;
  assert.deepEqual(await code(), { ...(CODE.js as object), kind: "js" });
});

test("no mark by 2,000 ms rejects, whatever retire() or the child said, and never with the abort text", async () => {
  const variants: [string, (f: Fake) => void][] = [
    ["retire resolves", () => {}],
    ["retire rejects with the abort text", (f) => (f.retireRejects = new Error(ABORT))],
    ["retire rejects with child text", (f) => (f.retireRejects = new Error(SECRET))],
    ["retire returns nothing", (f) => (f.retireReturnsNothing = true)],
    [
      "the probe answers ok with text",
      (f) => (f.probeAnswer = { ok: true, value: Uint8Array.of(1) }),
    ],
    [
      "the probe answers a refusal naming the child",
      (f) => (f.probeAnswer = { ok: false, error: { code: "x", message: SECRET } }),
    ],
  ];
  for (const [label, setup] of variants) {
    mock.timers.reset();
    const { retire, id, stub } = await hook((f) => {
      f.dies = "never";
      setup(f);
    });
    const p = track(retire(id, stub));
    await advance(2150);
    assert.equal(p.done, true, label + ": still pending after the bound");
    assert.equal(p.ok, false, label + ": resolved with no fresh isolate");
    assert.ok(p.err instanceof Error, label + ": rejected with a non-Error");
    assert.notEqual(p.err.message, ABORT, label + ": the abort text would not quarantine the id");
    assert.ok(
      !String(p.err.message).includes(SECRET),
      label + ": child text reached the rejection",
    );
    assert.ok(String(p.err.message).length > 0);
  }
});

test("a throw from the loader or an entrypoint during the probe rejects with no child text", async () => {
  for (const kind of ["failGet", "failEntrypoint"] as const) {
    mock.timers.reset();
    const create = await loadRetire();
    const fake = fakeLoader();
    const retire = create({ loader: fake.loader, code: codeOf });
    const stub = fake.loader.get("js:b1:acme:L1:0:0", codeOf("js"));
    fake.dies = "never";
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const p = track(retire("js:b1:acme:L1:0:0", stub));
    await advance(10);
    fake[kind] = new Error(SECRET);
    await advance(2150);
    assert.equal(p.done, true, kind + ": still pending");
    assert.equal(p.ok, false, kind + ": resolved");
    assert.ok(
      !String(p.err?.message).includes(SECRET),
      kind + ": child text reached the rejection",
    );
    assert.notEqual(p.err?.message, ABORT);
  }
});

// Through defineExecutor with level L1: the hook's verdict decides whether the id is leased again.
async function l1Round(dies: "now" | "never") {
  const { stub, fake } = await rig();
  fake.dies = dies;
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const L1 = { slot: "acme:L1:0", level: "L1", wire: WIRE_VERSION, kind: "js" };
  const first = await stub.tryAdmit(L1);
  assert.equal(first.status, "admitted", JSON.stringify(first));
  const s1 = asSession(first.session);
  const r1 = run(s1, 1);
  await advance(10);
  fake.children[0]?.done.resolve(out());
  await advance(2200);
  assert.equal((await r1).kind, "result");
  s1.release();
  await advance(50);
  const again = await stub.tryAdmit(L1);
  assert.equal(again.status, "admitted", "the slot stayed busy after the retire settled");
  const s2 = asSession(again.session);
  void run(s2, 2);
  await advance(10);
  return { fake, ids: fake.children.map((c) => c.id) };
}

test("under L1 a retired isolate's id is leased again, and an unverified one is quarantined", async () => {
  const ok = await l1Round("now");
  assert.ok(ok.fake.retires.length >= 1, "L1 never retired the isolate");
  assert.equal(ok.ids[0], ok.ids[1], "a verified retire should free the id: " + ok.ids.join(", "));
  mock.timers.reset();
  const bad = await l1Round("never");
  assert.notEqual(bad.ids[0], bad.ids[1], "an unverified retire left the id leasable");
  assert.ok(bad.ids[1]?.endsWith(":1"), bad.ids.join(", "));
});

test("under L2 the hook is never called", async () => {
  const { admit, fake } = await rig();
  const s = await admit(A);
  const r = run(s, 1);
  await settle();
  fake.children[0]?.done.resolve(out());
  await r;
  await settle();
  assert.equal(fake.retires.length, 0, "an L2 call retired its isolate");
});

// ---------------------------------------------------------------------------------------------------------------------
// The hook's bounds on a silent child, timers, kinds, and the executor's own checks

// Counts the timers that are set and neither fired nor cleared. It wraps whatever setTimeout the fake clock installed.
function countTimers() {
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  const live = new Set<unknown>();
  let made = 0;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    made++;
    const h = set(() => {
      live.delete(h);
      fn();
    }, ms);
    live.add(h);
    return h;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((h: any) => {
    live.delete(h);
    clear(h);
  }) as typeof clearTimeout;
  return {
    live: () => live.size,
    made: () => made,
    restore() {
      globalThis.setTimeout = set;
      globalThis.clearTimeout = clear;
    },
  };
}
// Ticks the fake clock in 5 ms steps until the tracked call settles, and stops there.
async function untilDone(p: { done: boolean }, limitMs: number) {
  for (let t = 0; t < limitMs && !p.done; t += 5) {
    await flush();
    mock.timers.tick(5);
  }
  await flush();
}
async function expiryText(setup: (f: Fake) => void) {
  mock.timers.reset();
  const { retire, id, stub } = await hook((f) => {
    f.dies = "never";
    setup(f);
  });
  const p = track(retire(id, stub));
  await advance(2150);
  assert.equal(p.done, true, "still pending after the bound");
  assert.equal(p.ok, false, "resolved with no fresh isolate");
  return String(p.err?.message);
}

test("a retire() that never answers still rejects by 2,000 ms with the fixed text", async () => {
  const baseline = await expiryText(() => {});
  assert.notEqual(baseline, ABORT);
  assert.ok(baseline.length > 0);
  const text = await expiryText((f) => {
    f.retireNeverAnswers = true;
  });
  assert.equal(text, baseline, "the rejection text is not the fixed one");
});

test("a probe run that never answers still rejects by 2,000 ms with the fixed text", async () => {
  const baseline = await expiryText(() => {});
  const text = await expiryText((f) => {
    f.probeNeverAnswers = true;
  });
  assert.equal(text, baseline, "the rejection text is not the fixed one");
  assert.notEqual(text, ABORT);
});

test("no timer is left once retire settles, on success", async () => {
  const { retire, id, stub } = await hook((f) => {
    f.dies = 100;
  });
  const timers = countTimers();
  try {
    const p = track(retire(id, stub));
    await untilDone(p, 1000);
    assert.equal(p.ok, true, String(p.err));
    assert.ok(timers.made() > 0, "the hook set no timer through the clock under test");
    assert.equal(timers.live(), 0, "a timer outlived the settled hook");
  } finally {
    timers.restore();
  }
});

test("no timer is left once retire settles, on expiry", async () => {
  // retire() answers after 10 ms so the probe cycle sits off the bound; the last pause then ends after it.
  const { retire, id, stub } = await hook((f) => {
    f.dies = "never";
    f.retireDelay = 10;
  });
  const timers = countTimers();
  try {
    const p = track(retire(id, stub));
    await untilDone(p, 2200);
    assert.equal(p.done, true);
    assert.equal(p.ok, false);
    assert.ok(timers.made() > 0, "the hook set no timer through the clock under test");
    assert.equal(timers.live(), 0, "a pause timer outlived the settled hook");
  } finally {
    timers.restore();
  }
});

test("a mark set while the probe's run is still pending ends the hook before the bound", async () => {
  const { fake, retire, id, stub } = await hook((f) => {
    f.dies = "now";
    f.probeNeverAnswers = true;
  });
  const p = track(retire(id, stub));
  await advance(300);
  assert.ok(fake.created.length >= 2, "no fresh isolate was created, so the mark was never set");
  assert.equal(p.ok, true, "a marked isolate with a slow run was not accepted: " + String(p.err));
});

test("the probe is made in the retired id's own kind, wr and cc included", async () => {
  for (const kind of ["wr", "cc"]) {
    mock.timers.reset();
    const create = await loadRetire();
    const fake = fakeLoader();
    const retire = create({ loader: fake.loader, code: codeOf });
    const id = kind + ":b1:acme:L1:0:0";
    const stub = fake.loader.get(id, codeOf(kind));
    fake.dies = 30;
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const p = track(retire(id, stub));
    await advance(300);
    assert.equal(p.ok, true, kind + ": " + String(p.err));
    const probeGet = fake.gets.find((g, i) => i > 0 && g.code !== fake.gets[0]?.code);
    assert.ok(probeGet, kind + ": the probe passed no code callback of its own");
    assert.equal(probeGet.id, id);
    assert.deepEqual(await (probeGet.code as () => Promise<unknown>)(), {
      ...(CODE[kind] as object),
      kind,
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The bundle check at the first admit

const REJECTED = "bundle-mismatch-secret-5e1d";
// Fails every kind alike.
function verifier(fail: unknown) {
  const v = {
    calls: [] as unknown[],
    verify: (kind: string) => {
      v.calls.push(kind);
      return Promise.reject(fail);
    },
  };
  return v;
}
// One gate per kind: a check stays pending until the test passes or fails it. Kinds in `open` pass at once.
function kindVerifier(open: string[] = []) {
  const gates = new Map<string, Deferred<void>>();
  const gate = (kind: string) => {
    let g = gates.get(kind);
    if (!g) {
      g = deferred<void>();
      g.promise.catch(() => {});
      gates.set(kind, g);
    }
    return g;
  };
  for (const k of open) gate(k).resolve();
  const v = {
    calls: [] as unknown[],
    verify: (kind: string) => {
      v.calls.push(kind);
      // A call with no kind passes at once, so the test fails on its assertion and not by hanging.
      return typeof kind === "string" ? gate(kind).promise : Promise.resolve();
    },
    pass: (kind: string) => gate(kind).resolve(),
    fail: (kind: string, e: unknown = new Error(REJECTED)) => gate(kind).reject(e),
  };
  return v;
}

test("verify is not called at construction and runs once per kind, at the first admit, awaited before any answer", async () => {
  const v = kindVerifier();
  const { stub } = await rig(undefined, v.verify);
  assert.deepEqual(v.calls, [], "verify ran at construction");
  const first = stub.tryAdmit(A);
  const second = stub.admit({ ...A, ticket: "t1" });
  await settle();
  assert.deepEqual(v.calls, ["js"], "concurrent first admits share one check of their kind");
  assert.equal(await isSettled(first), false, "an admit answered before verify settled");
  v.pass("js");
  assert.equal((await first).status, "admitted");
  // The second waits for the slot, which the first holds; ending its wait is enough here.
  await stub.cancelAdmit("t1");
  assert.equal((await second).status, "unavailable");
  const again = await stub.tryAdmit({ ...A, slot: "other:L2:1" });
  assert.equal(again.status, "unavailable");
  assert.deepEqual(v.calls, ["js"], "verify was called again by a later admit");
});

test("an admit checks the request's kind and no other, and each kind once for the object's life", async () => {
  for (const kind of ["js", "wr", "cc"]) {
    const v = kindVerifier();
    const { stub } = await rig(undefined, v.verify);
    const p = stub.tryAdmit({ ...A, kind });
    await settle();
    assert.deepEqual(v.calls, [kind]);
    assert.equal(await isSettled(p), false, kind + ": admitted before its check settled");
    v.pass(kind);
    const r = await p;
    assert.equal(r.status, "admitted", JSON.stringify(r));
    asSession(r.session).release();

    const other = kind === "cc" ? "js" : "cc";
    v.pass(other);
    for (const k of [other, kind, other]) {
      const n = await stub.tryAdmit({ ...A, kind: k });
      assert.equal(n.status, "admitted", JSON.stringify(n));
      asSession(n.session).release();
    }
    assert.deepEqual(v.calls, [kind, other]);
  }
});

test("a failed verify answers unavailable with a fixed text, on tryAdmit and admit, with no child text", async () => {
  const texts = new Set<string>();
  for (const fail of [new Error(REJECTED), new Error("another reason"), "plain string"]) {
    const v = verifier(fail);
    const { stub } = await rig(undefined, v.verify);
    for (const label of ["tryAdmit", "admit"] as const) {
      const r = await (label === "admit" ? stub.admit({ ...A, ticket: "t" }) : stub.tryAdmit(A));
      // A granted session would hold the slot and park the next admit; free it so a miss fails on its assertion.
      if (r.session) asSession(r.session).release();
      assert.equal(r.status, "unavailable", label + ": " + JSON.stringify(r));
      assert.equal(r.session, undefined, label + " granted a session");
      assert.equal(r.reason, undefined, label + ": a bundle refusal is not a wire mismatch");
      assert.equal(typeof r.message, "string");
      assert.ok(r.message.length > 0);
      assert.ok(!r.message.includes(REJECTED), label + ": the verify error text reached the front");
      assert.notEqual(r.message, ABORT);
      texts.add(r.message);
    }
    assert.deepEqual(v.calls, ["js"]);
  }
  assert.equal(
    texts.size,
    1,
    "the refusal text varies with the verify error: " + [...texts].join(" | "),
  );
});

test("a failed verify fixes neither slot nor level, and is not retried by a later admit", async () => {
  const v = verifier(new Error(REJECTED));
  const { stub, fake } = await rig(undefined, v.verify);
  const first = await stub.tryAdmit(A);
  assert.equal(first.status, "unavailable");
  // Had the slot been fixed by the failed admit, another slot would get the "fixed to another slot" refusal instead.
  const later: Record<string, unknown>[] = [
    A,
    { ...A, slot: "other:L1:1", level: "L1" },
    { ...A, slot: "third:L2:2", ticket: "t" },
  ];
  for (const a of later) {
    const r = await (a.ticket ? stub.admit(a) : stub.tryAdmit(a));
    assert.equal(r.status, "unavailable", JSON.stringify(r));
    assert.equal(
      r.message,
      first.message,
      "a later admit got another refusal: " + JSON.stringify(r),
    );
  }
  assert.deepEqual(v.calls, ["js"], "verify was called again after it failed");
  assert.equal(fake.gets.length, 0, "a refused executor reached the loader");
});

test("a damaged root kind is refused at admit and stays refused, and the other kinds still serve", async () => {
  const v = kindVerifier(["js"]);
  const { stub, fake } = await rig(undefined, v.verify);
  const refused = stub.tryAdmit({ ...A, slot: "no:L1:1", level: "L1", kind: "cc" });
  await settle();
  assert.deepEqual(v.calls, ["cc"]);
  v.fail("cc");
  const first = await refused;
  assert.equal(first.status, "unavailable", JSON.stringify(first));
  assert.match(first.message, /child bundle failed its integrity check/);
  assert.equal(first.reason, undefined);
  assert.ok(!first.message.includes(REJECTED));
  const later = await stub.admit({ ...A, kind: "cc", ticket: "t" });
  assert.equal(later.message, first.message);

  const r = await stub.tryAdmit(A);
  assert.equal(
    r.status,
    "admitted",
    "cc's failure fixed a slot or refused js: " + JSON.stringify(r),
  );
  const s = asSession(r.session);
  const out_ = run(s, 1);
  await settle();
  fake.children[0]?.done.resolve(out());
  assert.equal((await out_).kind, "result");
  assert.deepEqual(v.calls, ["cc", "js"], "the failed check was retried");
});

test("a verify that passes leaves the executor admitting as before", async () => {
  const v = kindVerifier(["js"]);
  const { stub } = await rig(undefined, v.verify);
  const r = await stub.tryAdmit(A);
  assert.equal(r.status, "admitted", JSON.stringify(r));
  assert.deepEqual(v.calls, ["js"]);
});

// The front's side of the same refusal: a start-failed event, and nothing ran.
test("a front over an executor whose verify fails reports unavailable with a start-failed event", async () => {
  const { exec } = await rig(undefined, verifier(new Error(REJECTED)).verify);
  const stub = asStub(exec);
  const { mk, SRC, IN, isErr } = await import("./workerd-front-helpers.ts");
  const { driver, events } = await mk({
    tryAdmit: (_slot: string, arg: unknown) => stub.tryAdmit(arg),
    admit: (_slot: string, arg: unknown) => stub.admit(arg),
  });
  const out = await driver.invoke(SRC, IN, { deadlineMs: 5000 });
  assert.ok(isErr(out, "unavailable"), JSON.stringify(out));
  const e = events.find((x) => x.kind === "start-failed");
  assert.ok(e, "no start-failed event: " + JSON.stringify(events));
  assert.equal(
    (e as { classification?: unknown }).classification,
    "executor-unavailable",
    JSON.stringify(e),
  );
  assert.match(e.untrustedHead ?? "", /child bundle failed its integrity check/);
  assert.equal(e.fix, undefined);
  assert.ok(!JSON.stringify(out).includes(REJECTED), "the verify error text reached the caller");
  assert.ok(!JSON.stringify(events).includes(REJECTED), "the verify error text reached an event");
});

test("a front over an executor that refuses a frame's bundle at run reports unavailable with start-failed", async () => {
  const v = kindVerifier(["js"]);
  v.fail("cc");
  const { exec, fake } = await rig(undefined, v.verify);
  const stub = asStub(exec);
  const { loadFront, FakeRpcTarget, isErr } = await import("./workerd-front-helpers.ts");
  // The tree is admitted as js, so the compile's kind is first checked at its run.
  const asJs = (a: unknown) => ({ ...(a as object), kind: "js" });
  type Seen = { kind: string; dropped?: number; classification?: string; untrustedHead?: string };
  const events: Seen[] = [];
  const driver = (await loadFront())({
    executor: {
      idFromName: (name: string) => ({ name }),
      get: () => ({
        tryAdmit: (a: unknown) => stub.tryAdmit(asJs(a)),
        admit: (a: unknown) => stub.admit(asJs(a)),
        cancelAdmit: stub.cancelAdmit,
      }),
    },
    RpcTarget: FakeRpcTarget,
    waitUntil: () => {},
    uncontained: true,
    budget: false,
    onEvent: (e: Seen) => events.push(e),
  });
  const out = await driver.wasmVerbs.compile(new Uint8Array(8), { recompile: false });
  assert.deepEqual(v.calls, ["js", "cc"]);
  assert.ok(isErr(out, "unavailable"), JSON.stringify(out));
  // The emitter holds a repeat for a second; close() releases it, so a second event shows here.
  await driver.close();
  const seen = events.filter((e) => e.kind === "start-failed");
  assert.equal(seen.length, 1, JSON.stringify(events));
  assert.equal(seen[0]?.dropped, 0);
  assert.equal(seen[0]?.classification, "executor-unavailable");
  assert.match(seen[0]?.untrustedHead ?? "", /child bundle failed its integrity check/);
  assert.ok(!JSON.stringify([out, events]).includes(REJECTED), "the check's error text got out");
  assert.equal(fake.gets.length, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// Frames, tickets, env and names

test("a frame that is not a Uint8Array is refused with nothing run, however it is shaped", async () => {
  const { admit, fake } = await rig();
  const s = await admit();
  const frames: [string, unknown][] = [
    ["undefined", undefined],
    ["null", null],
    ["a string", "abcd"],
    ["an empty object", {}],
    ["an object with a byteLength", { byteLength: 3 }],
    ["an array", [1, 2, 3]],
    ["an ArrayBuffer", new ArrayBuffer(8)],
    ["a Uint16Array", new Uint16Array(4)],
    ["a DataView", new DataView(new ArrayBuffer(4))],
  ];
  for (const [label, frame] of frames) {
    const p = s.run(frame as Uint8Array, bridge(), 1000, "js", { token: "f-" + label });
    // A frame that wrongly runs never ends, so a miss must fail here and not stall the file.
    const r: any = await Promise.race([p, settle().then(() => "pending")]);
    assert.notEqual(r, "pending", label + ": the frame was accepted and left running");
    assert.equal(r.kind, "error", label + ": " + JSON.stringify(r));
    assert.equal(r.code, "unavailable", label);
    assert.match(r.message, /nothing ran/, label);
  }
  await settle();
  assert.equal(fake.children.length, 0, "a malformed frame reached a child");
});

test("a malformed frame is refused at once on a full slot and moves no byte count", async () => {
  const { admit, fake } = await rig();
  const s = await admit();
  const { running } = await saturate(s, fake, "m");
  for (const [i, frame] of [{}, "abc", null, { byteLength: 1 }].entries()) {
    const p = s.run(frame as Uint8Array, bridge(), 1000, "js", { token: "bad" + i });
    await settle();
    assert.equal(await isSettled(p), true, "a malformed frame waited in the queue");
    assert.equal((await p).code, "unavailable");
  }
  // The whole 32 MiB still fits behind the full slot.
  const queued = queueBig(s, "m", 4);
  await settle();
  for (const q of queued) assert.equal(await isSettled(q), false, "a good frame was refused");
  endAll(fake);
  await Promise.all(running);
  await settle();
  endAll(fake);
  await Promise.all(queued);
});

test("an admit with a bad ticket fixes neither the slot nor the level", async () => {
  for (const ticket of [undefined, null, 7, {}, ""]) {
    const { stub } = await rig();
    const bad = await stub.admit({ ...A, ticket });
    assert.equal(bad.status, "unavailable", "ticket " + JSON.stringify(ticket));
    const r = await stub.tryAdmit({ slot: "b:L1:3", level: "L1", wire: WIRE_VERSION, kind: "js" });
    assert.equal(
      r.status,
      "admitted",
      "a refused admit fixed the slot or level, ticket " +
        JSON.stringify(ticket) +
        ": " +
        JSON.stringify(r),
    );
  }
});

test("an env refusal names the fix and nothing of what was bound", async () => {
  const define = await loadDefine();
  class Base {
    constructor(_c: unknown, _e: unknown) {}
  }
  const Cls = define(Base, FakeRpc, { build: "b1", code: (k) => CODE[k] });
  const messages = new Set<string>();
  for (const env of [
    { LOADER: fakeLoader().loader, SECRETS_KV_9c2: {} },
    { OTHER_BINDING_4a1: {} },
    {},
  ]) {
    let message = "";
    try {
      new Cls({}, env);
    } catch (e) {
      message = String((e as Error).message);
    }
    assert.ok(message.length > 0, "the construction did not throw");
    assert.match(message, /LOADER/);
    assert.match(
      message,
      /remove|only|drop|unbind/i,
      "the text does not say what to change: " + message,
    );
    assert.ok(!/SECRETS_KV_9c2|OTHER_BINDING_4a1/.test(message), "the text names a bound key");
    messages.add(message);
  }
  assert.equal(messages.size, 1, "the text varies with the env");
});

test("a slot name of 200 characters is accepted and one of 201 is refused", async () => {
  const ok = await rig();
  assert.equal((await ok.stub.tryAdmit({ ...A, slot: "s".repeat(200) })).status, "admitted");
  const over = await rig();
  const r = await over.stub.tryAdmit({ ...A, slot: "s".repeat(201) });
  assert.equal(r.status, "unavailable", "a 201 character slot name was accepted");
  assert.equal((await over.stub.tryAdmit(A)).status, "admitted", "the refusal fixed the slot");
});

// ---------------------------------------------------------------------------------------------------------------------
// Kill-rate backoff (ADR 0026 section 10; #317). The clock is the mocked Date so the 1,000 ms backoff cannot lapse
// between two assertions; the executor reads Date.now at each use, so the mock has to be on before the first kill.

async function backedOff() {
  mock.timers.enable({ apis: ["Date"], now: 9_000_000 });
  const r = await rig();
  const s = await r.admit(A);
  for (let n = 1; n <= 4; n++) {
    const p = run(s, n);
    await settle();
    const child = r.fake.children[n - 1];
    assert.ok(child, "frame " + n + " never reached the loader");
    child.done.reject(new Error(SECRET));
    const out = await p;
    assert.equal(out.code, "host-error", JSON.stringify(out));
  }
  s.release();
  await settle();
  return r;
}
const FIXED_BACKOFF = (m: unknown) => {
  assert.equal(typeof m, "string");
  assert.ok((m as string).length > 0, "the refusal has no message");
  assert.ok(!(m as string).includes("acme"), "the message names the slot: " + m);
  assert.ok(!/\bL[12]\b/.test(m as string), "the message names a level: " + m);
  assert.ok(!(m as string).includes(SECRET), "the message carries the child's text");
};

test("tryAdmit during a backoff answers unavailable with reason backoff and a fixed message", async () => {
  const { stub } = await backedOff();
  const r = await stub.tryAdmit(A);
  assert.equal(r.status, "unavailable", JSON.stringify(r));
  assert.equal(r.reason, "backoff");
  assert.equal(r.session, undefined);
  FIXED_BACKOFF(r.message);
});

test("admit during a backoff answers unavailable with reason backoff and the same fixed message", async () => {
  const { stub } = await backedOff();
  const pending = Symbol("pending");
  const r = await Promise.race([stub.admit({ ...A, ticket: "tk1" }), settle().then(() => pending)]);
  assert.notEqual(r, pending, "the admit queued or hung instead of refusing");
  assert.equal(r.status, "unavailable", JSON.stringify(r));
  assert.equal(r.reason, "backoff");
  assert.equal(r.session, undefined);
  FIXED_BACKOFF(r.message);
});

test("a wrong wire version is refused as a wire mismatch first, even during a backoff", async () => {
  const { stub } = await backedOff();
  for (const call of [
    () => stub.tryAdmit({ ...A, wire: WIRE_VERSION + 1 }),
    () => stub.admit({ ...A, ticket: "tk2", wire: WIRE_VERSION + 1 }),
  ]) {
    const r = await call();
    assert.equal(r.status, "unavailable");
    assert.equal(r.reason, "wire-mismatch", JSON.stringify(r));
  }
});

test("a refusal that is not a backoff carries no backoff reason", async () => {
  const { stub } = await rig();
  const r = await stub.tryAdmit({ ...A, slot: "" });
  assert.equal(r.status, "unavailable");
  assert.notEqual(r.reason, "backoff", "a bad request was reported as a backoff");
});

test("the slot admits again once the backoff has ended", async () => {
  const { stub } = await backedOff();
  mock.timers.tick(999);
  assert.equal((await stub.tryAdmit(A)).reason, "backoff", "ended early");
  mock.timers.tick(1);
  assert.equal((await stub.tryAdmit(A)).status, "admitted");
});

// ---------------------------------------------------------------------------------------------------------------------
// The check of another kind, before its first frame (#854)

const runAs = (s: Sess, kind: string, token: string, opts: object = {}, frame = Uint8Array.of(1)) =>
  s.run(frame, bridge(), 1000, kind, { token, ...opts });
const diag = { diagnose: true };
const childKinds = (fake: Fake) => fake.children.map((c) => c.id.split(":")[0]);

// A refusal that does not come means the frame reached a child, which would never end here.
async function prompt(p: Promise<unknown>): Promise<any> {
  await settle();
  assert.equal(await isSettled(p), true, "the frame was not refused");
  return p;
}

// A js tree admitted, with its own check done; every later check is the test's to settle.
async function pending(open: string[] = ["js"]) {
  const v = kindVerifier(open);
  const r = await rig(undefined, v.verify);
  const s = await r.admit();
  return { ...r, v, s };
}

test("a frame of a kind not yet checked leases and loads nothing until its check passes", async () => {
  const { v, s, fake } = await pending();
  const a = runAs(s, "cc", "a");
  const b = runAs(s, "cc", "b");
  await settle();
  assert.deepEqual(v.calls, ["js", "cc"], "the two frames must share one check");
  assert.equal(fake.gets.length, 0, "the loader was asked before the check settled");
  assert.equal(await isSettled(a), false);
  v.pass("cc");
  await settle();
  assert.deepEqual(
    fake.children.map((c) => c.id),
    ["cc:b1:acme:L2:0:0", "cc:b1:acme:L2:0:1"],
  );
  endAll(fake);
  assert.deepEqual([(await a).kind, (await b).kind], ["result", "result"]);
});

test("a kind already checked starts with no added turn", async () => {
  const { v, s, fake } = await pending();
  const go = (kind: string, token: string) =>
    s.raw.run(Uint8Array.of(1), bridge(), 1000, kind, { token });
  const first = go("js", "a");
  assert.equal(fake.children.length, 1, "the admitted kind did not start synchronously");
  v.pass("cc");
  const second = go("cc", "b");
  await settle();
  assert.equal(fake.children.length, 2);
  const third = go("cc", "c");
  assert.equal(fake.children.length, 3, "a checked kind did not start synchronously");
  assert.deepEqual(v.calls, ["js", "cc"]);
  endAll(fake);
  await Promise.all([first, second, third]);
});

test("a damaged nested kind is refused at run with reason bundle-refused, diagnostics on or off", async () => {
  const messages = new Set<string>();
  for (const fail of [new Error(REJECTED), "another " + REJECTED]) {
    for (const opts of [{}, diag]) {
      const { v, s, fake } = await pending();
      const p = runAs(s, "cc", "a", opts);
      await settle();
      assert.deepEqual(v.calls, ["js", "cc"]);
      assert.equal(fake.gets.length, 0);
      v.fail("cc", fail);
      const r: any = await p;
      assert.equal(r.kind, "error", JSON.stringify(r));
      assert.equal(r.code, "unavailable");
      assert.equal(r.reason, "bundle-refused", JSON.stringify(r));
      assert.match(r.message, /nothing ran/);
      assert.ok(!JSON.stringify(r).includes(REJECTED), "the check's error text reached the front");
      messages.add(r.message);
      const later: any = await runAs(s, "cc", "b", opts);
      assert.equal(later.reason, "bundle-refused");
      assert.equal(later.message, r.message);
      assert.deepEqual(v.calls, ["js", "cc"], "a failed check was retried");
      assert.equal(fake.gets.length, 0, "a refused bundle reached LOADER.get");
    }
  }
  assert.equal(messages.size, 1, "the text varies: " + [...messages].join(" | "));
});

test("a bundle refusal is no kill and leaves no lease, token or quarantine behind", async () => {
  mock.timers.enable({ apis: ["Date"], now: 9_000_000 });
  const v = kindVerifier(["js"]);
  const { stub, admit, fake } = await rig(undefined, v.verify);
  const L1 = { ...A, slot: "acme:L1:0", level: "L1" };
  const s = await admit(L1);
  v.fail("cc");
  // Past both the kill count that backs a slot off and the quarantine cap.
  for (let i = 0; i < 20; i++) {
    const r = await prompt(runAs(s, "cc", "same-token"));
    assert.equal(r.reason, "bundle-refused", i + ": " + JSON.stringify(r));
  }
  assert.equal(fake.gets.length, 0);
  assert.equal(fake.retires.length, 0, "a refused frame retired an isolate");
  const js = Array.from({ length: 10 }, (_, i) => runAs(s, "js", "j" + i));
  assert.equal(fake.children.length, 10, "a refused frame still holds a place");
  s.release();
  endAll(fake);
  // L1 retires each id before the slot frees.
  await Promise.all(js);
  await settle();
  const again = await stub.tryAdmit(L1);
  assert.notEqual(again.reason, "backoff", "a bundle refusal counted as a kill");
  assert.notEqual(again.status, "unavailable", JSON.stringify(again));
});

test("the slot is free at once after a tree whose only frame was refused", async () => {
  const { v, s, stub } = await pending();
  v.fail("cc");
  assert.equal((await prompt(runAs(s, "cc", "a"))).reason, "bundle-refused");
  s.release();
  assert.equal((await stub.tryAdmit(A)).status, "admitted", "the refused frame kept the slot");
});

test("cancel ends a frame waiting for its check, which never starts", async () => {
  const { v, s, fake } = await pending();
  const p = runAs(s, "cc", "a", diag);
  await settle();
  assert.equal(await isSettled(p), false);
  s.cancel("a");
  assert.equal(await isSettled(p), true, "cancel waited for the check");
  const r: any = await p;
  assert.equal(r.code, "unavailable");
  assert.equal(r.reason, "cancelled");
  v.pass("cc");
  await settle();
  assert.equal(fake.gets.length, 0, "a cancelled frame started");
  void runAs(s, "cc", "a");
  assert.equal(fake.children.length, 1, "the cancelled frame kept its token or place");
});

test("cancelling the head that waits for its check starts the frame behind it at once", async () => {
  const { v, s, fake } = await pending();
  const head = runAs(s, "cc", "head", diag);
  const next = runAs(s, "js", "next");
  await settle();
  assert.equal(fake.children.length, 0, "a later frame overtook the waiting one");
  s.cancel("head");
  await settle();
  assert.deepEqual(v.calls, ["js", "cc"]);
  assert.deepEqual(childKinds(fake), ["js"], "the frame behind waited on a cancelled head's check");
  assert.equal(((await head) as any).reason, "cancelled");
  endAll(fake);
  assert.equal(((await next) as any).kind, "result");
});

test("release or dispose ends a frame waiting for its check and frees the slot", async () => {
  for (const end of ["release", "dispose"] as const) {
    for (const verdict of ["pass", "fail"] as const) {
      const { v, s, fake, stub } = await pending();
      const p = runAs(s, "cc", "a", diag);
      await settle();
      assert.equal(await isSettled(p), false);
      s[end]();
      assert.equal(await isSettled(p), true, end + " waited for the check");
      assert.equal(((await p) as any).reason, "released");
      const next = await stub.tryAdmit(A);
      assert.equal(next.status, "admitted", end + ": " + JSON.stringify(next));
      v[verdict]("cc");
      await settle();
      assert.equal(fake.gets.length, 0, "a released frame started");
    }
  }
});

test("the token of a frame waiting for its check is taken", async () => {
  const { v, s, fake } = await pending();
  const p = runAs(s, "cc", "a");
  for (const kind of ["cc", "js"]) {
    const dup: any = await runAs(s, kind, "a", diag);
    assert.equal(dup.reason, "duplicate-token", kind + ": " + JSON.stringify(dup));
  }
  v.pass("cc");
  await settle();
  assert.equal(fake.children.length, 1);
  endAll(fake);
  await p;
});

test("frames behind one waiting for its check keep their order", async () => {
  for (const verdict of ["pass", "fail"] as const) {
    const { v, s, fake } = await pending();
    const all = ["cc", "js", "wr", "cc"].map((k, i) => runAs(s, k, "t" + i));
    v.pass("wr");
    await settle();
    assert.equal(fake.gets.length, 0, "a later frame overtook the waiting one");
    v[verdict]("cc");
    await settle();
    assert.deepEqual(
      childKinds(fake),
      verdict === "pass" ? ["cc", "js", "wr", "cc"] : ["js", "wr"],
    );
    endAll(fake);
    await Promise.all(all);
  }
});

test("a frame queued on a full slot still waits for its kind's check once an id frees", async () => {
  for (const verdict of ["pass", "fail"] as const) {
    const { v, s, fake } = await pending();
    const { running } = await saturate(s, fake, "s");
    const cc = runAs(s, "cc", "cc");
    const js = runAs(s, "js", "js");
    fake.children[0]?.done.resolve(out());
    await settle();
    assert.equal(fake.children.length, 10, "a frame started past the unchecked head");
    v[verdict]("cc");
    await settle();
    // One id is free: the head takes it, or is refused and the next one does.
    assert.equal(fake.children.length, 11);
    assert.equal(childKinds(fake)[10], verdict === "pass" ? "cc" : "js");
    endAll(fake);
    await settle();
    endAll(fake);
    await Promise.all([...running, cc, js]);
  }
});

test("frames waiting for a check count against the slot's 16 places, shared with waiting admits", async () => {
  const { v, s, fake, stub } = await pending();
  const admits = [0, 1, 2].map((i) => stub.admit({ ...A, ticket: "w" + i }));
  await settle();
  const held = Array.from({ length: 13 }, (_, i) => runAs(s, "cc", "c" + i));
  await settle();
  for (const h of held) assert.equal(await isSettled(h), false);
  const over = runAs(s, "cc", "over", diag);
  assert.equal(await isSettled(over), true, "a frame past the cap waited");
  assert.equal(((await over) as any).reason, "queue-full");
  const late = await stub.admit({ ...A, ticket: "late" });
  assert.equal(late.reason, "queue-full", JSON.stringify(late));
  v.pass("cc");
  await settle();
  assert.equal(fake.children.length, 10);
  endAll(fake);
  await settle();
  endAll(fake);
  await Promise.all(held);
  for (const i of [0, 1, 2]) await stub.cancelAdmit("w" + i);
  await Promise.all(admits);
});

test("bytes of frames waiting for a check count against the 32 MiB cap and come back", async () => {
  for (const how of ["cancel", "fail", "release"] as const) {
    const { v, s, fake, stub } = await pending();
    const held = Array.from({ length: 4 }, (_, i) => runAs(s, "cc", "q" + i, {}, bigFrame()));
    await settle();
    const over = runAs(s, "cc", "over", diag);
    assert.equal(await isSettled(over), true, how + ": the waiting bytes did not count");
    assert.equal(((await over) as any).reason, "byte-cap");
    if (how === "fail") v.fail("cc");
    else if (how === "cancel") for (let i = 0; i < 4; i++) s.cancel("q" + i);
    else s.release();
    await Promise.all(held);
    let next = s;
    if (how === "release") {
      const r = await stub.tryAdmit(A);
      assert.equal(r.status, "admitted");
      next = asSession(r.session);
    }
    // The whole 32 MiB fits behind a full slot again.
    const { running } = await saturate(next, fake, how);
    const queued = queueBig(next, how, 4);
    await settle();
    for (const q of queued) assert.equal(await isSettled(q), false, how + ": bytes still held");
    endAll(fake);
    await settle();
    endAll(fake);
    await Promise.all([...running, ...queued]);
  }
});

test("a slot that backs off while a frame waits for its check starts it not", async () => {
  mock.timers.enable({ apis: ["Date"], now: 9_000_000 });
  const { v, s, fake } = await pending();
  const running = [0, 1, 2, 3].map((i) => runAs(s, "js", "j" + i));
  const p = runAs(s, "cc", "c", diag);
  await settle();
  assert.equal(fake.children.length, 4, "the unchecked frame started");
  for (const c of fake.children) c.done.reject(new Error(SECRET));
  await Promise.all(running);
  v.pass("cc");
  const r: any = await p;
  assert.equal(r.reason, "backing-off", JSON.stringify(r));
  assert.equal(fake.children.length, 4);
});
