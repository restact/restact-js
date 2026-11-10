// CONTRACT (#21), per-call onLog on both drivers. `invoke(source, input, {deadlineMs, imports?, onLog?})`:
//  - a call's host.log lines reach only that call's sink, never another call's or a previous call's;
//  - a per-call sink replaces the runner/pool-level onLog for that call, which is only the fallback;
//  - a throwing per-call sink fails that call closed with host-error, as a runner-level one does;
//  - on the pool, entries route by job, so concurrent calls on different workers never cross.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogEntry } from "./contract.ts";
import { bytes, fail, makeRunner, ok, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const D = 30_000;
const lines = (xs: LogEntry[]) =>
  xs.filter((e) => e.stream === "log").map((e) => JSON.parse(e.line));

test("in process: each call's logs reach only its own per-call sink", async () => {
  const r = await makeRunner();
  const a: LogEntry[] = [];
  const b: LogEntry[] = [];
  ok(await r.invoke(verb("log('A')"), bytes(""), { deadlineMs: D, onLog: (e) => a.push(e) }));
  ok(await r.invoke(verb("log('B')"), bytes(""), { deadlineMs: D, onLog: (e) => b.push(e) }));
  assert.deepEqual(lines(a), ["A"]);
  assert.deepEqual(lines(b), ["B"]);
});

test("in process: a call with no sink does not reach an earlier call's sink", async () => {
  const r = await makeRunner();
  const a: LogEntry[] = [];
  ok(await r.invoke(verb("log('A')"), bytes(""), { deadlineMs: D, onLog: (e) => a.push(e) }));
  ok(await r.invoke(verb("log('stray')"), bytes(""), { deadlineMs: D }));
  assert.deepEqual(lines(a), ["A"]);
});

test("in process: the runner-level onLog is the fallback; a per-call sink replaces it", async () => {
  const base: LogEntry[] = [];
  const own: LogEntry[] = [];
  const r = await makeRunner({ onLog: (e) => base.push(e) });
  ok(await r.invoke(verb("log('fallback')"), bytes(""), { deadlineMs: D }));
  ok(await r.invoke(verb("log('own')"), bytes(""), { deadlineMs: D, onLog: (e) => own.push(e) }));
  assert.deepEqual(lines(base), ["fallback"]);
  assert.deepEqual(lines(own), ["own"]);
});

test("in process: a throwing per-call sink is host-error (minted) with no host text", async () => {
  const r = await makeRunner();
  const e = fail(
    await r.invoke(verb("log('x'); return 'done'"), bytes(""), {
      deadlineMs: D,
      onLog: () => {
        throw new Error("SECRET");
      },
    }),
  );
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
  assert.ok(!e.message.includes("SECRET"));
});

test("pool: per-call onLog works with no pool-level onLog", async () => {
  const p = await makePool();
  try {
    const a: LogEntry[] = [];
    ok(await p.invoke(verb("log('A')"), bytes(""), { deadlineMs: D, onLog: (e) => a.push(e) }));
    assert.deepEqual(lines(a), ["A"]);
  } finally {
    await p.close();
  }
});

test("pool: the pool-level onLog is the fallback; a per-call sink replaces it", async () => {
  const base: LogEntry[] = [];
  const own: LogEntry[] = [];
  const p = await makePool({ onLog: (e) => base.push(e) });
  try {
    ok(await p.invoke(verb("log('fallback')"), bytes(""), { deadlineMs: D }));
    ok(await p.invoke(verb("log('own')"), bytes(""), { deadlineMs: D, onLog: (e) => own.push(e) }));
    assert.deepEqual(lines(base), ["fallback"]);
    assert.deepEqual(lines(own), ["own"]);
  } finally {
    await p.close();
  }
});

test("pool: two concurrent calls on different workers never cross logs", async () => {
  const p = await makePool({ size: 2 });
  try {
    // Each call parks in an async import until both have logged once, so they are in flight together and
    // on different workers; then both log again. Routing by worker or by last writer would cross them.
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((res) => {
      release = res;
    });
    const barrier = async () => {
      if (++arrived === 2) release();
      await both;
    };
    const src = (tag: string) =>
      verb(`log('${tag}1'); publish('t','n','d'); log('${tag}2'); return '${tag}'`);
    const imports = { event: { publish: barrier } };
    const a: LogEntry[] = [];
    const b: LogEntry[] = [];
    const [ra, rb] = await Promise.all([
      p.invoke(src("A"), bytes(""), { deadlineMs: D, imports, onLog: (e) => a.push(e) }),
      p.invoke(src("B"), bytes(""), { deadlineMs: D, imports, onLog: (e) => b.push(e) }),
    ]);
    ok(ra);
    ok(rb);
    assert.deepEqual(lines(a), ["A1", "A2"]);
    assert.deepEqual(lines(b), ["B1", "B2"]);
  } finally {
    await p.close();
  }
});

test("pool: a throwing per-call sink fails only its own call", async () => {
  const p = await makePool({ size: 2 });
  try {
    const good: LogEntry[] = [];
    const [bad, fine] = await Promise.all([
      p.invoke(verb("log('x'); return 'done'"), bytes(""), {
        deadlineMs: D,
        onLog: () => {
          throw new Error("SECRET");
        },
      }),
      p.invoke(verb("log('y'); return 'done'"), bytes(""), {
        deadlineMs: D,
        onLog: (e) => good.push(e),
      }),
    ]);
    const e = fail(bad);
    assert.equal(e.code, "host-error");
    assert.equal(e.minted, true);
    assert.ok(!e.message.includes("SECRET"));
    ok(fine);
    assert.deepEqual(lines(good), ["y"]);
  } finally {
    await p.close();
  }
});

const notFn = { deadlineMs: D, onLog: "nope" as unknown as (e: LogEntry) => void };

test("in process: a non-function onLog is host-error (minted)", async () => {
  const r = await makeRunner();
  const e = fail(await r.invoke(verb("return 1"), bytes(""), notFn));
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
});

test("pool: a non-function onLog is host-error (minted)", async () => {
  const p = await makePool();
  try {
    const e = fail(await p.invoke(verb("return 1"), bytes(""), notFn));
    assert.equal(e.code, "host-error");
    assert.equal(e.minted, true);
  } finally {
    await p.close();
  }
});

test("pool: a per-call sink on a replacement worker gets its own lines", async () => {
  const p = await makePool({ size: 1, __crashFirstWorker: true });
  try {
    // The first call's worker exits; the replacement must route by job, not inherit stale routing.
    fail(await p.invoke(verb("log('x'); return 1"), bytes(""), { deadlineMs: D, onLog: () => {} }));
    const b: LogEntry[] = [];
    ok(
      await p.invoke(verb("log('B'); return 'b'"), bytes(""), {
        deadlineMs: D,
        onLog: (e) => b.push(e),
      }),
    );
    assert.deepEqual(lines(b), ["B"]);
  } finally {
    await p.close();
  }
});

test("pool: a deadline-killed worker's late logs never reach the next job's sink", async () => {
  const p = await makePool({ size: 1, maxWorkers: 1 });
  try {
    const a: LogEntry[] = [];
    const b: LogEntry[] = [];
    const ra = await p.invoke(verb("for (;;) { log('A'); }"), bytes(""), {
      deadlineMs: 300,
      onLog: (e) => a.push(e),
    });
    assert.equal(fail(ra).code, "timeout");
    const nA = a.length;
    ok(
      await p.invoke(verb("log('B'); return 'b'"), bytes(""), {
        deadlineMs: D,
        onLog: (e) => b.push(e),
      }),
    );
    await new Promise((res) => setTimeout(res, 300));
    assert.deepEqual(lines(b), ["B"]);
    assert.equal(a.length, nA, "no line reaches A's sink after A settled");
  } finally {
    await p.close();
  }
});
