// End to end (#314; ADR 0026 sections 1 to 6): a front (createWorkerdDriver) and an
// executor Durable Object (defineExecutor) in two services of one local workerd (1.20261029.1, --experimental), the
// executor holding a workerLoader binding for the child. L2 only: every tree names a tenant, so the slot is the tenant's
// L2 slot and nothing is retired, because the real abortIsolate aborts the local process. Safety: every verb is finite
// (the loop is bounded by maxTicks 10000 as well as the deadline), the harness kills workerd after 60 s, and nothing
// here calls retire or a hosted service. Node builds the config and asserts on the answers.
//
// The executor script's main module is written by this test from the contract in test/workerd-durable.test.ts:
// defineExecutor(DurableObject, RpcTarget, { build, code }).
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ensureGen, PKG } from "./helpers.ts";
import { withWorkerd } from "./smoke/workerd-serve.ts";

type Kind = "esModule" | "wasm" | "data" | "json";
const files = (dir: string): string[] =>
  readdirSync(join(PKG, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(`${dir}/${e.name}`) : [`${dir}/${e.name}`],
  );

// The executor service: a Durable Object class with in-memory storage and the loader binding. The class holds no other
// binding, which the executor's own env check requires.
const EXECUTOR_MAIN = `
import { DurableObject, RpcTarget } from "cloudflare:workers";
import { childCode } from "./src/workerd/code.ts";
import { defineExecutor } from "./src/workerd/durable.ts";
import * as js from "./gen/workerd/js-child.js";

const cc = childCode({ js: { mainModule: js.mainModule, compatibilityDate: js.compatibilityDate, modules: js.modules, cores: js.cores } });
export const Executor = defineExecutor(DurableObject, RpcTarget, { build: cc.build, code: (kind) => cc.code(kind), verify: (kind) => cc.verify(kind) });
export default { fetch: () => new Response("executor") };
`;

// The front. One request runs one case and answers JSON; the driver lives in the isolate between requests, as in
// production. slots.identified is 1, so every tree competes for the one L2 slot of the tenant.
const FRONT = `
import { RpcTarget, waitUntil } from "cloudflare:workers";
import { createWorkerdDriver } from "./src/workerd/index.ts";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const TENANT = "ab12ab12ab12ab12";
let driver;
const events = [];
const drv = (env) => (driver ??= createWorkerdDriver({
  executor: env.EXEC, RpcTarget, waitUntil, uncontained: true, budget: false, slots: { identified: 1 }, maxTicks: 10000,
  onEvent: (e) => events.push({ kind: e.kind, classification: e.classification, security: e.security }),
}));
let n = 0;
const tree = () => ({ token: "tree-" + ++n, tenant: TENANT });
const show = (o) => (o.ok ? { ok: true, text: dec(o.value) } : { ok: false, code: o.error.code, minted: o.error.minted });
const call = (env, src, input, o = {}) => drv(env).invoke(src, enc(input), { deadlineMs: 20000, tree: tree(), ...o });
const plain = "function invoke(i) { return 'hello ' + i }";
const one = String.fromCharCode(1);

export default {
  async fetch(req, env) {
    const name = new URL(req.url).pathname.slice(1);
    events.length = 0;
    const logs = [];
    const out = { name };
    if (name === "plain") {
      out.outcome = show(await call(env, plain, "x"));
    } else if (name === "log-compose") {
      let composed = 0;
      const imports = { compose: { invoke: async () => { composed++; return enc("OUT"); } } };
      const src = "function invoke(i) { log('hello-log'); return compose('child', 'in') + '|' + i }";
      out.outcome = show(await call(env, src, "x", { imports, onLog: (e) => logs.push(JSON.stringify(e)) }));
      out.composed = composed;
    } else if (name === "api-root") {
      const imports = { host: { apiRoot: () => "/pub/act" } };
      out.outcome = show(await call(env, "function invoke(i) { return apiRoot() + '/' + i }", "x", { imports }));
    } else if (name === "limited") {
      const seen = (v, i, l, c) => enc([v, dec(i), typeof l.fuel, String(l.fuel), l.wallMs, typeof c.remainingMs].join());
      const imports = { compose: { invokeLimited: async (...a) => seen(...a) } };
      const src = "function invoke(i) { return composeLimited('child', i, { fuel: 5, wallMs: 100 }) }";
      out.outcome = show(await call(env, src, "x", { imports }));
    } else if (name === "limited-end") {
      // The nested frame ends inside its composeLimited, while the root waits for it in its own compose.
      const t = tree();
      const ac = new AbortController();
      const invokeLimited = async (v, i, l, c) => {
        const before = c.signal.aborted;
        ac.abort();
        out.aborted = [before, c.signal.aborted];
        out.held = await Promise.race([child.then(() => false), new Promise((r) => setTimeout(() => r(true), 100))]);
        return enc("late");
      };
      const inner = "function invoke(i) { return composeLimited('grandchild', i, { fuel: 5 }) }";
      let child;
      const invoke = async () => {
        child = call(env, inner, "x", { tree: { ...t, nested: true }, signal: ac.signal, imports: { compose: { invokeLimited } } });
        out.child = show(await child);
        return enc("root");
      };
      out.outcome = show(await call(env, "function invoke() { return compose('child', '') }", "", { tree: t, imports: { compose: { invoke } } }));
    } else if (name === "refuse") {
      const imports = { compose: { invoke: async () => { throw { code: "forbidden", message: "not you" }; } } };
      const src = "function invoke(i) { try { compose('x', ''); return 'ran' } catch (e) { return 'caught:' + e.message } }";
      out.outcome = show(await call(env, src, "x", { imports }));
      out.want = "caught:" + one + "restact-host-error" + one + "forbidden" + one + "not you";
    } else if (name === "loop") {
      // Finite, and far longer than the 300 ms deadline: only a poll that answers stop ends it early.
      const src = "function invoke() { var s = 0; for (var i = 0; i < 100000000; i++) s += i; return String(s) }";
      out.outcome = show(await call(env, src, "x", { deadlineMs: 300 }));
    } else if (name === "sequence") {
      // A holds the slot inside a slow import; B and C arrive while it is busy and wait in admit; D comes after all end.
      const slow = { compose: { invoke: async () => { await new Promise((r) => setTimeout(r, 300)); return enc("slow"); } } };
      const a = call(env, "function invoke(i) { return compose('c', 'x') + '-' + i }", "a", { imports: slow });
      await new Promise((r) => setTimeout(r, 60));
      const b = call(env, plain, "b");
      const c = call(env, plain, "c");
      out.concurrent = (await Promise.all([a, b, c])).map(show);
      out.after = show(await call(env, plain, "d"));
    } else {
      return new Response("unknown case " + name, { status: 404 });
    }
    out.logs = logs;
    out.events = events.slice();
    return Response.json(out);
  },
};
`;

test("a front and an executor Durable Object run verbs end to end on local workerd (L2)", {
  timeout: 150_000,
}, async (t) => {
  const gen = ensureGen();
  assert.ok(existsSync(join(gen, "workerd", "js-child.js")), "gen/workerd/js-child.js is missing");
  for (const f of ["durable.ts", "retire.ts", "front.ts"])
    assert.ok(existsSync(join(PKG, "src", "workerd", f)), "src/workerd/" + f + " is missing");

  const root = mkdtempSync(join(tmpdir(), "restact-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const srcFiles = files("src").filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !/^src\/(node|contract)\//.test(f),
  );
  const genFiles = files("gen").filter((f) => f.endsWith(".js"));
  for (const rel of [...srcFiles, ...genFiles]) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(PKG, rel), join(root, rel));
  }
  writeFileSync(join(root, "worker.js"), FRONT);
  writeFileSync(join(root, "executor-main.js"), EXECUTOR_MAIN);
  const shared: [string, Kind][] = [...srcFiles, ...genFiles].map((f) => [f, "esModule"]);
  const embed = (m: [string, Kind][]) =>
    m.map(([n, k]) => `(name = "${n}", ${k} = embed "${n}")`).join(", ");
  const executor = `(name = "exec", worker = (
    compatibilityDate = "2026-10-01",
    modules = [${embed([["executor-main.js", "esModule"], ...shared])}],
    bindings = [(name = "LOADER", workerLoader = (id = "restact-w5d"))],
    durableObjectNamespaces = [(className = "Executor", uniqueKey = "restact-w5d-executor")],
    durableObjectStorage = (inMemory = void),
  ))`;

  type Out = {
    outcome?: { ok: boolean; text?: string; code?: string; minted?: boolean };
    concurrent?: { ok: boolean; text?: string; code?: string }[];
    after?: { ok: boolean; text?: string; code?: string };
    composed?: number;
    aborted?: boolean[];
    held?: boolean;
    child?: { ok: boolean; text?: string; code?: string; minted?: boolean };
    want?: string;
    logs: string[];
    events: { kind: string; classification: string; security: boolean }[];
  };
  const got: Record<string, Out> = {};
  const took: Record<string, number> = {};
  let failure = "";
  const code = await withWorkerd(
    root,
    [["worker.js", "esModule"], ...shared],
    async (port, signal) => {
      for (const name of [
        "plain",
        "log-compose",
        "api-root",
        "limited",
        "limited-end",
        "refuse",
        "loop",
        "plain",
        "sequence",
      ]) {
        const t0 = performance.now();
        const res = await fetch(`http://127.0.0.1:${port}/${name}`, { signal });
        const body = await res.text();
        took[name + (name in got ? "-again" : "")] = performance.now() - t0;
        if (!res.ok) {
          failure = name + " answered " + res.status + ": " + body.slice(0, 2000);
          return false;
        }
        got[name + (name in got ? "-again" : "")] = JSON.parse(body) as Out;
      }
      return true;
    },
    {
      experimental: true,
      bindings:
        '(name = "EXEC", durableObjectNamespace = (className = "Executor", serviceName = "exec"))',
      services: executor,
      files: ["executor-main.js"],
      timeoutMs: 60_000,
    },
  );
  assert.equal(code, 0, failure || JSON.stringify(got));

  const say = (name: string) => JSON.stringify(got[name]);
  const noFailures = (name: string) =>
    assert.deepEqual(
      got[name]?.events.filter((e) => (e.kind !== "start-failed" ? e.security : true)),
      [],
      name + " raised a security or start-failed event: " + say(name),
    );

  // A plain verb.
  assert.deepEqual(got.plain?.outcome, { ok: true, text: "hello x" }, say("plain"));
  noFailures("plain");

  // A log line, then a compose: the line arrives and nothing is a breach.
  assert.deepEqual(got["log-compose"]?.outcome, { ok: true, text: "OUT|x" }, say("log-compose"));
  assert.equal(got["log-compose"]?.composed, 1);
  assert.ok(
    got["log-compose"]?.logs.some((l) => l.includes("hello-log")),
    "the log line did not reach onLog: " + say("log-compose"),
  );
  noFailures("log-compose");

  // The script global reaches the host's function across the executor.
  assert.deepEqual(got["api-root"]?.outcome, { ok: true, text: "/pub/act/x" }, say("api-root"));
  noFailures("api-root");

  // The limits reach the embedder in their own place, before the time left.
  assert.deepEqual(
    got.limited?.outcome,
    { ok: true, text: "child,x,bigint,5,100,number" },
    say("limited"),
  );
  noFailures("limited");

  // A nested frame that ends inside composeLimited: its signal aborts, and it answers only once that call returned.
  assert.deepEqual(got["limited-end"]?.aborted, [false, true], say("limited-end"));
  assert.equal(got["limited-end"]?.held, true, say("limited-end"));
  assert.deepEqual(
    got["limited-end"]?.child,
    { ok: false, code: "timeout", minted: true },
    say("limited-end"),
  );
  assert.deepEqual(got["limited-end"]?.outcome, { ok: true, text: "root" }, say("limited-end"));
  noFailures("limited-end");

  // A refusal the import throws is catchable in the verb, with the exact refusal text.
  assert.deepEqual(
    got.refuse?.outcome,
    { ok: true, text: got.refuse?.want },
    "the refusal was not catchable: " + say("refuse"),
  );
  noFailures("refuse");

  // A finite loop past its deadline is stopped at a poll: timeout, minted, and the slot is free soon after.
  assert.equal(got.loop?.outcome?.ok, false, say("loop"));
  assert.equal(got.loop?.outcome?.code, "timeout", say("loop"));
  assert.equal(got.loop?.outcome?.minted, true);
  assert.ok(
    (took.loop ?? 1e9) < 300 + 2000,
    "the loop ran " + took.loop + " ms against a 300 ms deadline",
  );
  assert.deepEqual(got["plain-again"]?.outcome, { ok: true, text: "hello x" }, say("plain-again"));
  assert.ok(
    (took["plain-again"] ?? 1e9) < 4000,
    "the next tree waited " + took["plain-again"] + " ms: the stopped child still held the slot",
  );

  // The slot frees as each tree ends: trees that waited and the one after all run. Dispose against release is pinned in
  // the durable test, not here.
  assert.deepEqual(
    got.sequence?.concurrent,
    [
      { ok: true, text: "slow-a" },
      { ok: true, text: "hello b" },
      { ok: true, text: "hello c" },
    ],
    say("sequence"),
  );
  assert.deepEqual(got.sequence?.after, { ok: true, text: "hello d" }, say("sequence"));
  noFailures("sequence");
});
