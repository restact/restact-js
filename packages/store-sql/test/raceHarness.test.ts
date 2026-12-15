// The race test's driver must turn a worker that stops into a failure, not an await that never settles: a worker that
// exits with code 0 raises no 'error' and no non-zero exit, so only a wait that watches for the exit can see it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { racer } from "./raceHarness.ts";

const fault = new URL("./raceFaultWorker.ts", import.meta.url);
// A ref'd timer, so a wait that never settles fails this test by name instead of leaving an idle event loop that
// cancels every test after it.
const within = <T>(p: Promise<T>, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`still pending after 4s: ${what}`)), 4000);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};
const spawn = (mode: string) =>
  racer("unused.db", 0, "objects", new Int32Array(new SharedArrayBuffer(16)), fault, { mode });

describe("racer reports a worker that stopped", () => {
  it("a worker that exits cleanly before 'ready' rejects the wait for it", {
    timeout: 5000,
  }, async () => {
    const r = spawn("exit-before-ready");
    try {
      await assert.rejects(within(r.next("ready"), "ready"), /worker 0/);
    } finally {
      await r.done();
    }
  });

  it("a worker that exits cleanly after 'ready' rejects the wait for a later message", {
    timeout: 5000,
  }, async () => {
    const r = spawn("exit-after-ready");
    try {
      await r.next("ready");
      await assert.rejects(within(r.next("created"), "created"), /worker 0/);
    } finally {
      await r.done();
    }
  });

  it("a worker that throws rejects the wait with its error", { timeout: 5000 }, async () => {
    const r = spawn("throw-after-ready");
    try {
      await assert.rejects(within(r.next("created"), "created"), /boom/);
    } finally {
      await r.done();
    }
  });

  it("a wait begun after the worker exited rejects at once, naming it", {
    timeout: 5000,
  }, async () => {
    const r = spawn("exit-after-ready");
    try {
      await r.next("ready");
      await r.done();
      await assert.rejects(within(r.next("created", 60_000), "created"), /worker 0 exited/);
    } finally {
      await r.done();
    }
  });

  it("a live worker that never posts fails the wait at its deadline, and terminate() reaps it", {
    timeout: 5000,
  }, async () => {
    const r = spawn("park-after-ready");
    try {
      await r.next("ready");
      await assert.rejects(
        within(r.next("created", 300), "created"),
        /worker 0: no "\w+", stalled for \d+ ms \(no progress\); flags start=\[0,0\]/,
      );
    } finally {
      await within(r.done(), "terminate");
    }
  });

  it("a phase slower than the deadline in total passes while the generation keeps advancing", {
    timeout: 5000,
  }, async () => {
    const r = spawn("slow-progress");
    try {
      await r.next("ready");
      assert.deepEqual(await within(r.next("created", 500), "created"), { created: ["v"] });
    } finally {
      await r.done();
    }
  });

  it("a worker that advances and then stops still fails, naming the generation it stopped at", {
    timeout: 5000,
  }, async () => {
    const r = spawn("progress-then-park");
    try {
      await r.next("ready");
      await assert.rejects(
        within(r.next("created", 400), "created"),
        /no progress\).*generation=3/,
      );
    } finally {
      await within(r.done(), "terminate");
    }
  });

  it("a worker that delivered everything and then exits cleanly is not a failure", {
    timeout: 5000,
  }, async () => {
    const r = spawn("complete");
    try {
      assert.deepEqual(await r.next("ready"), { ready: true });
      assert.deepEqual(await r.next("created"), { created: ["v"] });
      await r.done(); // the exit has landed; a late wait for what was delivered still resolves
      assert.deepEqual(await r.next("created"), { created: ["v"] });
    } finally {
      await r.done();
    }
  });
});
