// The executor's end reasons for a hosted test run (ADR 0026 section 9; #621, #622). A front that sets opts.diagnose gets the
// category of a child's rejection, the child's wall time and whether this executor first used the id, plus the reason of
// a refusal. Every field is a fixed word or a number: the rejection's own text never leaves the executor. A front
// that does not ask gets the answer it always got.
// biome-ignore-all lint/suspicious/noExplicitAny: the fake child's forwarder and the loader's options are loose on purpose
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyEnd } from "../src/workerd/diagnostics.ts";
import { Executor, type ExecutorOptions, type ExecutorSession } from "../src/workerd/executor.ts";

const SECRET = "tenant-secret-0f3a";
const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
type Deferred = { promise: Promise<unknown>; resolve(v: unknown): void; reject(e: unknown): void };
function deferred(): Deferred {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<unknown>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

async function make() {
  const children: { id: string; frame: Uint8Array; done: Deferred }[] = [];
  const clock = { t: 5_000_000 };
  const loader = {
    get(id: string) {
      return {
        getEntrypoint() {
          return {
            run(frame: Uint8Array) {
              const done = deferred();
              children.push({ id, frame, done });
              return done.promise;
            },
          };
        },
      };
    },
  };
  const executor = new Executor({}, { LOADER: loader }, {
    build: "b1",
    slot: "acme:0",
    code: () => ({}),
    now: () => clock.t,
  } as ExecutorOptions);
  const admit = async (): Promise<ExecutorSession> => {
    const r = await executor.tryAdmit();
    assert.equal(r.status, "admitted");
    return (r as { session: ExecutorSession }).session;
  };
  const bridge = { call: () => "ok", log: () => undefined, poll: (seq: unknown) => ({ seq }) };
  const run = (s: ExecutorSession, n: number, opts: Record<string, unknown> = {}): Promise<any> =>
    s.run(Uint8Array.of(n), bridge as any, 1000, "js", { token: "t" + n, ...opts });
  const end = async (p: Promise<any>, n: number, how: (d: Deferred) => void) => {
    await tick();
    how(children.find((c) => c.frame[0] === n)?.done as Deferred);
    return p;
  };
  return { executor, admit, run, end, clock, children };
}

const cpu = () => Object.assign(new Error("Worker exceeded CPU time limit."), { retryable: false });

test("without diagnose a child's end and a refusal carry no diagnostic field", async () => {
  const { admit, run, end } = await make();
  const s = await admit();
  const killed = await end(run(s, 1), 1, (d) => d.reject(cpu()));
  assert.deepEqual(killed, { kind: "error", code: "host-error", message: "executor child failed" });
  const ok = await end(run(s, 2), 2, (d) => d.resolve("x"));
  assert.deepEqual(ok, { kind: "result", value: "x" });
  const refused = await run(s, 3, { token: 7 });
  assert.equal(refused.kind, "error");
  assert.equal("reason" in refused, false);
});

test("diagnose: a child's rejection is classified by category and its text stays in the executor", async () => {
  const cases: [string, unknown, Record<string, unknown>][] = [
    ["cpu-limit", cpu(), { retryable: false }],
    // The platform's startup text names a CPU limit too; it must not read as an end at the call's own cpuMs.
    ["startup-limit", new Error("Script startup exceeded CPU time limit."), {}],
    ["memory-limit", new Error("Worker exceeded memory limit."), {}],
    ["wall-time", new Error("The Worker's code hung and the request timed out"), {}],
    [
      "exception",
      Object.assign(new TypeError(SECRET), { overloaded: true }),
      { errorName: "TypeError", overloaded: true },
    ],
    ["other", SECRET, {}],
  ];
  for (const [category, err, extra] of cases) {
    const { admit, run, end } = await make();
    const s = await admit();
    const r = await end(run(s, 1, { diagnose: true }), 1, (d) => d.reject(err));
    assert.equal(r.code, "host-error");
    assert.equal(r.message, "executor child failed");
    assert.equal(r.end.category, category);
    assert.equal(typeof r.end.detail, "string");
    for (const [k, v] of Object.entries(extra)) assert.equal(r.end[k], v, category + " " + k);
    assert.ok(
      !JSON.stringify(r).includes(SECRET),
      category + ": the error's text reached the answer",
    );
    assert.ok(
      !/worker exceeded|script startup/i.test(JSON.stringify(r)),
      category + ": the platform's text was copied",
    );
  }
});

test("diagnose: the child's wall time is the executor's clock, and the first use of an id is cold", async () => {
  const { admit, run, end, clock } = await make();
  const s = await admit();
  const a = run(s, 1, { diagnose: true });
  await tick();
  clock.t += 1750;
  const first = await end(a, 1, (d) => d.resolve("x"));
  assert.deepEqual(first.child, { wallMs: 1750, cold: true });
  const second = await end(run(s, 2, { diagnose: true }), 2, (d) => d.resolve("x"));
  assert.deepEqual(second.child, { wallMs: 0, cold: false });
  const killed = await end(run(s, 3, { diagnose: true }), 3, (d) => d.reject(cpu()));
  assert.equal(killed.child.cold, false);
});

test("diagnose: the front's own opts reach the child without the token or the flag", async () => {
  const seen: unknown[] = [];
  const loader = {
    get() {
      return {
        getEntrypoint() {
          return {
            run(_f: unknown, _w: unknown, opts: unknown) {
              seen.push(opts);
              return Promise.resolve("x");
            },
          };
        },
      };
    },
  };
  const ex = new Executor({}, { LOADER: loader }, {
    build: "b",
    slot: "s",
    code: () => ({}),
  } as ExecutorOptions);
  const s = (await ex.tryAdmit()) as { session: ExecutorSession };
  await s.session.run(Uint8Array.of(1), {} as any, 1000, "js", {
    token: "t",
    diagnose: true,
    log: true,
  });
  assert.deepEqual(seen, [{ log: true, kind: "js" }]);
});

test("diagnose: a refusal after admission names its reason, and only for a front that asked", async () => {
  const { admit, run } = await make();
  const s = await admit();
  const reasons: [Record<string, unknown>, string][] = [[{ token: 7 }, "bad-token"]];
  for (const [opts, reason] of reasons) {
    assert.equal((await run(s, 1, { ...opts, diagnose: true })).reason, reason);
    assert.equal("reason" in (await run(s, 1, opts)), false);
  }
  const bad = await s.run(Uint8Array.of(1), {} as any, 0, "js", { token: "x", diagnose: true });
  assert.equal(bad.kind === "error" && bad.reason, "bad-cpu");
  const kind = await s.run(Uint8Array.of(1), {} as any, 1000, "zz", { token: "y", diagnose: true });
  assert.equal(kind.kind === "error" && kind.reason, "bad-kind");
  s.release();
  const released = await run(s, 9, { diagnose: true });
  assert.equal(released.reason, "released");
});

test("diagnose: a slot in backoff refuses with the reason backing-off, which a kill-rate trip makes distinct from a full queue", async () => {
  const { admit, run, end, clock } = await make();
  const s = await admit();
  for (let i = 1; i <= 4; i++) {
    clock.t += 10_000;
    await end(run(s, i, { diagnose: true }), i, (d) => d.reject(cpu()));
  }
  const r = await run(s, 9, { diagnose: true });
  assert.equal(r.code, "unavailable");
  assert.equal(r.reason, "backing-off");
});

test("an admit that is refused names queue-full or aborted, apart from every other refusal", async () => {
  const { executor, admit } = await make();
  const holder = await admit();
  const waiting = Array.from({ length: 16 }, () => executor.admit({}));
  const full = await executor.admit({});
  assert.deepEqual(full, {
    status: "unavailable",
    message: "executor unavailable, nothing ran",
    reason: "queue-full",
  });
  const ac = new AbortController();
  ac.abort();
  const aborted = await executor.admit({ signal: ac.signal });
  assert.equal((aborted as { reason?: string }).reason, "aborted");
  holder.release();
  void waiting;
});

test("classifyEnd reads the platform's flags and the name of a built-in error and nothing else", () => {
  const e = Object.assign(new RangeError("Worker exceeded CPU time limit."), {
    overloaded: false,
    retryable: true,
  });
  assert.deepEqual(classifyEnd(e), {
    category: "cpu-limit",
    detail: "the platform ended the child at its CPU limit",
    errorName: "RangeError",
    overloaded: false,
    retryable: true,
    textChars: 31,
  });
  class Mine extends Error {
    override name = "SecretCustomName";
  }
  assert.equal("errorName" in classifyEnd(new Mine("boom")), false);
  assert.equal(classifyEnd(new Mine("boom")).category, "exception");
  assert.equal(classifyEnd(null).category, "other");
  const hostile = new Proxy(new Error("x"), {
    get() {
      throw new Error(SECRET);
    },
  });
  assert.doesNotThrow(() => classifyEnd(hostile));
});
