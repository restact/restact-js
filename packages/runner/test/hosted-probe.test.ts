// Tests for the hosted probe and the measurement routes of the one-time run (#318, part of #314). Everything runs on fakes:
// no workerd, no real abortIsolate, no real spin or allocation.
//
// MODULE API.
//
//   test/hosted/probe-app.ts   (no cloudflare: and no node: import; no call to .load(), only .get())
//     export const PROBE_IDS: readonly string[];
//       // exactly: w8p:gc:1, w8p:gc:2, w8p:gc:3, w8p:cpu:1, w8p:cpu:2, w8p:mem, w8p:wu, w8p:burst:1 .. w8p:burst:4
//     export const HEAVY_LIMIT = 12;
//     export function createProbe(deps: {
//       loader: { get(id: string, getCode: () => unknown): { getEntrypoint(name: string, o: { limits: { cpuMs: number } }): Child } };
//       storage: { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<void> };  // DO storage
//       code(): unknown;                      // what getCode returns: the child module bundle (probe-main supplies it)
//       now(): number;                        // ms; all timing in the probe reads this, never a platform clock
//       sleep(ms: number): Promise<void>;     // all waiting in the probe goes through this
//     }): Probe;
//     Child (the entrypoint "Probe"): async ping(): number (the module counter, +1 per call, per isolate)
//       | retire(): void (ends the isolate on a later turn through abortIsolate) | spin(ms) | alloc(bytes)
//       | background(ms) (keeps working through waitUntil after it returns) | ticks(): number (background work done so far).
//     Probe.call(id, op, arg?): Promise<unknown>
//       // op is one of "ping" "retire" "spin" "background" "ticks" "alloc"; an id outside PROBE_IDS or any other op rejects
//       // before the loader is touched. Opens loader.get(id, getCode) and getEntrypoint("Probe", { limits: { cpuMs } }) and
//       // returns the child's answer (a child rejection passes through). cpuMs: spin 100, background 200, alloc 5000, and
//       // for ping, retire and ticks a safe integer from 1 to 100. spin, background and alloc are "heavy": a durable count
//       // in deps.storage is raised before the call, and a call while it is already HEAVY_LIMIT rejects with a message that
//       // matches /heavy|limit/i, touching no loader.
//     Probe.g5(): Promise<{ ok: boolean; runs: { id: string; pings: number[]; marked: boolean; restarted: boolean }[]; error?: string }>
//       // runs 3 times, on w8p:gc:1, :2, :3, each: get, ping, get, ping, retire, then get (with a getCode that sets a mark) and
//       // a light call on the stub raced with the mark, as the retire hook does (the platform may run getCode in get() or at
//       // the first call), until the mark is set, 2000 ms of deps.now() pass or 100 tries are spent (sleeping 25 ms between
//       // tries), then ping. Each try is bounded by the time left, so a call that never settles ends the try. pings has the 3
//       // answers (a run that never saw the mark has the first 2 only). restarted: the last ping is 1. ok: all 3 runs are
//       // marked and restarted. Never rejects: a loader failure is { ok: false, error: <string> }.
//     Probe.m3(): Promise<{ spins: Item[]; memory: Item; error?: string }>
//       // spins: spin(3000) on w8p:cpu:1 then w8p:cpu:2; memory: alloc(2 ** 30) on w8p:mem. Item = { id, ended: boolean,
//       // shape: string | null, elapsedMs: number, lateMs: number | null }. ended is true when the child call rejected; shape
//       // is the rejection's message (null when none); elapsedMs is deps.now() across the call; lateMs is elapsedMs minus the
//       // call's cpuMs for a spin that ended and null otherwise. Recorded, never gating; never rejects. error (a string) is
//       // set when a call was refused or the loader failed.
//     Probe.m4(): Promise<{ continued: boolean; ticksAfter: number; error?: string }>
//       // background(5000) on w8p:wu; waits at least 100 ms through deps.sleep after it returns; then ticks() on w8p:wu.
//       // continued is ticksAfter > 0. Never rejects.
//     Probe.burst(): Promise<{ spins: Item[]; error?: string }>
//       // spin(3000) on w8p:burst:1 .. 4 in order, each at cpuMs 100. Never rejects.
//
//   test/hosted/probe-main.ts  (imports cloudflare:workers, so Node cannot load it; shape read from the source)
//     export class W8Probe extends DurableObject, built over createProbe, with a method run(name) for "g5" "m3" "m4" "burst".
//     The child module calls abortIsolate in retire and ctx.waitUntil in background. No default export (the probe has no
//     URL), no call to .load(), no fetch().
//
//   test/hosted/front-app.ts, new routes. createFrontApp deps gain one optional field: component?: Uint8Array (a small wasm
//   component the M2 and M9 routes compile). Same gate as the check routes: POST, W8_GATE, W8_TENANT_ROOT, W8_RUN, W8_UNTIL, the
//   bearer, ?attempt= absent, "1" or "2"; anything else is an empty 404 before createDriver or any binding is touched.
//     POST /w8/measure/<m2|m5|m6a|m6b|m7|m8|m9|m10>      POST /w8/probe/<g5|m3|m4|burst>
//   Answer: 200 with JSON { id, status, message, ms, data }. id is "measure/<name>" or "probe/<name>". status is "recorded"
//   when the measurement ran, "failed" when it threw or its dependency threw (the route never throws and never answers 5xx;
//   the message names no thrown text), and for probe/g5 only "pass" or "fail". data is the measurement's own record.
//   Key: the tenantKey given to createDriver is hmacHex(W8_TENANT_ROOT, "w8/<run>/<id>/<attempt>") with the id "measure/<name>",
//   except that m6a and m6b share the id "measure/m6". No route calls ctx.waitUntil.
//   /w8/probe/<name>: no driver is built and env.EXECUTOR and env.BUDGET are not read. It calls
//     env.W8PROBE.get(env.W8PROBE.idFromName(<one fixed name>)).run(name) and answers data = that result.
//   m2:  driver; compile ×2 (the deps.component bytes), js invoke ×4 (2 with tree.tenant a 16-64 char lowercase hex id, 2
//        without), wasm invoke ×4 (the same split) on the first compile's artifact. data.wallMs = { js: number[4], wr: number[4],
//        cc: number[2] }.
//   m5:  no driver. stub = env.BUDGET.get(env.BUDGET.idFromName(BUDGET_OBJECT_NAME)). Calls in order: lease with needMs
//        3_600_001 (cannot fit: the reply is "spent" with leftMs), lease { needMs: 1000, wantMs: 1000 }, stub.abort() (its
//        rejection is expected and ignored), the first lease again, give({ v: 1, day, ms: 1000 }); every lease has figureMs
//        3_600_000 and v 1. give runs even when abort rejects. data = { leftBefore, leftAfter, survived } with survived
//        true when leftAfter === leftBefore - 1000. A stub is broken once its abort() ran, so the second read and the give
//        use a new stub from ns.get(id) with the same id (idFromName is called once).
//        A failed measure answers status "failed", data null and message "the measure did not run at <step>" when the thrown
//        error carries a step from the closed list read-before, grant, read-after, give-back (m5 sets them: the first
//        lease, the grant, the second read, the give), and "the measure did not run" otherwise. No thrown text and no step
//        outside the list reaches the response. A give that fails after a measured result is a failure at give-back.
//        Step attribution: a first lease that answers null is read-before; a grant that answers null is grant; abort()
//        throwing synchronously is tolerated like a rejected abort. An error that is not a step-carrying one and arises
//        while an answer is read (not a rejected call) names no step: the message is the fixed line. When the read after the
//        abort fails and the give-back fails too, the first cause (read-after) is the one answered. The read after the abort
//        is retried once with another new stub from ns.get(id) when its call rejects; two rejections are read-after. An
//        answer that is present but malformed is not retried.
//   m2 (front): an error a driver factory throws carries its own step only for m5; on m2 the answer is the fixed line
//        "the measure did not run" whatever step the error carries.
//   m6a: driver on slots { anonymous: 1 }; starts one invoke of a fixed hung verb, does not await it, waits until the
//        executor admits that call (or 1500 ms pass), answers data = { started, admitted }, and does not close the driver.
//        m6b: a new driver on the same key and slots; one invoke with deadlineMs of at most 10000, then
//        close. data = { disposed: boolean, code: string | null }: disposed is true when that invoke came back ok (the
//        slot was free, so a's session was disposed at its request end) and false otherwise, code being the error code.
//   m7:  driver; exactly one invoke whose options carry onLog and imports.compose.invoke. data = { order: string[] } where
//        the order lists "log" for each onLog call and "call" for each compose.invoke call, in the order they arrived.
//   m8:  no driver. data = { global: { advanced: boolean; spanMs: number }, handler: { advanced: boolean; spanMs: number } }
//        from the same loop run at module load and in the handler; it reads Date.now() and performance.now() directly,
//        not deps.now.
//   m9:  driver; one compile, then wasm invoke of the looping input (first byte 1) with options.fuel 100000000 and then
//        300000000. data.fuelPerSecond is
//        (3e8 - 1e8) divided by the wall seconds between the two invokes' durations (second minus first).
import assert from "node:assert/strict";
import { timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createCore, memoryStore } from "../../core/src/index.ts";
import { BUDGET_OBJECT_NAME } from "../src/workerd/budget-object.ts";
import {
  type Clock,
  fakeClock,
  fakeLoader,
  HEAVY_OPS,
  heavyEntries,
  type Json,
  type LoaderOpts,
  memStorage,
  stuckClock,
} from "./hosted-probe-helpers.ts";
import { FakeRpcTarget } from "./workerd-front-helpers.ts";

type Ctx = { waitUntil(p: Promise<unknown>): void };
type App = { fetch(req: Request, env: unknown, ctx: Ctx): Promise<Response> };
type Probe = {
  call(id: string, op: string, arg?: unknown): Promise<unknown>;
  g5(): Promise<Json>;
  m3(): Promise<Json>;
  m4(): Promise<Json>;
  burst(): Promise<Json>;
};

const GATE = "w8-gate-" + "0123456789abcdef".repeat(3);
const ROOT = "w8-root-" + "fedcba9876543210".repeat(3);
const ACCOUNT = "9f8e7d6c5b4a39281706f5e4d3c2b1a0";
const RUN = "run1";
const UNTIL = "2026-12-16T00:00:00.000Z";
const NOW = Date.parse(UNTIL) - 3_600_000;

const MEASURES = ["m2", "m5", "m6a", "m6b", "m7", "m8", "m9", "m10"];
const PROBES = ["g5", "m3", "m4", "burst"];
const IDS = [
  "w8p:gc:1",
  "w8p:gc:2",
  "w8p:gc:3",
  "w8p:cpu:1",
  "w8p:cpu:2",
  "w8p:mem",
  "w8p:wu",
  "w8p:burst:1",
  "w8p:burst:2",
  "w8p:burst:3",
  "w8p:burst:4",
];

const j = (x: unknown) => x as Json;
async function hmacHex(key: string, msg: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const keyOf = (id: string, attempt: 1 | 2 = 1) =>
  hmacHex(ROOT, "w8/" + RUN + "/" + id + "/" + attempt);

// ---- loading the modules under test ----
const PROBE_APP = "./hosted/probe-app.ts";
const FRONT_APP = "./hosted/front-app.ts";
async function loadProbeModule() {
  const ns = (await import(PROBE_APP).catch(() => undefined)) as
    | { createProbe?: (d: Json) => Probe; PROBE_IDS?: readonly string[]; HEAVY_LIMIT?: number }
    | undefined;
  assert.equal(
    typeof ns?.createProbe,
    "function",
    "test/hosted/probe-app.ts must export createProbe",
  );
  return ns as Required<NonNullable<typeof ns>>;
}
async function loadApp(): Promise<(d: Json) => App> {
  const ns = (await import(FRONT_APP).catch(() => undefined)) as
    | { createFrontApp?: (d: Json) => App }
    | undefined;
  assert.equal(
    typeof ns?.createFrontApp,
    "function",
    "test/hosted/front-app.ts must export createFrontApp",
  );
  return (ns as { createFrontApp: (d: Json) => App }).createFrontApp;
}

// A probe over the fake loader; the fake clock moves only when the probe sleeps or the fake child works.
async function probeRig(o: LoaderOpts = {}, storage = memStorage(), clock: Clock = fakeClock()) {
  const { createProbe } = await loadProbeModule();
  const l = fakeLoader(clock, o);
  const probe = createProbe({
    loader: l.loader,
    storage,
    code: () => ({ mainModule: "child.js", modules: { "child.js": "" } }),
    now: clock.now,
    sleep: clock.sleep,
  });
  return { probe, l, clock, storage, rec: l.rec };
}
const settle = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    () => undefined,
  );

// ---- module shape ----
test("probe-app.ts imports no platform module and never calls load()", () => {
  const p = new URL("./hosted/probe-app.ts", import.meta.url);
  assert.ok(existsSync(p), "test/hosted/probe-app.ts does not exist");
  const src = readFileSync(p, "utf8");
  assert.equal(/from\s+["'](cloudflare|node):/.test(src), false, "a platform import");
  assert.equal(
    /\.load\s*\(/.test(src),
    false,
    "probe-app.ts calls load(): the probe takes no code from a caller",
  );
});

test("probe-main.ts: W8Probe over createProbe, abortIsolate and waitUntil in the child, no URL, no load()", () => {
  const p = new URL("./hosted/probe-main.ts", import.meta.url);
  assert.ok(existsSync(p), "test/hosted/probe-main.ts does not exist");
  const src = readFileSync(p, "utf8");
  assert.match(src, /from\s+["']cloudflare:workers["']/);
  assert.match(src, /export\s+class\s+W8Probe\s+extends\s+DurableObject\b/);
  assert.match(src, /createProbe/);
  assert.match(src, /abortIsolate/);
  assert.match(src, /waitUntil/);
  // The executor and the probe have no URL: only the front is reachable.
  assert.equal(/export\s+default\b/.test(src), false, "the probe exports a default handler");
  assert.equal(/\bfetch\s*\(/.test(src), false, "the probe calls fetch()");
  assert.equal(/\.load\s*\(/.test(src), false, "the probe calls load()");
});

// ---- the closed id list ----
test("PROBE_IDS is the closed list of eleven ids and HEAVY_LIMIT is 12", async () => {
  const m = await loadProbeModule();
  assert.deepEqual([...m.PROBE_IDS], IDS);
  assert.equal(m.HEAVY_LIMIT, 12);
});

test("every listed id is loaded under its own name, with the entrypoint Probe", async () => {
  const r = await probeRig();
  for (const id of IDS) await r.probe.call(id, "ping");
  assert.deepEqual(r.rec.gets, IDS);
  assert.deepEqual(
    r.rec.entries.map((e) => e.name),
    IDS.map(() => "Probe"),
  );
});

test("an id or an op outside the closed lists is refused with nothing loaded", async () => {
  const r = await probeRig();
  const badIds = [
    "w8p:gc:0",
    "w8p:gc:4",
    "w8p:cpu:3",
    "w8p:burst:5",
    "w8p:mem ",
    "W8P:MEM",
    "w8p:wu/x",
    "js:abc",
    "",
    "../w8p:mem",
  ];
  for (const id of badIds)
    await assert.rejects(
      r.probe.call(id, "ping"),
      () => true,
      "id " + JSON.stringify(id) + " was accepted",
    );
  for (const op of ["eval", "run", "constructor", "toString", "__proto__", "PING", ""])
    await assert.rejects(
      r.probe.call("w8p:mem", op),
      () => true,
      "op " + JSON.stringify(op) + " was accepted",
    );
  assert.equal(r.rec.gets.length, 0, "a refused call reached the loader");
  assert.equal(r.rec.entries.length, 0);
  assert.equal(r.rec.loads, 0);
  assert.equal(r.storage.puts, 0, "a refused call raised the heavy count");
});

// ---- cpuMs on every entrypoint ----
test("every getEntrypoint carries cpuMs: 100 for spins, 200 background, 5000 memory, a small one otherwise", async () => {
  const r = await probeRig();
  const at = async (op: string, id: string, arg?: unknown) => {
    const before = r.rec.entries.length;
    await settle(r.probe.call(id, op, arg));
    assert.equal(
      r.rec.entries.length,
      before + 1,
      op + " made " + (r.rec.entries.length - before) + " entrypoints",
    );
    return r.rec.entries[before]?.cpuMs;
  };
  assert.equal(await at("spin", "w8p:cpu:1", 3000), 100);
  assert.equal(await at("background", "w8p:wu", 5000), 200);
  assert.equal(await at("alloc", "w8p:mem", 2 ** 30), 5000);
  for (const op of ["ping", "retire", "ticks"]) {
    const c = await at(op, "w8p:gc:1");
    assert.ok(
      Number.isSafeInteger(c) && (c as number) >= 1 && (c as number) <= 100,
      op + " cpuMs " + String(c),
    );
  }
});

test("every scenario sets cpuMs on every entrypoint it opens, and calls no load()", async () => {
  const r = await probeRig({ backgroundKeeps: true });
  await r.probe.g5();
  await r.probe.m3();
  await r.probe.m4();
  await r.probe.burst();
  assert.ok(
    r.rec.entries.length > 10,
    "the scenarios opened only " + r.rec.entries.length + " entrypoints",
  );
  for (const e of r.rec.entries)
    assert.ok(
      Number.isSafeInteger(e.cpuMs) && (e.cpuMs as number) >= 1 && (e.cpuMs as number) <= 5000,
      e.id + " cpuMs " + String(e.cpuMs),
    );
  assert.equal(r.rec.loads, 0);
  for (const id of r.rec.gets) assert.ok(IDS.includes(id), "the loader was asked for " + id);
});

// ---- the durable heavy-call count ----
test("the 13th heavy call is refused, light calls do not count, and a refusal opens nothing", async () => {
  const r = await probeRig();
  for (let i = 0; i < 20; i++) await r.probe.call("w8p:gc:1", "ping");
  for (let i = 0; i < 12; i++) await settle(r.probe.call("w8p:cpu:1", "spin", 3000));
  const opened = r.rec.entries.length;
  await assert.rejects(r.probe.call("w8p:cpu:2", "spin", 3000), /heavy|limit/i);
  await assert.rejects(r.probe.call("w8p:mem", "alloc", 2 ** 30), /heavy|limit/i);
  await assert.rejects(r.probe.call("w8p:wu", "background", 5000), /heavy|limit/i);
  assert.equal(r.rec.entries.length, opened, "a refused heavy call opened an entrypoint");
  assert.equal(heavyEntries(r.l).length, 12);
  // A light call is still allowed once the heavy ones are spent.
  assert.equal(await r.probe.call("w8p:gc:1", "ping"), 21);
});

test("the heavy count survives a fresh instance over the same storage, and a failed call still counts", async () => {
  const storage = memStorage();
  const heavy: unknown[] = [];
  for (let n = 0; n < 2; n++) {
    const r = await probeRig({}, storage);
    // The fake spin rejects, as the platform's CPU end does: the count must not depend on the call succeeding.
    for (let i = 0; i < 6; i++) await settle(r.probe.call("w8p:cpu:1", "spin", 3000));
    heavy.push(...heavyEntries(r.l));
  }
  assert.equal(heavy.length, 12);
  const fresh = await probeRig({}, storage);
  await assert.rejects(fresh.probe.call("w8p:cpu:1", "spin", 3000), /heavy|limit/i);
  assert.equal(heavyEntries(fresh.l).length, 0);
  assert.equal(fresh.rec.entries.length, 0, "the refusal came after the loader was touched");
  // A different storage is a different count: the limit is per object, not per process.
  const other = await probeRig({}, memStorage());
  await other.probe.call("w8p:cpu:1", "spin", 3000).catch(() => undefined);
  assert.equal(heavyEntries(other.l).length, 1);
});

test("a full run of the heavy scenarios stays inside the limit, and a spent count turns them into records", async () => {
  const ok = await probeRig({ backgroundKeeps: true });
  const m3 = await ok.probe.m3();
  const m4 = await ok.probe.m4();
  const burst = await ok.probe.burst();
  assert.equal(m3.error, undefined);
  assert.equal(m4.error, undefined);
  assert.equal(burst.error, undefined);
  assert.equal(heavyEntries(ok.l).length, 3 + 1 + 4);

  const storage = memStorage();
  const full = await probeRig({}, storage);
  for (let i = 0; i < 12; i++) await settle(full.probe.call("w8p:cpu:1", "spin", 3000));
  const spent = await probeRig({ backgroundKeeps: true }, storage);
  for (const run of [() => spent.probe.m3(), () => spent.probe.m4(), () => spent.probe.burst()]) {
    const out = await run();
    assert.equal(typeof out.error, "string", "a refused scenario must record why, not throw");
  }
  assert.equal(heavyEntries(spent.l).length, 0);
});

// ---- G5 ----
test("G5: get, ping, get, ping, retire, get until marked, ping; the counter restarts at 1 in 3 of 3 runs", async () => {
  const r = await probeRig();
  const g = await r.probe.g5();
  assert.equal(g.ok, true, JSON.stringify(g));
  const runs = g.runs as Json[];
  assert.deepEqual(
    runs.map((x) => x.id),
    ["w8p:gc:1", "w8p:gc:2", "w8p:gc:3"],
  );
  for (const run of runs) {
    assert.deepEqual(run.pings, [1, 2, 1]);
    assert.equal(run.marked, true);
    assert.equal(run.restarted, true);
  }
  for (const id of ["w8p:gc:1", "w8p:gc:2", "w8p:gc:3"]) {
    // getCode runs only when an isolate is created: once at the start, once after the retire, never on a plain get.
    assert.equal(r.rec.created[id], 2, id + " isolates");
    assert.equal(r.rec.getCodeCalls[id], 2, id + " getCode calls");
    const gets = r.rec.gets.filter((x) => x === id).length;
    assert.ok(
      gets >= 4,
      id + " was asked for " + gets + " times: the get after retire must repeat until marked",
    );
  }
  assert.equal(r.rec.retired, 3, "retire was not called once per run");
  assert.equal(r.rec.loads, 0);
});

test("G5: state that persists after the retire is reported as a failure, not thrown", async () => {
  const r = await probeRig({ persist: true });
  const g = await r.probe.g5();
  assert.equal(g.ok, false);
  const runs = g.runs as Json[];
  assert.equal(runs.length, 3);
  for (const run of runs) {
    assert.deepEqual(run.pings, [1, 2, 3]);
    assert.equal(run.marked, true);
    assert.equal(run.restarted, false);
  }
});

test("G5: an isolate that never ends is a failure after a bounded wait, and a loader failure is recorded", async () => {
  const stuck = await probeRig({ neverEnds: true });
  const g = await stuck.probe.g5();
  assert.equal(g.ok, false);
  for (const run of g.runs as Json[]) {
    assert.equal(run.marked, false);
    assert.equal(run.restarted, false);
  }
  // 2000 ms of the fake clock per run at 25 ms a poll is about 80 gets: a bound, not a spin.
  assert.ok(stuck.rec.gets.length < 600);

  const broken = await probeRig({ throwOnGet: true });
  const b = await broken.probe.g5();
  assert.equal(b.ok, false);
  assert.equal(typeof b.error, "string");
});

// The shipped retire hook calls the stub and races the call with the mark, so the probe must work whether the platform runs
// getCode inside get() or at the first call on the stub.
for (const [label, opts] of [
  ["inside get()", {}],
  ["at the first call on the stub", { getCodeAtCall: true }],
] as const) {
  test("G5 passes 3 of 3 when the platform runs getCode " + label, async () => {
    const r = await probeRig(opts);
    const g = await r.probe.g5();
    assert.equal(g.ok, true, JSON.stringify(g));
    for (const run of g.runs as Json[]) {
      assert.deepEqual(run.pings, [1, 2, 1]);
      assert.equal(run.marked, true);
      assert.equal(run.restarted, true);
    }
    for (const id of ["w8p:gc:1", "w8p:gc:2", "w8p:gc:3"]) {
      assert.equal(r.rec.created[id], 2, id + " isolates");
      assert.equal(r.rec.getCodeCalls[id], 2, id + " getCode calls");
    }
  });
}

test("G5 with getCode at the first call: state that persists is still a failure", async () => {
  const r = await probeRig({ getCodeAtCall: true, persist: true });
  const g = await r.probe.g5();
  assert.equal(g.ok, false);
  for (const run of g.runs as Json[]) {
    assert.deepEqual(run.pings, [1, 2, 3]);
    assert.equal(run.marked, true);
    assert.equal(run.restarted, false);
  }
});

test("G5: the wait for the mark stops after a fixed number of tries when the clock never moves", async () => {
  const r = await probeRig({ neverEnds: true }, memStorage(), stuckClock());
  const g = await r.probe.g5();
  assert.equal(g.error, undefined, "the loop ran until the loader gave up: " + String(g.error));
  assert.equal(g.ok, false);
  for (const id of ["w8p:gc:1", "w8p:gc:2", "w8p:gc:3"]) {
    const gets = r.rec.gets.filter((x) => x === id).length;
    assert.ok(gets <= 110, id + " was asked for " + gets + " times");
  }
});

// A try is bounded by the time left, as the retire hook bounds its own: a call that never settles must not hang G5.
const orHung = <T>(p: Promise<T>, ms = 2000) =>
  Promise.race([
    p,
    new Promise<"HUNG">((r) => {
      setTimeout(() => r("HUNG"), ms).unref();
    }),
  ]);

test("G5: a light call that never settles ends the try at the bound and records a failure", async () => {
  const r = await probeRig({ neverEnds: true, hangAfterRetire: true });
  const g = await orHung(r.probe.g5());
  assert.notEqual(g, "HUNG", "g5 is still waiting on a call that never answers");
  assert.equal((g as Json).ok, false);
  const runs = (g as Json).runs as Json[];
  assert.equal(runs.length, 3);
  for (const run of runs) {
    assert.equal(run.marked, false);
    assert.equal(run.restarted, false);
  }
});

test("G5: a first call on the fresh isolate that never settles still ends the try once getCode has run", async () => {
  const clock = fakeClock();
  const r = await probeRig({ getCodeAtCall: true, freshCallHangs: true }, memStorage(), {
    ...clock,
    // The bound's own timer never fires here, so only the mark can end the try.
    sleep: (ms) => (ms >= 100 ? new Promise<void>(() => {}) : clock.sleep(ms)),
  });
  const g = await orHung(r.probe.g5());
  assert.notEqual(g, "HUNG", "the mark did not end a try whose call hangs");
  assert.equal((g as Json).ok, true, JSON.stringify(g));
  for (const run of (g as Json).runs as Json[]) assert.deepEqual(run.pings, [1, 2, 1]);
});

test("G5: the time bound ends the wait before the try cap does", async () => {
  const clock = fakeClock();
  // Each poll pause costs 16 times its length, so 2000 ms pass in a handful of tries; the 100-try cap is far off.
  const r = await probeRig({ neverEnds: true }, memStorage(), {
    ...clock,
    sleep: (ms) => clock.sleep(ms * 16),
  });
  const g = await r.probe.g5();
  assert.equal(g.ok, false);
  for (const id of ["w8p:gc:1", "w8p:gc:2", "w8p:gc:3"]) {
    const gets = r.rec.gets.filter((x) => x === id).length;
    assert.ok(gets <= 20, id + " was asked for " + gets + " times");
  }
});

// ---- M3, M4 and the burst ----
test("M3: two CPU spins and one memory call are recorded with their end shape and lateness, never gating", async () => {
  const r = await probeRig({ spinTakesMs: 2500 });
  const m = await r.probe.m3();
  assert.equal(m.error, undefined);
  const spins = m.spins as Json[];
  assert.deepEqual(
    spins.map((s) => s.id),
    ["w8p:cpu:1", "w8p:cpu:2"],
  );
  for (const s of spins) {
    assert.equal(s.ended, true);
    assert.match(String(s.shape), /CPU time limit/);
    assert.equal(s.elapsedMs, 2500);
    assert.equal(s.lateMs, 2400, "lateness is the wall time past cpuMs 100");
  }
  const mem = m.memory as Json;
  assert.equal(mem.id, "w8p:mem");
  assert.equal(mem.ended, true);
  assert.match(String(mem.shape), /Memory limit/);
  assert.equal(mem.lateMs, null);
  const ops = r.rec.ops.filter((o) => (HEAVY_OPS as readonly string[]).includes(o.op));
  assert.deepEqual(
    ops.map((o) => [o.id, o.op, o.arg]),
    [
      ["w8p:cpu:1", "spin", 3000],
      ["w8p:cpu:2", "spin", 3000],
      ["w8p:mem", "alloc", 2 ** 30],
    ],
  );
});

test("M3: a call that is not ended is recorded as not ended, and a loader failure is recorded too", async () => {
  const lax = await probeRig({ spinRejects: false, allocRejects: false });
  const m = await lax.probe.m3();
  for (const s of m.spins as Json[]) {
    assert.equal(s.ended, false);
    assert.equal(s.shape, null);
    assert.equal(s.lateMs, null);
  }
  assert.equal(j(m.memory).ended, false);
  const broken = await probeRig({ throwOnGet: true });
  const b = await broken.probe.m3();
  assert.equal(typeof b.error, "string");
});

test("M4: the background loop is asked for on w8p:wu, the probe waits, then asks the same id again", async () => {
  const keeps = await probeRig({ backgroundKeeps: true });
  const a = await keeps.probe.m4();
  assert.equal(a.continued, true);
  assert.ok((a.ticksAfter as number) > 0);
  const ops = keeps.rec.ops;
  const bg = ops.find((o) => o.op === "background");
  const tk = ops.find((o) => o.op === "ticks");
  assert.ok(bg && tk, "m4 must call background and then ticks");
  assert.equal(bg.id, "w8p:wu");
  assert.equal(tk.id, "w8p:wu");
  assert.ok(tk.at - bg.at >= 100, "the probe did not wait before it asked again");

  const stops = await probeRig({ backgroundKeeps: false });
  const b = await stops.probe.m4();
  assert.equal(b.continued, false);
  assert.equal(b.ticksAfter, 0);
});

test("burst: four spins on w8p:burst:1 to 4, in order, each at cpuMs 100", async () => {
  const r = await probeRig();
  const out = await r.probe.burst();
  assert.equal(out.error, undefined);
  assert.deepEqual(
    (out.spins as Json[]).map((s) => s.id),
    ["w8p:burst:1", "w8p:burst:2", "w8p:burst:3", "w8p:burst:4"],
  );
  assert.deepEqual(
    r.rec.entries.map((e) => [e.id, e.cpuMs]),
    IDS.slice(7).map((id) => [id, 100]),
  );
  assert.deepEqual(
    r.rec.ops.map((o) => o.op),
    ["spin", "spin", "spin", "spin"],
  );
});

// ---- the front's measurement and probe routes ----
const guarded = (touched: string[], name: string) =>
  new Proxy(
    {},
    {
      get(_t, k) {
        touched.push(name + "." + String(k));
        return undefined;
      },
      has(_t, k) {
        touched.push(name + "." + String(k));
        return false;
      },
    },
  );
function guardedEnv(over: Json = {}) {
  const touched: string[] = [];
  const env: Json = {
    W8_GATE: GATE,
    W8_TENANT_ROOT: ROOT,
    W8_RUN: RUN,
    W8_UNTIL: UNTIL,
    CF_ACCOUNT_ID: ACCOUNT,
    EXECUTOR: guarded(touched, "EXECUTOR"),
    BUDGET: guarded(touched, "BUDGET"),
    W8PROBE: guarded(touched, "W8PROBE"),
    ...over,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return { env, touched };
}
const plainNs = () => ({ idFromName: (n: string) => ({ n }), get: () => ({}) });

type Opts = {
  invoke?: (src: string, o: Json) => unknown;
  compile?: () => unknown;
  wasmInvoke?: (a: Json, input: Uint8Array) => unknown;
};
function recDriver(o: Opts = {}) {
  const rec = {
    invoke: [] as { src: string; opts: Json }[],
    compile: [] as { bytes: Uint8Array; opts: Json }[],
    wasmInvoke: [] as { artifact: unknown; opts: Json; input: Uint8Array }[],
    close: 0,
  };
  const ok = { ok: true, value: Uint8Array.of(1) };
  const driver = {
    preempts: true,
    asyncImports: true,
    validate: async () => ({ ok: true, value: undefined }),
    invoke: async (src: string, _i: Uint8Array, opts: Json) => {
      rec.invoke.push({ src, opts });
      return o.invoke ? o.invoke(src, opts) : ok;
    },
    wasmVerbs: {
      maxMemoryBytes: 1 << 20,
      compile: async (bytes: Uint8Array, opts: Json) => {
        rec.compile.push({ bytes, opts });
        return o.compile ? o.compile() : { ok: true, value: Uint8Array.of(9, 9) };
      },
      invoke: async (artifact: unknown, input: Uint8Array, opts: Json) => {
        rec.wasmInvoke.push({ artifact, opts, input });
        return o.wasmInvoke ? o.wasmInvoke(opts, input) : ok;
      },
    },
    close: async () => {
      rec.close++;
    },
  };
  return { driver, rec };
}

async function frontRig(
  o: { create?: (opts: Json) => unknown; now?: number; component?: Uint8Array | null } = {},
) {
  const make = await loadApp();
  const created: Json[] = [];
  const waits: unknown[] = [];
  const stub = recDriver();
  const app = make({
    createDriver: (opts: Json) => {
      created.push(opts);
      return o.create ? o.create(opts) : stub.driver;
    },
    RpcTarget: FakeRpcTarget,
    waitUntil: () => {},
    contractChecks: [],
    core: { createCore, memoryStore },
    now: () => o.now ?? NOW,
    timingSafeEqual: (a: ArrayBufferView, b: ArrayBufferView) =>
      nodeTimingSafeEqual(a as Uint8Array, b as Uint8Array),
    ...(o.component === null ? {} : { component: o.component ?? Uint8Array.of(0, 97, 115, 109) }),
  });
  const ctx: Ctx = { waitUntil: (p) => void waits.push(p) };
  const send = async (
    path: string,
    env: unknown,
    init: { method?: string; auth?: string | null } = {},
  ) => {
    const headers: Record<string, string> = {};
    const auth = init.auth === undefined ? "Bearer " + GATE : init.auth;
    if (auth !== null) headers.authorization = auth;
    const res = await app.fetch(
      new Request("https://front.test" + path, { method: init.method ?? "POST", headers }),
      env,
      ctx,
    );
    const text = await res.text();
    const hdrs = JSON.stringify([...res.headers.entries()]);
    return {
      status: res.status,
      text,
      hdrs,
      clock: res.headers.get("x-w8-clock"),
      json: () => JSON.parse(text) as Json,
    };
  };
  return { created, waits, stub, send };
}
const empty404 = (r: { status: number; text: string }, what: string) => {
  assert.equal(r.status, 404, what);
  assert.equal(r.text, "", what + ": a refusal answers an empty body");
};

// A fake W8PROBE namespace; run(name) answers what the test says.
function probeNs(answer: (name: string) => unknown) {
  const calls: { names: string[]; ids: unknown[] } = { names: [], ids: [] };
  return {
    calls,
    ns: {
      idFromName: (n: string) => ({ n }),
      get: (id: unknown) => {
        calls.ids.push(id);
        return {
          run: async (name: string) => {
            calls.names.push(name);
            return answer(name);
          },
        };
      },
    },
  };
}

// One request per route family with its own refusals; the positive control proves the route exists, so a front that
// 404s everything cannot pass.
for (const [family, names] of [
  ["measure", MEASURES],
  ["probe", PROBES],
] as const) {
  test(
    "/w8/" +
      family +
      "/*: every refusal is an empty 404 that touches no binding and builds no driver",
    async () => {
      const r = await frontRig();
      const probe = probeNs(() => ({ ok: true, runs: [] }));
      const mk = (over: Json = {}) => guardedEnv({ W8PROBE: probe.ns, ...over });
      const good = names[0] as string;
      const control = mk({ EXECUTOR: plainNs(), BUDGET: plainNs() });
      const ok = await r.send("/w8/" + family + "/" + good + "?attempt=1", control.env);
      assert.equal(ok.status, 200, "the positive control: " + ok.text);
      r.created.length = 0;
      probe.calls.names.length = 0;
      const cases: [string, string, { method?: string; auth?: string | null }, Json][] = [
        ["no bearer", "/w8/" + family + "/" + good, { auth: null }, {}],
        ["wrong bearer", "/w8/" + family + "/" + good, { auth: "Bearer nope" }, {}],
        ["basic scheme", "/w8/" + family + "/" + good, { auth: "Basic " + GATE }, {}],
        ["GET", "/w8/" + family + "/" + good, { method: "GET" }, {}],
        ["unknown name", "/w8/" + family + "/zzz", {}, {}],
        ["extra segment", "/w8/" + family + "/" + good + "/x", {}, {}],
        ["attempt 3", "/w8/" + family + "/" + good + "?attempt=3", {}, {}],
        ["two attempts", "/w8/" + family + "/" + good + "?attempt=1&attempt=2", {}, {}],
        ["no secret", "/w8/" + family + "/" + good, {}, { W8_GATE: undefined }],
        ["no root", "/w8/" + family + "/" + good, {}, { W8_TENANT_ROOT: undefined }],
        ["no run", "/w8/" + family + "/" + good, {}, { W8_RUN: undefined }],
        ["no expiry", "/w8/" + family + "/" + good, {}, { W8_UNTIL: undefined }],
        ["bad expiry", "/w8/" + family + "/" + good, {}, { W8_UNTIL: "tomorrow" }],
      ];
      for (const [what, path, init, over] of cases) {
        const e = guardedEnv({ W8PROBE: probe.ns, ...over });
        empty404(await r.send(path, e.env, init), what);
        assert.deepEqual(e.touched, [], what + " touched " + e.touched.join(","));
      }
      const late = await frontRig({ now: Date.parse(UNTIL) + 1 });
      const e = mk();
      empty404(await late.send("/w8/" + family + "/" + good, e.env), "past W8_UNTIL");
      assert.deepEqual(e.touched, []);
      assert.equal(late.created.length, 0);
      assert.equal(r.created.length, 0, "a refusal built a driver");
      assert.deepEqual(probe.calls.names, [], "a refusal reached the probe");
      assert.equal(r.waits.length, 0);
    },
  );
}

test("/w8/probe/*: no driver is built, no executor or budget binding is read, and the probe is asked by name", async () => {
  const r = await frontRig();
  for (const name of PROBES) {
    const probe = probeNs(() => ({ ok: true, runs: [], spins: [], continued: true }));
    const e = guardedEnv({ W8PROBE: probe.ns });
    const res = await r.send("/w8/probe/" + name + "?attempt=1", e.env);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(e.touched, [], name + " read " + e.touched.join(","));
    assert.deepEqual(probe.calls.names, [name], "the probe was not asked for " + name);
    assert.equal(probe.calls.ids.length, 1);
    const body = res.json();
    assert.equal(body.id, "probe/" + name);
    assert.ok("data" in body && "ms" in body && "message" in body);
  }
  assert.equal(r.created.length, 0, "a probe route built a driver");
  assert.equal(r.waits.length, 0);
});

test("/w8/probe/g5 answers pass or fail from the probe's ok; the other probes only record", async () => {
  const r = await frontRig();
  const run = async (name: string, answer: () => unknown) => {
    const probe = probeNs(answer);
    const res = await r.send("/w8/probe/" + name, guardedEnv({ W8PROBE: probe.ns }).env);
    assert.equal(res.status, 200, res.text);
    assert.equal(probe.calls.names.length, 1, "the probe was not reached");
    return res.json();
  };
  const pass = await run("g5", () => ({ ok: true, runs: [] }));
  assert.equal(pass.status, "pass");
  const fail = await run("g5", () => ({ ok: false, runs: [{ pings: [1, 2, 3] }] }));
  assert.equal(fail.status, "fail");
  assert.deepEqual(j(fail.data).runs, [{ pings: [1, 2, 3] }]);
  const threw = await run("g5", () => {
    throw new Error("probe down");
  });
  assert.equal(threw.status, "fail", "a G5 that cannot run is a failed gate item");
  for (const name of ["m3", "m4", "burst"]) {
    const rec = await run(name, () => ({ ok: false, error: "refused" }));
    assert.equal(rec.status, "recorded", name);
    const bad = await run(name, () => {
      throw new Error("probe down");
    });
    assert.equal(bad.status, "failed", name + " must record a failure, never throw");
  }
});

test("G5 end to end: a persisted counter in the fake loader reaches the route as a failure", async () => {
  const front = await frontRig();
  for (const [opts, want] of [
    [{}, "pass"],
    [{ persist: true }, "fail"],
  ] as const) {
    const pr = await probeRig(opts);
    const probe = probeNs((name) =>
      (pr.probe as unknown as Record<string, () => unknown>)[name]?.(),
    );
    const res = await front.send("/w8/probe/g5", guardedEnv({ W8PROBE: probe.ns }).env);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json().status, want);
    assert.ok(pr.rec.gets.length > 0, "the probe never ran");
  }
});

test("measure routes: a driver or a budget that throws is recorded as failed, never a 5xx", async () => {
  const bad = (opts: Json) => {
    void opts;
    throw new Error("boom " + GATE + " " + ROOT + " " + ACCOUNT);
  };
  const r = await frontRig({ create: bad });
  const budget = {
    idFromName: () => {
      throw new Error("boom " + GATE + " " + ACCOUNT);
    },
    get: () => ({}),
  };
  for (const name of MEASURES.filter((n) => n !== "m8")) {
    const e = guardedEnv({ EXECUTOR: plainNs(), BUDGET: budget });
    const res = await r.send("/w8/measure/" + name, e.env);
    assert.equal(res.status, 200, name + ": " + res.text);
    assert.equal(res.json().status, "failed", name);
    for (const s of [GATE, ROOT, ACCOUNT])
      assert.equal((res.text + res.hdrs).includes(s), false, name + " carries " + s.slice(0, 8));
  }
});

// M10
test("m10: eight cold first calls, each on a tenant of its own, each followed by a warm call on the same slot", async () => {
  const d = recDriver();
  const r = await frontRig({ create: () => d.driver });
  const res = await r.send(
    "/w8/measure/m10?attempt=1",
    guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env,
  );
  assert.equal(res.status, 200, res.text);
  const body = res.json();
  assert.equal(body.status, "recorded", res.text);
  assert.equal(d.rec.invoke.length, 16);
  const tenants = d.rec.invoke.map((c) => j(c.opts.tree)?.tenant as string);
  assert.equal(new Set(tenants).size, 8, "a round reused a tenant, so its first call was not cold");
  for (const [i, t] of tenants.entries()) {
    assert.match(t, /^[0-9a-f]{16,64}$/);
    assert.equal(t, tenants[i - (i % 2)], "a warm call went to another slot than its cold call");
  }
  const rounds = j(body.data).rounds as Json[];
  assert.equal(rounds.length, 8);
  for (const x of rounds)
    assert.deepEqual(Object.keys(x).sort(), ["cold", "coldMs", "warm", "warmMs"]);
  assert.equal(r.created.length, 1);
  assert.equal(d.rec.close >= 1, true, "the driver was not closed");
});

test("every measure and check route turns the driver's diagnostics on and answers its records in calls", async () => {
  const d = recDriver();
  const r = await frontRig({
    create: (opts: Json) => {
      assert.equal(typeof opts.diagnostics, "function", "the front did not ask for diagnostics");
      (opts.diagnostics as (x: unknown) => void)({ cause: "answered", code: "ok" });
      return d.driver;
    },
  });
  const res = await r.send("/w8/measure/m10", measureEnv());
  assert.deepEqual(res.json().calls, [{ cause: "answered", code: "ok" }]);
});

// M2
test("m2: two compiles, four js and four wasm calls split between anonymous and identified, wall per kind", async () => {
  const d = recDriver();
  const r = await frontRig({ create: () => d.driver });
  const res = await r.send(
    "/w8/measure/m2?attempt=1",
    guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env,
  );
  assert.equal(res.status, 200, res.text);
  const body = res.json();
  assert.equal(body.id, "measure/m2");
  assert.equal(body.status, "recorded", res.text);
  assert.equal(d.rec.compile.length, 2);
  assert.equal(d.rec.invoke.length, 4);
  assert.equal(d.rec.wasmInvoke.length, 4);
  const hex = /^[0-9a-f]{16,64}$/;
  const tenant = (c: { opts: Json }) => j(c.opts.tree)?.tenant;
  const identified = (xs: { opts: Json }[]) =>
    xs.filter((c) => typeof tenant(c) === "string" && hex.test(tenant(c) as string)).length;
  assert.equal(identified(d.rec.invoke), 2, "js: 2 identified calls");
  assert.equal(identified(d.rec.wasmInvoke), 2, "wr: 2 identified calls");
  for (const c of d.rec.compile)
    assert.deepEqual(
      [...c.bytes],
      [0, 97, 115, 109],
      "compile got other bytes than deps.component",
    );
  assert.deepEqual(
    d.rec.wasmInvoke.map((c) => c.artifact),
    d.rec.wasmInvoke.map(() => d.rec.wasmInvoke[0]?.artifact),
  );
  const wall = j(j(body.data).wallMs);
  assert.deepEqual(Object.keys(wall).sort(), ["cc", "js", "wr"]);
  const lens = { js: 4, wr: 4, cc: 2 } as const;
  for (const [k, n] of Object.entries(lens)) {
    const a = wall[k] as number[];
    assert.equal(a.length, n, k);
    for (const x of a) assert.ok(Number.isFinite(x) && x >= 0, k);
  }
  assert.equal(r.created.length, 1);
  assert.equal(r.created[0]?.tenantKey, await keyOf("measure/m2"));
  assert.equal(d.rec.close >= 1, true, "the driver was not closed");
  assert.equal(r.waits.length, 0);
});

// M5
function fakeBudget(o: { forgets?: boolean; abortRejects?: boolean } = {}) {
  const calls: { kind: string; req?: Json }[] = [];
  const names: string[] = [];
  let granted = 0;
  const day = "2026-12-13";
  const stub = {
    async lease(req: Json) {
      calls.push({ kind: "lease", req });
      const left = (req.figureMs as number) - granted;
      if (left < (req.needMs as number))
        return { status: "spent", leftMs: Math.max(0, left), day, endsAt: 0 };
      const g = Math.min(req.wantMs as number, left);
      granted += g;
      return { status: "granted", grantedMs: g, day, endsAt: 0 };
    },
    async give(req: Json) {
      calls.push({ kind: "give", req });
      granted = Math.max(0, granted - (req.ms as number));
      return {};
    },
    async abort() {
      calls.push({ kind: "abort" });
      if (o.forgets) granted = 0;
      if (o.abortRejects) throw new Error("the Durable Object was reset");
    },
  };
  const ns = {
    idFromName: (n: string) => {
      names.push(n);
      return { n };
    },
    get: () => stub,
  };
  return { ns, calls, names, left: () => 3_600_000 - granted };
}

for (const [label, o, survived] of [
  ["the grant survives abort()", {}, true],
  [
    "the grant survives although abort() rejects, as a real abort does",
    { abortRejects: true },
    true,
  ],
  ["a budget that forgets the grant is recorded as not surviving", { forgets: true }, false],
] as const) {
  test("m5: " + label, async () => {
    const b = fakeBudget(o);
    const r = await frontRig();
    const e = guardedEnv({ BUDGET: b.ns, EXECUTOR: plainNs() });
    const res = await r.send("/w8/measure/m5", e.env);
    assert.equal(res.status, 200, res.text);
    const body = res.json();
    assert.equal(body.status, "recorded", res.text);
    assert.deepEqual(b.names, [BUDGET_OBJECT_NAME]);
    assert.deepEqual(
      b.calls.map((c) => c.kind),
      ["lease", "lease", "abort", "lease", "give"],
      "abort must be called, between the grant and the second read",
    );
    for (const c of b.calls.filter((x) => x.kind === "lease")) {
      assert.equal(c.req?.v, 1);
      assert.equal(c.req?.figureMs, 3_600_000);
    }
    assert.ok((b.calls[0]?.req?.needMs as number) > 3_600_000, "the first lease must not fit");
    assert.equal(b.calls[1]?.req?.needMs, 1000);
    assert.equal(b.calls[1]?.req?.wantMs, 1000);
    assert.deepEqual(b.calls[3]?.req, b.calls[0]?.req);
    assert.deepEqual(b.calls[4]?.req, { v: 1, day: "2026-12-13", ms: 1000 });
    const data = j(body.data);
    assert.equal(data.leftBefore, 3_600_000);
    assert.equal(data.survived, survived);
    assert.equal(data.leftAfter, survived ? 3_599_000 : 3_600_000);
    assert.equal(r.created.length, 0, "m5 built a driver");
    assert.deepEqual(e.touched, [], "m5 read " + e.touched.join(","));
  });
}

// A budget whose stubs break for good once abort() ran on them, as a Durable Object stub does on Cloudflare. Every stub
// from get() shares one object state, so a new stub sees what the grant left.
function breakableBudget(
  o: {
    failLease?: number | readonly number[];
    nullLease?: number;
    malformedLease?: number;
    throwingAnswerLease?: number;
    abortSync?: boolean;
    failGive?: boolean;
    deny?: boolean;
    leak?: string;
  } = {},
) {
  const day = "2026-12-13";
  let granted = 0;
  let leases = 0;
  let gets = 0;
  let aborts = 0;
  const calls: string[] = [];
  // The stub, by order of get(), that served each lease.
  const leaseStubs: number[] = [];
  const failing = [o.failLease ?? []].flat();
  const stubFor = () => {
    const me = gets;
    let broken = false;
    const live = () => {
      if (broken) throw new Error("this stub was reset by abort()" + (o.leak ?? ""));
    };
    return {
      async lease(req: Json) {
        live();
        calls.push("lease");
        leases++;
        leaseStubs.push(me);
        if (failing.includes(leases)) throw new Error("lease failed " + (o.leak ?? ""));
        if (leases === o.nullLease) return null;
        if (leases === o.malformedLease) return { status: "weird" };
        if (leases === o.throwingAnswerLease)
          return {
            get status(): never {
              throw new Error("answer unreadable " + (o.leak ?? ""));
            },
          };
        const left = (req.figureMs as number) - granted;
        if (left < (req.needMs as number))
          return { status: "spent", leftMs: Math.max(0, left), day, endsAt: 0 };
        if (o.deny) return { status: "denied", day };
        granted += req.wantMs as number;
        return { status: "granted", grantedMs: req.wantMs, day, endsAt: 0 };
      },
      async give(req: Json) {
        live();
        calls.push("give");
        if (o.failGive) throw new Error("give failed " + (o.leak ?? ""));
        granted = Math.max(0, granted - (req.ms as number));
        return {};
      },
      abort() {
        calls.push("abort");
        aborts++;
        broken = true;
        if (o.abortSync) throw new Error("the Durable Object was reset");
        return Promise.reject(new Error("the Durable Object was reset"));
      },
    };
  };
  const ns = {
    idFromName: (n: string) => ({ n }),
    get: () => {
      gets++;
      return stubFor();
    },
  };
  return {
    ns,
    calls,
    leaseStubs,
    granted: () => granted,
    gets: () => gets,
    aborts: () => aborts,
  };
}

async function sendM5(b: { ns: unknown }) {
  const r = await frontRig();
  const e = guardedEnv({ BUDGET: b.ns, EXECUTOR: plainNs() });
  return r.send("/w8/measure/m5", e.env);
}

test("m5: a stub that rejects every call after abort() is replaced by a new stub for the read and the give-back", async () => {
  const b = breakableBudget();
  const res = await sendM5(b);
  assert.equal(res.status, 200, res.text);
  const body = res.json();
  assert.equal(body.status, "recorded", res.text);
  assert.equal(b.aborts(), 1, "abort() must be called, or this test proves nothing");
  const data = j(body.data);
  assert.equal(data.survived, true);
  assert.equal(data.leftBefore, 3_600_000);
  assert.equal(data.leftAfter, 3_599_000);
  assert.ok(b.gets() >= 2, "the read after the abort reused the broken stub");
  assert.equal(b.granted(), 0, "the give-back did not reach the object");
});

for (const [label, o, step] of [
  ["the first read", { failLease: 1 }, "read-before"],
  ["the grant", { deny: true }, "grant"],
  ["the read after the abort, twice", { failLease: [3, 4] }, "read-after"],
  ["a first lease that answers null", { nullLease: 1 }, "read-before"],
  ["a grant that answers null", { nullLease: 2 }, "grant"],
  ["a read after the abort that answers null", { nullLease: 3 }, "read-after"],
  ["a malformed read after the abort", { malformedLease: 3 }, "read-after"],
  ["the give-back after a measured result", { failGive: true }, "give-back"],
] as const) {
  test(
    "m5: a failure at " + label + " answers the step " + step + " and nothing it threw",
    async () => {
      const secret = " secret-" + ACCOUNT;
      const b = breakableBudget({ ...o, leak: secret });
      const res = await sendM5(b);
      assert.equal(res.status, 200, res.text);
      const body = res.json();
      assert.equal(body.status, "failed", res.text);
      assert.equal(body.message, "the measure did not run at " + step);
      assert.equal(body.data, null);
      assert.equal(res.text.includes(ACCOUNT), false, "a thrown text reached the response");
      assert.equal(res.text.includes("reset"), false, "a thrown text reached the response");
    },
  );
}

test("m5: abort() that throws synchronously is tolerated like a rejected abort", async () => {
  const b = breakableBudget({ abortSync: true });
  const res = await sendM5(b);
  const body = res.json();
  assert.equal(body.status, "recorded", res.text);
  assert.equal(b.aborts(), 1, "abort() must be called, or this test proves nothing");
  assert.equal(j(body.data).survived, true);
  assert.equal(b.calls.at(-1), "give");
  assert.equal(b.granted(), 0, "the give-back did not reach the object");
});

test("m5: a read after the abort that rejects once is retried once on another new stub", async () => {
  const b = breakableBudget({ failLease: 3 });
  const res = await sendM5(b);
  const body = res.json();
  assert.equal(body.status, "recorded", res.text);
  assert.equal(b.aborts(), 1);
  assert.equal(b.leaseStubs.length, 4, "the retry did not lease: " + b.calls.join(","));
  assert.notEqual(b.leaseStubs[3], b.leaseStubs[2], "the retry reused the stub that just failed");
  assert.equal(j(body.data).leftAfter, 3_599_000);
  assert.equal(b.granted(), 0, "the give-back did not reach the object");
});

test("m5: a read after the abort is retried only once", async () => {
  const b = breakableBudget({ failLease: [3, 4, 5] });
  const res = await sendM5(b);
  assert.equal(res.json().message, "the measure did not run at read-after");
  assert.equal(b.leaseStubs.length, 4, "expected exactly one retry: " + b.calls.join(","));
});

test("m5: a malformed answer after the abort is not retried", async () => {
  const b = breakableBudget({ malformedLease: 3 });
  const res = await sendM5(b);
  assert.equal(res.json().message, "the measure did not run at read-after");
  assert.equal(b.leaseStubs.length, 3, "a malformed answer was retried");
});

test("m5: a failed read after the abort is the cause reported when the give-back fails too", async () => {
  const b = breakableBudget({ failLease: [3, 4], failGive: true });
  const res = await sendM5(b);
  const body = res.json();
  assert.equal(body.status, "failed", res.text);
  assert.equal(body.message, "the measure did not run at read-after");
  assert.equal(b.calls.filter((c) => c === "give").length, 1, "the give-back must still be tried");
});

// A throw while the answer is read is not a failed call, so no step is named; the give-back still runs once.
test("m5: an unknown error inside the measured block names no step and the give-back runs once", async () => {
  const secret = " secret-" + ACCOUNT;
  const b = breakableBudget({ throwingAnswerLease: 3, leak: secret });
  const res = await sendM5(b);
  const body = res.json();
  assert.equal(body.status, "failed", res.text);
  assert.equal(body.message, "the measure did not run");
  assert.equal(
    b.calls.filter((c) => c === "give").length,
    1,
    "the give-back must run exactly once",
  );
  assert.equal(b.granted(), 0, "the give-back did not reach the object");
  assert.equal(res.text.includes(ACCOUNT), false, "a thrown text reached the response");
});

// The closed-list check lives in the front: m5 wraps every throw itself, so only m2 lets a driver error through unchanged.
test("m2: a step a driver error carries is never named, and nothing it carries reaches the response", async () => {
  const secret = "secret-" + ACCOUNT;
  let threw = 0;
  const r = await frontRig({
    create: () => {
      threw++;
      throw Object.assign(new Error(secret), { step: "evil-" + ACCOUNT });
    },
  });
  const res = await r.send(
    "/w8/measure/m2",
    guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env,
  );
  assert.equal(threw, 1, "the factory never threw, so the front's catch was not reached");
  const body = res.json();
  assert.equal(body.status, "failed", res.text);
  assert.equal(body.message, "the measure did not run");
  for (const s of ["evil", ACCOUNT, "secret"])
    assert.equal((res.text + res.hdrs).includes(s), false, "the response carries " + s);
});

test("m5: a step an error carries outside the closed list never reaches the response", async () => {
  const hostile = "evil-" + ACCOUNT;
  const ns = {
    idFromName: (n: string) => ({ n }),
    get: () => ({
      async lease() {
        throw Object.assign(new Error(hostile), { step: hostile });
      },
      async give() {},
      async abort() {},
    }),
  };
  const res = await sendM5({ ns });
  const body = res.json();
  assert.equal(body.status, "failed", res.text);
  assert.match(
    String(body.message),
    /^the measure did not run( at (read-before|grant|read-after|give-back))?$/,
  );
  assert.equal(res.text.includes("evil"), false);
  assert.equal(res.text.includes(ACCOUNT), false);
});

test("a measure that throws without a step answers the fixed line", async () => {
  const r = await frontRig({ component: null });
  const res = await r.send("/w8/measure/m2", guardedEnv({ EXECUTOR: plainNs() }).env);
  const body = res.json();
  assert.equal(body.status, "failed", res.text);
  assert.equal(body.message, "the measure did not run");
});

// M6
test("m6a leaves a hung root on a one-slot key and answers without closing; m6b asks the same key", async () => {
  let release: (v: unknown) => void = () => {};
  const hung = new Promise((r) => {
    release = r;
  });
  const a = recDriver({ invoke: () => hung });
  const b = recDriver();
  const drivers = [a, b];
  const r = await frontRig({
    create: () => (drivers.shift() as ReturnType<typeof recDriver>).driver,
  });
  const env = () => guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env;
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ra = await Promise.race([
      r.send("/w8/measure/m6a", env()),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error("m6a waited for its hung root")), 5000);
      }),
    ]);
    clearTimeout(timer);
    assert.equal(ra.status, 200, ra.text);
    assert.equal(ra.json().status, "recorded", ra.text);
    assert.equal(j(ra.json().data).admitted, false, "nothing admitted the hung root");
    assert.equal(a.rec.invoke.length, 1, "m6a did not start the hung call");
    assert.equal(a.rec.close, 0, "m6a closed its driver, which disposes the sessions it measures");

    const rb = await r.send("/w8/measure/m6b", env());
    assert.equal(rb.status, 200, rb.text);
    assert.equal(rb.json().status, "recorded", rb.text);
    assert.equal(j(rb.json().data).disposed, true);
    assert.equal(b.rec.invoke.length, 1);
    assert.ok(
      (j(b.rec.invoke[0]?.opts).deadlineMs as number) <= 10_000,
      "m6b waits more than 10 s for its admit",
    );
    assert.ok(b.rec.close >= 1, "m6b left its driver open");
    const key = await keyOf("measure/m6");
    assert.deepEqual(
      r.created.map((c) => c.tenantKey),
      [key, key],
    );
    for (const c of r.created) assert.deepEqual(j(c.slots), { anonymous: 1 });
  } finally {
    release({ ok: true, value: new Uint8Array() });
  }
});

test("m6a waits for its hung root to be admitted and records that it was", async () => {
  let release: (v: unknown) => void = () => {};
  const hung = new Promise((r) => {
    release = r;
  });
  const admits: string[] = [];
  const r = await frontRig({
    create: (opts) =>
      recDriver({
        invoke: async () => {
          await new Promise<void>((x) => setTimeout(x, 300));
          const ns = opts.executor as { idFromName(n: string): unknown; get(i: unknown): Json };
          const stub = ns.get(ns.idFromName("k")) as { tryAdmit(a: unknown): Promise<unknown> };
          await stub.tryAdmit({});
          admits.push("admitted");
          return hung;
        },
      }).driver,
  });
  const executor = {
    idFromName: (n: string) => ({ n }),
    get: () => ({
      tryAdmit: async () => ({ status: "admitted", session: {} }),
      admit: async () => ({ status: "admitted", session: {} }),
      cancelAdmit: () => {},
    }),
  };
  try {
    const res = await r.send(
      "/w8/measure/m6a",
      guardedEnv({ EXECUTOR: executor, BUDGET: plainNs() }).env,
    );
    assert.equal(res.json().status, "recorded", res.text);
    assert.deepEqual(admits, ["admitted"], "m6a answered before its root was admitted");
    assert.equal(j(res.json().data).admitted, true);
  } finally {
    release({ ok: true, value: new Uint8Array() });
  }
});

test("m6b records that the slot stayed held when its call times out", async () => {
  const b = recDriver({
    invoke: () => ({ ok: false, error: { code: "timeout", message: "admit" } }),
  });
  const r = await frontRig({ create: () => b.driver });
  const res = await r.send(
    "/w8/measure/m6b",
    guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env,
  );
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json().status, "recorded");
  assert.deepEqual({ ...j(res.json().data) }, { disposed: false, code: "timeout" });
});

// M7
for (const [label, order] of [
  ["a verb that logs and then composes", ["log", "call"]],
  ["a verb that composes and then logs", ["call", "log"]],
] as const) {
  test("m7: the order of the front's log and compose callbacks is recorded: " + label, async () => {
    const d = recDriver({
      invoke: async (_s, o) => {
        const log = o.onLog as (e: unknown) => unknown;
        const call = (
          o.imports as { compose: { invoke: (v: string, i: Uint8Array, c: unknown) => unknown } }
        ).compose.invoke;
        for (const step of order) {
          if (step === "log") await log({ level: "info", message: "m7" });
          else await call("v", new Uint8Array(), { remainingMs: 1000 });
        }
        return { ok: true, value: Uint8Array.of(1) };
      },
    });
    const r = await frontRig({ create: () => d.driver });
    const res = await r.send(
      "/w8/measure/m7",
      guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env,
    );
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json().status, "recorded", res.text);
    assert.equal(d.rec.invoke.length, 1, "m7 makes exactly one invoke");
    assert.deepEqual(j(res.json().data).order, order);
    assert.equal(r.created[0]?.tenantKey, await keyOf("measure/m7"));
  });
}

// M8
test("m8: the clock loop runs at global scope and in the handler, and reads no driver", async () => {
  const r = await frontRig();
  const e = guardedEnv();
  const res = await r.send("/w8/measure/m8", e.env);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json().status, "recorded", res.text);
  const data = j(res.json().data);
  for (const where of ["global", "handler"]) {
    const w = j(data[where]);
    assert.equal(typeof w.advanced, "boolean", where);
    assert.ok(Number.isFinite(w.spanMs), where);
  }
  // Node's clock moves while the handler spins, so the loop must really spin and read the platform clock.
  assert.equal(j(data.handler).advanced, true);
  assert.equal(r.created.length, 0);
  assert.deepEqual(e.touched, []);
});

// M9
test("m9: one compile, then wasm runs at fuel 1e8 and 3e8; the rate comes from the gap between them", async () => {
  const sleep = (ms: number) => new Promise<void>((x) => setTimeout(x, ms));
  // 1e8 fuel takes 100 ms and 3e8 takes 300 ms: 2e8 fuel over 200 ms is 1e9 a second.
  // Only the loop byte (1) runs until fuel is spent; the echo byte (0) returns at once, whatever the fuel.
  const d = recDriver({
    wasmInvoke: async (o, input) => {
      if (input[0] === 1) await sleep(((o.fuel as number) / 1e9) * 1000);
      return input[0] === 1
        ? { ok: false, error: { code: "fuel" } }
        : { ok: true, value: Uint8Array.of(1) };
    },
  });
  const r = await frontRig({ create: () => d.driver });
  const res = await r.send(
    "/w8/measure/m9",
    guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env,
  );
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json().status, "recorded", res.text);
  assert.equal(d.rec.compile.length, 1);
  assert.deepEqual(
    d.rec.wasmInvoke.map((c) => c.opts.fuel),
    [1e8, 3e8],
  );
  assert.deepEqual(
    d.rec.wasmInvoke.map((c) => c.input[0]),
    [1, 1],
    "m9 must send the byte that loops until fuel runs out",
  );
  const rate = j(res.json().data).fuelPerSecond as number;
  assert.ok(rate > 4e8 && rate < 2.5e9, "fuelPerSecond " + rate);
  assert.equal(r.created[0]?.tenantKey, await keyOf("measure/m9"));
});

test("m9: two runs that take the same time give no rate", async () => {
  const d = recDriver({ wasmInvoke: async () => ({ ok: true, value: Uint8Array.of(1) }) });
  const r = await frontRig({ create: () => d.driver });
  const res = await r.send(
    "/w8/measure/m9",
    guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env,
  );
  assert.equal(res.json().status, "recorded", res.text);
  const rate = j(res.json().data).fuelPerSecond;
  assert.ok(rate === null || (typeof rate === "number" && rate > 0), "fuelPerSecond " + rate);
});

// G4 covers every driver a handler builds, so the measurement routes that build one carry the header too.
const DRIVER_MEASURES = ["m2", "m6a", "m6b", "m7", "m9", "m10"];
const measureEnv = () => guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env;
for (const name of DRIVER_MEASURES) {
  test("measure/" + name + " answers x-w8-clock: frozen after building a driver", async () => {
    const r = await frontRig();
    const res = await r.send("/w8/measure/" + name, measureEnv());
    assert.equal(res.status, 200, res.text);
    assert.ok(r.created.length >= 1, name + " built no driver");
    assert.equal(res.clock, "frozen");
  });
  test(
    "measure/" + name + " answers x-w8-clock: advanced and fails when a driver sees the clock move",
    async () => {
      const moving = recDriver();
      const r = await frontRig({
        create: () => ({ ...moving.driver, preempts: false, preemptsReason: "the clock advanced" }),
      });
      const res = await r.send("/w8/measure/" + name, measureEnv());
      assert.equal(res.status, 200, res.text);
      assert.equal(res.clock, "advanced");
      assert.equal(res.json().status, "failed");
      assert.match(String(res.json().message), /clock/);
    },
  );
}
for (const name of ["m5", "m8"]) {
  test("measure/" + name + " builds no driver and sets no clock header", async () => {
    const r = await frontRig();
    const res = await r.send("/w8/measure/" + name, measureEnv());
    assert.equal(res.status, 200, res.text);
    assert.equal(res.clock, null);
  });
}

// ---- what must not get out ----
test("no measure or probe response carries the gate secret, the tenant root or the account id", async () => {
  const d = recDriver();
  const r = await frontRig({ create: () => d.driver });
  const b = fakeBudget();
  const probe = probeNs(() => ({ ok: true, runs: [] }));
  const texts: string[] = [];
  for (const name of MEASURES) {
    const e = guardedEnv({ EXECUTOR: plainNs(), BUDGET: b.ns, W8PROBE: probe.ns });
    const res = await r.send("/w8/measure/" + name + "?attempt=2", e.env);
    assert.equal(res.status, 200, name + ": " + res.text);
    texts.push(res.text + res.hdrs);
  }
  for (const name of PROBES) {
    const res = await r.send("/w8/probe/" + name, guardedEnv({ W8PROBE: probe.ns }).env);
    assert.equal(res.status, 200, name + ": " + res.text);
    texts.push(res.text + res.hdrs);
  }
  for (const path of ["/w8/measure/zzz", "/w8/probe/zzz"])
    texts.push(JSON.stringify(await r.send(path, guardedEnv().env, { auth: "Bearer wrong" })));
  assert.equal(texts.length, MEASURES.length + PROBES.length + 2);
  for (const t of texts)
    for (const s of [GATE, ROOT, ACCOUNT])
      assert.equal(t.includes(s), false, "a response carries " + s.slice(0, 8));
  assert.equal(r.waits.length, 0, "a route called waitUntil");
});
