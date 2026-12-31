// The hosts that own the refill: a pool worker and a child slot build the replacement after they send `done`; the
// process child runs one job and builds none.
import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { MessageChannel, Worker } from "node:worker_threads";
import { integrityDigest, pin } from "../gen/integrity.js";
import { compileModules } from "../src/load.ts";
import { decode, encode, lineReader } from "../src/node/childwire.ts";
import { createHostChannel } from "../src/process/channel.ts";
import { ensureGen, PKG } from "./helpers.ts";
import { dec, enc, skipNoJspi, until, verb } from "./inprocess-jspi-helpers.ts";

const UP = verb("return 'up'");
const MS = 20_000;
const job = { kind: "run", source: UP, input: enc(""), log: false, ms: MS } as const;
const PRELOAD = pathToFileURL(join(PKG, "test", "fixtures", "spare-order-preload.ts")).href;

type Msg = { t: string; outcome?: { ok: boolean; value: Uint8Array } };
const up = (m: Msg | undefined) => {
  assert.equal(m?.outcome?.ok, true, `expected ok, got ${JSON.stringify(m?.outcome)}`);
  assert.equal(dec((m as Msg).outcome?.value as Uint8Array), "up");
};

// Sends two jobs, the second from the handler of the first `done`, so it arrives while the refill is under way.
// Returns every message type in the order received.
async function twoJobs(messages: Msg[], send: () => void, exited: () => boolean, refills: number) {
  const count = (t: string) => messages.filter((m) => m.t === t).length;
  await until(() => count("ready") === 1 || exited(), "ready", MS);
  const warm = count("instantiate");
  assert.ok(warm > 0, "control: the intercept sees the spare being built");
  send();
  await until(() => count("done") === 2 || exited(), "both done messages", MS);
  assert.ok(!exited(), "the host ended");
  const all = () => warm * (1 + refills);
  await until(() => count("instantiate") >= all(), "the refills", MS);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(count("instantiate"), all(), "one instance per job, and the first spare");
  const types = messages.map((m) => m.t);
  const afterReady = types.slice(types.indexOf("ready") + 1);
  assert.equal(afterReady[0], "done", "an instance was built before the first done");
  const dones = messages.filter((m) => m.t === "done");
  up(dones[0]);
  up(dones[1]);
  return warm;
}

async function worker(t: TestContext, failRefill: boolean) {
  const gen = ensureGen();
  const modules = await compileModules({
    bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))),
  });
  const ch = new MessageChannel();
  const w = new Worker(new URL("./fixtures/spare-order-worker.ts", import.meta.url), {
    workerData: {
      modules,
      memoryCeiling: 16 * 1024 * 1024,
      sab: new SharedArrayBuffer(4),
      port: ch.port2,
      crash: false,
      exitInImport: false,
      breach: false,
      late: false,
      failRefill,
    },
    transferList: [ch.port2],
  });
  const messages: Msg[] = [];
  let exited = false;
  let sent = 0;
  w.on("message", (m: Msg) => {
    messages.push(m);
    if (m.t === "done" && sent++ === 0) w.postMessage(job);
  });
  w.on("error", () => {
    exited = true;
  });
  w.on("exit", () => {
    exited = true;
  });
  t.after(async () => {
    ch.port1.close();
    await w.terminate();
  });
  return { messages, send: () => w.postMessage(job), exited: () => exited };
}

test("pool worker: done is posted before the replacement is built", async (t) => {
  const w = await worker(t, false);
  await twoJobs(w.messages, w.send, w.exited, 2);
});

test("pool worker: a refill that fails leaves the worker serving jobs", async (t) => {
  const w = await worker(t, true);
  const count = (x: string) => w.messages.filter((m) => m.t === x).length;
  await until(() => count("ready") === 1, "ready", MS);
  w.send();
  await until(() => count("done") === 2 || w.exited(), "both done messages", MS);
  assert.ok(!w.exited(), "the worker ended");
  assert.equal(count("refill-failed"), 1, "the injected failure did not fire");
  const types = w.messages.map((m) => m.t);
  assert.ok(
    types.indexOf("done") < types.indexOf("refill-failed"),
    "the refill ran before the first done",
  );
  for (const m of w.messages.filter((x) => x.t === "done")) up(m);
});

function child(t: TestContext, args: string[]): ChildProcessWithoutNullStreams {
  const c = spawn(process.execPath, ["--import", PRELOAD, ...args], { cwd: PKG });
  t.after(() => void c.kill("SIGKILL"));
  c.stdin.on("error", () => {});
  return c;
}

test("child slot: done is written before the replacement is built", {
  skip: skipNoJspi,
}, async (t) => {
  ensureGen();
  const cfg = JSON.stringify({ memoryCeiling: 16 * 1024 * 1024, ppid: process.pid });
  const c = child(t, [join(PKG, "src", "node", "childslot.ts"), cfg]);
  const messages: Msg[] = [];
  let sent = 0;
  let exited = false;
  const send = () => void c.stdin.write(`${encode({ t: "job", ...job })}\n`);
  c.stdout.setEncoding("utf8");
  c.stdout.on(
    "data",
    lineReader((line) => {
      const m = decode(line) as Msg;
      messages.push(m);
      if (m.t === "done" && sent++ === 0) send();
    }),
  );
  c.on("exit", () => {
    exited = true;
  });
  await twoJobs(messages, send, () => exited, 2);
});

// Runs the process child to its exit, with the warm JS runner; `withJob` sends it one job first.
async function processChild(t: TestContext, withJob: boolean) {
  ensureGen();
  const c = child(t, [
    join(PKG, "src", "node", "process", "child.ts"),
    `--restact-id=${"0".repeat(32)}`,
    "--restact-precompile=js",
    "--restact-fds=",
  ]);
  const channel = createHostChannel({ pin, integrity: integrityDigest });
  let ready = false;
  let done: Msg | undefined;
  let stderr = "";
  c.stderr.setEncoding("utf8");
  c.stderr.on("data", (d: string) => {
    stderr += d;
  });
  c.stdout.on("data", (d: Buffer) => {
    channel.push(d);
    for (;;) {
      const r = channel.next();
      if (r.k === "ready") ready = true;
      else if (r.k === "message" && r.m.t === "done") done = r.m as unknown as Msg;
      else return;
    }
  });
  const closed = new Promise<number | null>((res) => c.on("close", res));
  await until(() => ready || c.exitCode !== null, "the hello", MS);
  assert.ok(ready, stderr);
  if (withJob) {
    const e = channel.job({ ...job, http: false });
    assert.ok(e.ok);
    c.stdin.write(e.bytes);
    await until(() => done !== undefined || c.exitCode !== null, "the done frame", MS);
    up(done);
  }
  c.stdin.end();
  assert.equal(await closed, 0, stderr);
  return stderr.split("\n").filter((l) => l === "instantiate").length;
}

test("process child: its one job builds no replacement", async (t) => {
  const warm = await processChild(t, false);
  assert.ok(warm > 0, "control: the intercept sees the warm instance");
  assert.equal(await processChild(t, true), warm);
});
