// ADR 0042 section 10, R6 and R9 (ADR 0024 slice 7, task 2): the scheduler's internal forwarding mode and the reason it
// tags on each unavailable it mints. Fake executors and a fake clock, as scheduler-helpers.ts builds them; 7b.08 and 7b.09
// start a worker thread on a real createPool (no child process). The mode is reached through a symbol only
// src/scheduler.ts exports.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WORKER_FAILED } from "../src/dispatch.ts";
import { REFUSED_REASONS } from "../src/external/wire.ts";
import { FORWARD, unavailableReason } from "../src/scheduler.ts";
import { cutRaw } from "../src/stubs.ts";
import type { Outcome } from "./contract.ts";
import { bytes, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";
import { code, FakeClock, fakeFactory, flush, loadScheduler, watch } from "./scheduler-helpers.ts";
import { fixture } from "./wasm-contract.ts";

const PKG = join(fileURLToPath(import.meta.url), "../..");
const MiB = 1024 * 1024;

type Reply = { k: string; [key: string]: unknown };
type Forwarder = (iface: string, fn: string, args: readonly unknown[]) => Promise<Reply>;
type LogLine = { stream: string; level?: string; line: string };
type Forwarding = { forward: Forwarder; rawLog: (l: LogLine) => void; log: boolean };
type Out = Outcome<Uint8Array>;
type Tree = { token: string; tenant: string; nested?: boolean };

const reasonOf = (o: Out | undefined): string | undefined => {
  assert.ok(o && !o.ok, "expected a refusal, got " + JSON.stringify(o));
  return unavailableReason(o.error);
};

const forwarding = (
  forward: Forwarder,
  rawLog: (l: LogLine) => void = () => {},
  log = true,
): Forwarding => ({
  forward,
  rawLog,
  log,
});

type RigOpts = {
  size?: number;
  maxWorkers?: number;
  maxQueue?: number;
  maxQueuedBytes?: number;
  endMode?: "auto" | "manual";
  autoReady?: boolean;
  onLog?: (e: unknown) => void;
  onEvent?: (e: unknown) => void;
};
async function rig(o: RigOpts = {}) {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: o.endMode, autoReady: o.autoReady });
  const { createScheduler } = await loadScheduler();
  const size = o.size ?? 1;
  const opts: Record<string, unknown> = {
    factory: f,
    size,
    maxWorkers: o.maxWorkers ?? size,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onEvent: o.onEvent ?? (() => {}), // a sink, so no event reaches the default console one
  };
  if (o.maxQueue !== undefined) opts.maxQueue = o.maxQueue;
  if (o.maxQueuedBytes !== undefined) opts.maxQueuedBytes = o.maxQueuedBytes;
  if (o.onLog) opts.onLog = o.onLog;
  const s = createScheduler(opts);
  const submit = (extra: Record<string | symbol, unknown> = {}) =>
    watch(
      s.submit({
        kind: "run",
        source: "s",
        input: bytes(""),
        deadlineMs: 60_000,
        ...extra,
      } as never) as Promise<Out>,
    );
  // close() waits for calls in flight, which end at their own deadline.
  const finish = async () => {
    const closing = s.close();
    await clock.advance(120_000);
    await closing;
  };
  return { clock, f, s, submit, finish };
}

// The executor that holds the job now, with the id 1 request of an import the dispatch module accepts.
async function request(
  r: Awaited<ReturnType<typeof rig>>,
  iface = "object",
  fn = "get",
  args: unknown[] = ["k"],
) {
  const e = r.f.busy();
  assert.ok(e, "no executor holds a job");
  e.post({ t: "bridge", id: 1, iface, fn, args });
  await flush();
  return e;
}

test("7b.01 a job with the forwarding field reaches the forwarder with the child's arguments and the reply is passed unchanged", async () => {
  const r = await rig();
  const calls: { iface: string; fn: string; args: unknown[] }[] = [];
  const reply: Reply = { k: "ok", v: new Uint8Array([1, 2]) };
  const fw = forwarding(async (iface, fn, args) => {
    calls.push({ iface, fn, args: [...args] });
    return reply;
  });
  const w = r.submit({ [FORWARD]: fw });
  await flush();
  const e = await request(r);
  assert.deepEqual(calls, [{ iface: "object", fn: "get", args: ["k"] }]);
  assert.equal(e.replies.length, 1);
  assert.equal(e.replies[0]?.r, reply, "the reply was copied or rebuilt");
  e.done();
  await flush();
  assert.equal(code(w.value), "ok");
  await r.finish();
});

test("7b.02 compose reaches the forwarder with exactly the child's arguments, no remainingMs", async () => {
  const r = await rig();
  const seen: unknown[][] = [];
  const fw = forwarding(async (_i, _f, args) => {
    seen.push([...args]);
    return { k: "ok", v: bytes("v") };
  });
  r.submit({ [FORWARD]: fw });
  await flush();
  const e = r.f.busy();
  assert.ok(e);
  e.bridge(1, "compose"); // args: ["verb", Uint8Array(0)]
  await flush();
  assert.equal(seen.length, 1, "the forwarder was not called");
  assert.equal(seen[0]?.length, 2, "an argument was appended to the child's");
  assert.deepEqual(seen[0], ["verb", new Uint8Array(0)]);
  e.done();
  await r.finish();
});

// One scenario, two routes: the child's request is refused with a not-found pair, and the child's done claims that pair.
async function refusalScenario(route: "forward" | "import") {
  const r = await rig();
  const refusal = { code: "not-found", message: "x" };
  const extra: Record<string | symbol, unknown> =
    route === "forward"
      ? { [FORWARD]: forwarding(async () => ({ k: "refuse", ...refusal })) }
      : {
          imports: {
            object: {
              get() {
                throw refusal;
              },
            },
          },
        };
  const w = r.submit(extra);
  await flush();
  const e = await request(r);
  e.done({ ok: false, error: { code: "not-found", message: "x", minted: true } } as never);
  await flush();
  const out = { outcome: w.value, reply: e.replies[0]?.r };
  await r.finish();
  return out;
}
test("7b.03 a forwarded refusal gives the reply and the outcome an import that throws the same pair gives", async () => {
  const viaImport = await refusalScenario("import");
  assert.deepEqual(viaImport.reply, { k: "refuse", code: "not-found", message: "x" });
  const viaForward = await refusalScenario("forward");
  assert.deepEqual(viaForward.reply, viaImport.reply);
  assert.deepEqual(viaForward.outcome, viaImport.outcome);
});

async function failureScenario(
  route: "throw" | "throw-refusal" | "reject" | "reject-refusal" | "import",
) {
  const r = await rig();
  const extra: Record<string | symbol, unknown> =
    route === "import"
      ? {
          imports: {
            object: {
              get() {
                throw new Error("boom");
              },
            },
          },
        }
      : {
          [FORWARD]: forwarding(
            route === "throw"
              ? () => {
                  throw new Error("boom");
                }
              : route === "throw-refusal"
                ? () => {
                    // Thrown synchronously, as a refusal-shaped value: still a host failure.
                    throw { code: "not-found", message: "x" };
                  }
                : route === "reject"
                  ? () => Promise.reject(new Error("boom"))
                  : // A refusal-shaped value from a forwarder is a host failure, never the child's refusal.
                    () => Promise.reject({ code: "not-found", message: "x" }),
          ),
        };
  const w = r.submit(extra);
  await flush();
  const e = await request(r);
  e.done({ ok: false, error: { code: "host-error", message: "m", minted: true } } as never);
  await flush();
  const out = { outcome: w.value, reply: e.replies[0]?.r };
  await r.finish();
  return out;
}
test("7b.04 a forwarder that throws or rejects gives the child host and the outcome an import that throws gives", async () => {
  const base = await failureScenario("import");
  assert.deepEqual(base.reply, { k: "host" });
  for (const route of ["throw", "throw-refusal", "reject", "reject-refusal"] as const) {
    const got = await failureScenario(route);
    assert.deepEqual(got.reply, { k: "host" }, route);
    assert.deepEqual(got.outcome, base.outcome, route);
  }
});

// Lines posted to a job, with a spy on the pool-level and the job-level onLog and on the forwarding's rawLog.
async function logScenario(mode: "forward" | "plain", lines: Record<string, unknown>[]) {
  const poolLog: unknown[] = [];
  const jobLog: unknown[] = [];
  const raw: LogLine[] = [];
  const r = await rig({ onLog: (e) => void poolLog.push(e) });
  const extra: Record<string | symbol, unknown> = { onLog: (e: unknown) => void jobLog.push(e) };
  if (mode === "forward")
    extra[FORWARD] = forwarding(
      async () => ({ k: "host" }),
      (l) => void raw.push(l),
    );
  const w = r.submit(extra);
  await flush();
  const e = r.f.busy();
  assert.ok(e);
  for (const l of lines) e.post({ t: "log", e: l });
  await flush();
  const out = { outcome: w.value, raw, poolLog, jobLog, ended: e.endCalls };
  await r.finish();
  return out;
}
test("7b.05 a forwarded job's log line is cut, counted and handed to rawLog, never to onLog", async () => {
  const line = "x\x07" + "y".repeat(5000);
  const cut = cutRaw(line).line;
  assert.ok(cut.length < line.length, "the line is not over the cap, so the cut proves nothing");
  const got = await logScenario("forward", [{ stream: "log", level: "info", line }]);
  assert.deepEqual(got.raw, [{ stream: "log", level: "info", line: cut }]);
  assert.deepEqual(got.poolLog, []);
  assert.deepEqual(got.jobLog, []);
});

test("7b.05 the 65th line and a bad stream are breaches with and without the mode", async () => {
  const sixtyFive = Array.from({ length: 65 }, (_, i) => ({ stream: "log", line: "l" + i }));
  const badStream = [
    { stream: "log", line: "fine" },
    { stream: "nope", line: "x" },
  ];
  // The lines before the breach reach rawLog; that proves the forwarding route took them.
  for (const [name, lines, handed] of [
    ["65th line", sixtyFive, 64],
    ["bad stream", badStream, 1],
  ] as const) {
    const plain = await logScenario("plain", [...lines]);
    const fwd = await logScenario("forward", [...lines]);
    assert.equal(code(plain.outcome), "host-error", name + " (control)");
    assert.equal(plain.ended, 1, name + " (control): the executor was not ended");
    assert.equal(code(fwd.outcome), "host-error", name);
    assert.equal(fwd.ended, 1, name + ": the executor was not ended");
    assert.deepEqual(fwd.outcome, plain.outcome, name);
    assert.equal(
      fwd.raw.length,
      handed,
      name + ": the lines before the breach were not all handed to rawLog",
    );
    assert.ok(
      fwd.raw.every((l) => l.stream === "log"),
      name,
    );
  }
});

test("7b.06 a nested job's outcome waits for its forwarded compose, as it waits for an import", async () => {
  const r = await rig();
  let open!: () => void;
  const gate = new Promise<void>((res) => (open = res));
  let called = 0;
  const fw = forwarding(async () => {
    called++;
    await gate;
    return { k: "ok", v: bytes("v") };
  });
  const tree: Tree = { token: "token-7b06", tenant: "tenant-7b06", nested: true };
  const w = r.submit({ [FORWARD]: fw, tree, deadlineMs: 10_000 });
  await flush();
  const e = r.f.busy();
  assert.ok(e);
  e.bridge(1, "compose");
  await flush();
  assert.equal(called, 1, "the forwarder was not called");
  await r.clock.advance(10_001);
  assert.equal(w.done, false, "the outcome was delivered while the forwarded compose ran");
  open();
  await flush();
  assert.equal(w.done, true, "the outcome stayed held after the forwarder returned");
  assert.equal(code(w.value), "timeout");
  await r.finish();
});

// 7b.07: the tag at each unavailable the scheduler mints. The tag is read through unavailableReason, never a property.
test("7b.07 closed at submit is tagged closed", async () => {
  const r = await rig();
  await r.finish();
  const w = r.submit();
  await flush();
  assert.equal(code(w.value), "unavailable");
  assert.equal(reasonOf(w.value), "closed");
});

test("7b.07 a queued job refused at close is tagged closed", async () => {
  const r = await rig();
  const a = r.submit({ source: "a" });
  await flush();
  const b = r.submit({ source: "b" });
  await flush();
  assert.equal(b.done, false, "the second job did not wait");
  const closing = r.s.close();
  await flush();
  assert.equal(code(b.value), "unavailable");
  assert.equal(reasonOf(b.value), "closed");
  await r.clock.advance(120_000);
  await closing;
  assert.equal(code(a.value), "timeout");
});

test("7b.07 a full queue is tagged queue-full", async () => {
  const r = await rig({ maxQueue: 1 });
  r.submit({ source: "a" });
  await flush();
  r.submit({ source: "b" });
  await flush();
  const c = r.submit({ source: "c" });
  await flush();
  assert.equal(code(c.value), "unavailable");
  assert.equal(reasonOf(c.value), "queue-full");
  await r.finish();
});

test("7b.07 queued bytes over the ceiling are tagged queue-full", async () => {
  const r = await rig({ maxQueuedBytes: 16 * MiB });
  r.submit({ source: "a" });
  await flush();
  const b = r.submit({ source: "b", bytes: 16 * MiB });
  await flush();
  assert.equal(b.done, false, "the job that fills the byte ceiling was refused");
  const c = r.submit({ source: "c", bytes: 1 });
  await flush();
  assert.equal(code(c.value), "unavailable");
  assert.equal(reasonOf(c.value), "queue-full");
  await r.finish();
});

test("7b.07 the compose stall refusal is tagged queue-full", async () => {
  const r = await rig({ size: 2, maxWorkers: 3 });
  const never = { compose: { invoke: () => new Promise(() => {}) } };
  const T = (tenant: string, nested?: boolean): Tree => ({
    token: "token-stall-" + tenant[0],
    tenant,
    ...(nested ? { nested } : {}),
  });
  const A = "a".repeat(16);
  const B = "b".repeat(16);
  const C = "c".repeat(16);
  const jobs = new Map<string, ReturnType<typeof r.submit>>();
  const go = (name: string, tree: Tree) =>
    jobs.set(name, r.submit({ source: name, tree, imports: never, deadlineMs: 30_000 }));
  for (const [name, tenant] of [
    ["rA", A],
    ["rB", B],
    ["rC", C],
  ] as const)
    go(name, T(tenant));
  await flush();
  for (const name of ["rA", "rB", "rC"]) {
    const e = r.f.execs.find((x) => x.sent.some((j) => (j as { source: string }).source === name));
    assert.ok(e, name + " never reached an executor");
    e.bridge(1, "compose");
  }
  await flush();
  go("cA", T(A, true));
  go("cB", T(B, true));
  go("cC", T(C, true));
  await flush();
  const refused = ["cA", "cB", "cC"].filter((n) => jobs.get(n)?.done);
  assert.equal(refused.length, 1, "exactly one child is refused at once; got " + refused);
  const w = jobs.get(refused[0] as string);
  assert.equal(code(w?.value), "unavailable");
  assert.equal(reasonOf(w?.value), "queue-full");
  await r.finish();
});

test("7b.07 a refusal for the backoff is tagged backoff", async () => {
  const r = await rig();
  r.f.throwOn = () => new Error("no start");
  const first = r.submit({ source: "a" });
  await flush();
  assert.equal(code(first.value), "unavailable");
  assert.equal(
    typeof (first.value as { error: { retryAfterMs?: number } }).error.retryAfterMs,
    "number",
    "the first refusal did not come from the backoff",
  );
  assert.equal(reasonOf(first.value), "backoff");
  const second = r.submit({ source: "b" });
  await flush();
  assert.equal(reasonOf(second.value), "backoff");
  await r.finish();
});

test("7b.07 a start that fails after close began is tagged child-start-failed", async () => {
  // Closed, a failed start does not enter a backoff, so the refusal is the plain start failure.
  const r = await rig({ autoReady: false });
  const w = r.submit({ source: "a" });
  await flush();
  const e = r.f.execs[0];
  assert.ok(e, "no executor started");
  const closing = r.s.close();
  await flush();
  e.crash("exit");
  await flush();
  assert.equal(code(w.value), "unavailable");
  assert.equal(
    "retryAfterMs" in ((w.value as { error: object }).error ?? {}),
    false,
    "the refusal came from the backoff",
  );
  assert.equal(reasonOf(w.value), "child-start-failed");
  await r.clock.advance(120_000);
  await closing;
});

test("7b.07 every slot lost is tagged operator", async () => {
  const r = await rig({ endMode: "manual" });
  const a = r.submit({ deadlineMs: 1000 });
  await flush();
  await r.clock.advance(1000);
  assert.equal(code(a.value), "timeout");
  await r.clock.advance(1000);
  assert.equal(r.s.executors.lost, 1, "the slot was not lost");
  const b = r.submit({ source: "b" });
  await flush();
  assert.equal(code(b.value), "unavailable");
  assert.equal(reasonOf(b.value), "operator");
});

// Question 3, ruled 2026-12-17: a frame composed after its parent ended has its own reason on the wire.
test("7b.07 a frame composed after its parent ended is tagged parent-ended", async () => {
  const r = await rig({ size: 2 });
  const slow = { compose: { invoke: () => new Promise(() => {}) } };
  const tree = (nested: boolean): Tree => ({ token: "token-7b07", tenant: "tenant-7b07", nested });
  const n1 = r.submit({ source: "n1", tree: tree(true), imports: slow, deadlineMs: 10_000 });
  await flush();
  r.f.busy()?.bridge(1, "compose");
  await flush();
  await r.clock.advance(10_001);
  assert.equal(n1.done, false, "the held outcome was delivered, so no import was running");
  const n2 = r.submit({ source: "n2", tree: tree(true) });
  await flush();
  assert.equal(code(n2.value), "unavailable");
  assert.equal(reasonOf(n2.value), "parent-ended");
});

test("7b.07 a queued child ended with its parent is tagged parent-ended", async () => {
  const r = await rig();
  const root = r.submit({
    source: "root",
    tree: { token: "token-7b07b", tenant: "tenant-7b07b" },
    deadlineMs: 5000,
  });
  await flush();
  const child = r.submit({
    source: "child",
    tree: { token: "token-7b07b", tenant: "tenant-7b07b", nested: true },
  });
  await flush();
  assert.equal(child.done, false, "the child did not wait for the slot");
  await r.clock.advance(5000);
  assert.equal(code(root.value), "timeout");
  assert.equal(code(child.value), "unavailable");
  assert.equal(reasonOf(child.value), "parent-ended");
  await r.finish();
});

test("7b.10 parent-ended is a reason of ADR 0042's wire", () => {
  assert.ok((REFUSED_REASONS as readonly string[]).includes("parent-ended"));
});

// 7b.08: no outcome of a public pool changes shape. The tag is read through the module's function only.
test("7b.08 the tag is not a property of the outcome on a real createPool", async () => {
  const shape = (o: Out) => {
    assert.ok(!o.ok);
    assert.deepEqual(Object.keys(o.error).sort(), ["code", "message", "minted"]);
    assert.ok(!JSON.stringify(o).includes("reason"), "the outcome names a reason");
  };
  const closed = await makePool({ size: 1 });
  await closed.close();
  const a = await closed.invoke(verb("return 'x'"), bytes(""), { deadlineMs: 5000 });
  shape(a);

  const p = await makePool({ size: 1, maxQueue: 1 });
  try {
    // A bounded loop holds the one worker; the second call waits, the third finds the queue full.
    const busy = p.invoke(verb("while (true) {}"), bytes(""), { deadlineMs: 1500 });
    await new Promise((res) => setTimeout(res, 300));
    const queued = p.invoke(verb("return 'x'"), bytes(""), { deadlineMs: 20_000 });
    await new Promise((res) => setTimeout(res, 100));
    const full = await p.invoke(verb("return 'x'"), bytes(""), { deadlineMs: 5000 });
    shape(full);
    await busy;
    await queued;
    assert.equal(reasonOf(a), "closed");
    assert.equal(reasonOf(full), "queue-full");
  } finally {
    await p.close();
  }
});

// 7b.09 (R6): the mode cannot be reached from an option, a call field or a polluted prototype.
test("7b.09 an option, a call field and a polluted prototype reach neither forwarder nor raw sink", async () => {
  let forwarded = 0;
  let rawLogged = 0;
  const f = async () => {
    forwarded++;
    return { k: "host" };
  };
  const rawLog = () => {
    rawLogged++;
  };
  const proto = Object.prototype as unknown as Record<string, unknown>;
  const lines: unknown[] = [];
  let got: Out | undefined;
  const sentinel = forwarding(f as never, rawLog);
  const objectGets: unknown[] = [];
  proto.forwarding = sentinel;
  proto.rawLog = rawLog;
  let p: Awaited<ReturnType<typeof makePool>> | undefined;
  try {
    p = await makePool({ size: 1, forwarding: sentinel, __forwarding: sentinel, rawLog } as never);
    const call = {
      deadlineMs: 20_000,
      imports: {
        object: {
          get: (k: string) => {
            objectGets.push(k);
            return { tag: "text", val: "v" };
          },
        },
      },
      onLog: (e: unknown) => void lines.push(e),
      forwarding: sentinel,
      rawLog,
    };
    got = await p.invoke(
      verb("obj.get('k'); console.log('a\\x07b'); return 'ok'"),
      bytes(""),
      call as never,
    );
    await (p as unknown as { validate(s: string, o: unknown): Promise<unknown> }).validate("1", {
      forwarding: sentinel,
      rawLog,
    });
    const v = (
      p as unknown as {
        wasmVerbs: {
          compile(c: Uint8Array, o: unknown): Promise<unknown>;
          invoke(a: Uint8Array, i: Uint8Array, o: unknown): Promise<unknown>;
        };
      }
    ).wasmVerbs;
    await v.compile(fixture("probe"), { recompile: false, forwarding: sentinel, rawLog });
    await v.invoke(fixture("probe"), new Uint8Array([0]), {
      expectedSha256: "0".repeat(64),
      fuel: 1000,
      memoryBytes: 32 * MiB,
      deadlineMs: 5000,
      forwarding: sentinel,
      rawLog,
    });
  } finally {
    delete proto.forwarding;
    delete proto.rawLog;
    await p?.close();
  }
  // The intercept fired: the verb reached the imports it was given and its line reached onLog, escaped.
  assert.ok(got?.ok, "the verb did not run: " + JSON.stringify(got));
  assert.deepEqual(objectGets, ["k"]);
  assert.equal(
    (lines[0] as { line?: string } | undefined)?.line,
    JSON.stringify("a\x07b"),
    "the log line did not arrive escaped",
  );
  assert.equal(forwarded, 0, "a forwarder was reached through an option, field or prototype");
  assert.equal(rawLogged, 0, "a raw sink was reached through an option, field or prototype");
});

const SRC = join(PKG, "src");
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : [],
  );
}
test("7b.09 FORWARD is declared in src/scheduler.ts and named in no entry file", async () => {
  const rel = (f: string) => f.slice(PKG.length + 1);
  const naming = walk(SRC)
    .filter((f) => /\bFORWARD\b/.test(readFileSync(f, "utf8")))
    .map(rel)
    .sort();
  assert.ok(naming.includes("src/scheduler.ts"), "src/scheduler.ts does not name FORWARD");
  // Only the scheduler and the process pool (src/node/process/pool.ts) may name it.
  assert.deepEqual(
    naming.filter((f) => f !== "src/node/process/pool.ts"),
    ["src/scheduler.ts"],
  );
  for (const entry of [
    "src/index.ts",
    "src/node/index.ts",
    "src/contract/index.ts",
    "src/workerd/index.ts",
    "src/workerd/executor-script.ts",
  ]) {
    assert.ok(
      !/\bFORWARD\b/.test(readFileSync(join(PKG, entry), "utf8")),
      entry + " names FORWARD",
    );
  }
  for (const entry of ["../src/index.ts", "../src/node/index.ts", "../src/contract/index.ts"]) {
    const ns = (await import(entry)) as Record<string, unknown>;
    assert.ok(!("FORWARD" in ns) && !("unavailableReason" in ns), entry + " exports an internal");
  }
});

// The child is told to send log lines when the job forwards them, with no onLog anywhere.
test("7b.05 a forwarded job asks its executor for log lines although no onLog is set", async () => {
  const raw: LogLine[] = [];
  const r = await rig();
  const w = r.submit({
    [FORWARD]: forwarding(
      async () => ({ k: "host" }),
      (l) => void raw.push(l),
    ),
  });
  await flush();
  const e = r.f.busy();
  assert.ok(e);
  assert.equal((e.sent[0] as { log?: boolean }).log, true, "the job was sent with log off");
  e.post({ t: "log", e: { stream: "log", line: "hello" } });
  await flush();
  assert.deepEqual(raw, [{ stream: "log", line: "hello" }]);
  e.done();
  await flush();
  assert.equal(code(w.value), "ok");
  await r.finish();
});

// A job cannot carry both a forwarder and imports.
test("7b.11 a job with a forwarder and imports is host-error, starts no executor, also after close", async () => {
  const r = await rig();
  const w = r.submit({ [FORWARD]: forwarding(async () => ({ k: "host" })), imports: {} });
  await flush();
  assert.equal(code(w.value), "host-error");
  assert.equal(r.f.execs.length, 0, "an executor started for a job that was refused");
  await r.finish();
  const late = r.submit({ [FORWARD]: forwarding(async () => ({ k: "host" })), imports: {} });
  await flush();
  assert.equal(code(late.value), "host-error", "after close the refusal changed");
  assert.equal(r.f.execs.length, 0);
});

// The symbol is not in the global registry, so no code can rebuild it with Symbol.for.
test("7b.12 FORWARD is a local symbol, not one of the global registry", () => {
  assert.equal(typeof FORWARD, "symbol");
  assert.equal(Symbol.keyFor(FORWARD), undefined);
  assert.notEqual(FORWARD, Symbol.for(FORWARD.description ?? ""));
});

// The refusal of a wasm verb on a closed pool is tagged too.
test("7b.08 a wasm verb on a closed pool is refused closed, tagged and unchanged in shape", async () => {
  const p = await makePool({ size: 1 });
  await p.close();
  const v = (
    p as unknown as {
      wasmVerbs: {
        compile(c: Uint8Array, o: unknown): Promise<Out>;
        invoke(a: Uint8Array, i: Uint8Array, o: unknown): Promise<Out>;
      };
    }
  ).wasmVerbs;
  const outs = [
    await v.compile(fixture("probe"), { recompile: false }),
    await v.invoke(fixture("probe"), new Uint8Array([0]), {
      expectedSha256: "0".repeat(64),
      fuel: 1000,
      memoryBytes: 32 * MiB,
      deadlineMs: 5000,
    }),
  ];
  for (const o of outs) {
    assert.ok(!o.ok);
    assert.deepEqual(Object.keys(o.error).sort(), ["code", "message", "minted"]);
    assert.equal(reasonOf(o), "closed");
  }
});

// ADR 0042 slice X4b: the forwarding says whether the call has a log sink, so nobody frames lines that nobody reads.
test("X4b1.01 a forwarded job asks its executor for log lines only when its forwarding says so", async () => {
  for (const [log, onLog] of [
    [false, () => {}],
    [true, undefined],
  ] as const) {
    const r = await rig(onLog ? { onLog } : {});
    r.submit({ [FORWARD]: forwarding(async () => ({ k: "host" }), undefined, log) });
    await flush();
    const e = r.f.busy();
    assert.ok(e, "no executor holds the job");
    assert.equal((e.sent[0] as { log: unknown }).log, log, "forwarding.log " + log);
    e.done();
    await r.finish();
  }
});

// A hostile child can send lines it was not asked for; they are still counted, and reach no sink.
test("X4b1.02 a line sent although log is false is counted and checked, and never reaches rawLog", async () => {
  for (const n of [3, 65]) {
    const events: { kind?: string; classification?: string }[] = [];
    let raw = 0;
    const r = await rig({ onEvent: (e) => void events.push(e as (typeof events)[number]) });
    const w = r.submit({
      [FORWARD]: forwarding(
        async () => ({ k: "host" }),
        () => void raw++,
        false,
      ),
    });
    await flush();
    const e = r.f.busy();
    assert.ok(e, "no executor holds the job");
    for (let i = 0; i < n; i++) e.post({ t: "log", e: { stream: "log", line: "l" + i } });
    await flush();
    if (n === 3) {
      e.done({ ok: true, value: bytes("child") });
      await flush();
      assert.deepEqual(w.value, { ok: true, value: bytes("child") });
    }
    assert.equal(raw, 0, n + " lines: rawLog was called");
    const breaches = events.filter((x) => x.kind === "protocol-breach");
    if (n === 65) {
      assert.equal(code(w.value), "host-error");
      assert.deepEqual(
        breaches.map((x) => x.classification),
        ["log-flood"],
      );
    } else assert.deepEqual(breaches, []);
    await r.finish();
  }
  // Unwanted does not mean unchecked: a line that breaks the protocol still ends the child and is reported.
  const events: { kind?: string; classification?: string }[] = [];
  let raw = 0;
  const r = await rig({ onEvent: (e) => void events.push(e as (typeof events)[number]) });
  const w = r.submit({
    [FORWARD]: forwarding(
      async () => ({ k: "host" }),
      () => void raw++,
      false,
    ),
  });
  await flush();
  const e = r.f.busy();
  assert.ok(e, "no executor holds the job");
  e.post({ t: "log", e: { stream: "nope", line: "x" } });
  await flush();
  assert.equal(code(w.value), "host-error", "a bad log field was accepted because log is false");
  assert.deepEqual(
    events.filter((x) => x.kind === "protocol-breach").map((x) => x.classification),
    ["bad-log-field"],
  );
  assert.equal(raw, 0, "rawLog was called for a bad line");
  await r.finish();
});

// A forwarding job's refusals come from the front, so what the host keeps of them is bounded: each distinct pair costs
// 2 * (code.length + message.length) + 320 of 4,194,304.
const HANDED = 4_194_304;
type Pair = { code: string; message: string };
const pair = (length: number, mark = "a"): Pair => ({
  code: "c",
  message: mark + "x".repeat(length - 1),
});
// The message length at which a pair of a one-letter code costs exactly `cost`.
const costing = (cost: number) => (cost - 320) / 2 - 1;

type Handed = Pair | "unsupported";
type Run = { code: string; message: string; minted: boolean };
// One job: each import call is refused with the next pair, then the child's done claims `claim` as minted.
async function claimAfter(
  r: Awaited<ReturnType<typeof rig>>,
  handed: Handed[],
  claim: Pair,
  route: "forward" | "import" = "forward",
): Promise<Run> {
  let at = 0;
  const next = () => handed[at++] as Handed;
  const w = r.submit(
    route === "forward"
      ? {
          [FORWARD]: forwarding(async () => {
            const h = next();
            return h === "unsupported" ? { k: "unsupported" } : { k: "refuse", ...h };
          }),
        }
      : {
          imports: {
            object: {
              get() {
                throw next();
              },
            },
          },
        },
  );
  await flush();
  const e = r.f.busy();
  assert.ok(e, "no executor holds a job");
  const before = e.replies.length;
  // Request ids count up for the executor's whole life.
  for (let i = 0; i < handed.length; i++) {
    e.post({ t: "bridge", id: before + i + 1, iface: "object", fn: "get", args: ["k"] });
    await flush();
  }
  assert.equal(e.replies.length - before, handed.length, "a call was not answered");
  e.done({ ok: false, error: { ...claim, minted: true } } as never);
  await flush();
  const o = w.value;
  assert.ok(o && !o.ok, "no failed outcome");
  return o.error as Run;
}
async function once(handed: Handed[], claim: Pair, route: "forward" | "import" = "forward") {
  const r = await rig();
  const got = await claimAfter(r, handed, claim, route);
  await r.finish();
  return got;
}
// Booleans and lengths only: a diff of a mebibyte string is unreadable.
function assertKept(got: Run, claim: Pair, what: string) {
  assert.equal(got.minted, true, what + ": not minted");
  assert.equal(got.code, claim.code, what);
  assert.ok(got.message === claim.message, what + ": the text was not kept");
}
function assertDropped(got: Run, claim: Pair, what: string) {
  assert.equal(got.minted, false, what + ": the pair was still held");
  assert.equal(got.code, claim.code, what);
  assert.ok(got.message.length <= 4_096, what + ": the text was not cut");
}

const five = ["1", "2", "3", "4", "5"].map((m) => pair(MiB, m));
const lastOfFive = five[4] as Pair;

test("X4b3.41 a forwarding job keeps refusal pairs only up to its budget", async () => {
  const first = five[0] as Pair;
  assertKept(await once(five, first), first, "the first pair");
  assertDropped(await once(five, lastOfFive), lastOfFive, "the last pair");
});

test("X4b3.42 the budget is 4,194,304, counted per pair", async () => {
  const a = pair(costing(HANDED / 2), "a");
  const b = pair(costing(HANDED / 2), "b");
  const small = pair(1, "s");
  assertKept(await once([a, b], b), b, "two pairs that fill the budget exactly");
  assertDropped(await once([a, b, small], small), small, "a pair past a full budget");
  const longer = pair(costing(HANDED / 2) + 1, "b");
  assertDropped(await once([a, longer], longer), longer, "a pair one character too long");
});

test("X4b3.43 only a pair that is recorded costs anything", async () => {
  const a = pair(300_000, "a");
  const b = pair(900_000, "b");
  // Charged each time, 20 copies would pass the budget.
  const repeated = Array.from({ length: 20 }, () => a);
  assertKept(await once([...repeated, b], b), b, "a pair after one repeated 20 times");
  const big = pair(2 * MiB, "g");
  const small = pair(100, "s");
  assertDropped(await once([a, big, small], big), big, "a pair too large for what is left");
  assertKept(await once([a, big, small], small), small, "a pair that still fits after it");
});

test("X4b3.44 the unsupported-feature pair the host records is counted", async () => {
  const claim = { code: "unsupported-feature", message: "object.get is not supplied" };
  const full = pair(costing(HANDED), "f");
  assertKept(await once(["unsupported"], claim), claim, "with room");
  assertDropped(await once([full, "unsupported"], claim), claim, "after a full budget");
  assertDropped(await once(["unsupported", full], full), full, "it takes room of its own");
});

test("X4b3.45 a dropped unavailable pair claimed as minted is the fixed host-error", async () => {
  const claim = { code: "unavailable", message: "later" };
  const got = await once([pair(costing(HANDED), "f"), claim], claim);
  assert.deepEqual(got, { code: "host-error", message: WORKER_FAILED, minted: true });
});

test("X4b3.46 a job without the forwarding field has no budget", async () => {
  assertKept(await once(five, lastOfFive, "import"), lastOfFive, "the last pair");
});

test("X4b3.47 the budget starts again with the executor's next job", async () => {
  const r = await rig();
  const full = pair(costing(HANDED), "f");
  const small = pair(100, "s");
  assertKept(await claimAfter(r, [full], full), full, "the first job");
  assertKept(await claimAfter(r, [small], small), small, "the next job");
  assertDropped(await claimAfter(r, [full, small], small), small, "a later job is bounded too");
  assertKept(
    await claimAfter(r, five, lastOfFive, "import"),
    lastOfFive,
    "a job without it, after",
  );
  assert.equal(r.f.execs.length, 1, "the jobs did not share an executor");
  await r.finish();
});
