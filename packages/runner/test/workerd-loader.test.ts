// #314 W3b (ADR 0026 sections 1, 2, 5 and 7; W3b decisions section 6, item 7): the generated child bundle runs under the pinned
// local workerd (1.20261029.1, --experimental) through a workerLoader binding, as the hosted Dynamic Workers load it:
// childCode(...).code("js") is the getCode callback and the verb runs in the loaded isolate. Node only builds the config and
// reads the answers. Safety: every verb here is bounded (maxTicks of at most 10000, and the loop is finite), the harness
// kills workerd after 60 s, and this file never calls retire, because the real abortIsolate aborts the local process.
// It needs no JSPI on Node: the verb runs in workerd.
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
import { compiledFixtures, fixture } from "./wasm-child-helpers.ts";

type Kind = "esModule" | "wasm" | "data" | "json";
const files = (dir: string): string[] =>
  readdirSync(join(PKG, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(`${dir}/${e.name}`) : [`${dir}/${e.name}`],
  );

// The test worker. It builds the code with childCode from the generated bundle, as the executor's host would, and drives the
// child through LOADER with an RpcTarget as fwd. Each case answers one "ok name" or "FAIL name detail" line.
const WORKER = `
import { RpcTarget } from "cloudflare:workers";
import { childCode } from "./src/workerd/code.ts";
import { encodeFrame, FRAME_RUN } from "./src/frame.ts";
import * as bundle from "./gen/workerd/js-child.js";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const cc = childCode({ js: { mainModule: bundle.mainModule, compatibilityDate: bundle.compatibilityDate, modules: bundle.modules, cores: bundle.cores } });

class Fwd extends RpcTarget {
  #h; #calls = []; #logs = []; #polls = [];
  constructor(h = {}) { super(); this.#h = h; }
  // The reply the front sends (ADR 0026 section 2, #359): an ok with the value, unless the case hands a whole reply.
  async call(iface, fn, args) { this.#calls.push({ iface, fn, n: args.length, first: args[0] }); return this.#h.reply ? this.#h.reply(iface, fn, args) : { k: "ok", v: this.#h.call ? this.#h.call(iface, fn, args) : enc("") }; }
  log(line) { this.#logs.push(line); }
  async poll(seq) { this.#polls.push(seq); return this.#h.poll ? this.#h.poll(seq) : { stop: false, k: 256 }; }
  seen() { return { calls: this.#calls, logs: this.#logs, polls: this.#polls }; }
}
// seen() would be callable over RPC, which is fine here: the loaded child never receives this object's private state.

async function run(env, id, source, fwd, opts = {}) {
  const stub = env.LOADER.get(id, cc.code("js"));
  const entry = stub.getEntrypoint("Runner", { limits: { cpuMs: 1000 } });
  return await entry.run(encodeFrame(FRAME_RUN, enc(source), enc("x")), fwd, { kind: "js", maxTicks: 10000, ...opts });
}
const idOf = (n) => "js:" + cc.build + ":loader-test:" + n;
const text = (o) => { if (!o.ok) throw new Error("expected ok, got " + JSON.stringify(o.error)); return dec(o.value); };

export default {
  async fetch(_req, env) {
    const lines = [];
    const check = (name, pass, detail) => lines.push((pass ? "ok " : "FAIL ") + name + (pass ? "" : " " + JSON.stringify(detail)));
    const kase = async (name, fn) => { try { await fn(); } catch (e) { lines.push("FAIL " + name + " threw " + ((e && e.stack) || e)); } };

    check("the worker loader binding is present", typeof env.LOADER?.get === "function", typeof env.LOADER);
    await kase("a plain verb returns its output", async () => {
      const out = await run(env, idOf(1), "function invoke(i) { return 'hello ' + i }", new Fwd());
      check("a plain verb returns its output", text(out) === "hello x", out);
    });
    await kase("compose is answered through fwd.call", async () => {
      const f = new Fwd({ call: () => enc("OUT") });
      const out = await run(env, idOf(2), "function invoke(i) { return compose('child', 'in') + '|' + i }", f);
      const { calls } = f.seen();
      check("compose reaches fwd.call as iface compose, with no trailing remainingMs", calls.length === 1 && calls[0].iface === "compose" && calls[0].fn === "invoke" && calls[0].n === 2 && calls[0].first === "child", calls);
      check("compose's answer is the verb's value", text(out) === "OUT|x", out);
    });
    await kase("a log line reaches fwd.log", async () => {
      const f = new Fwd();
      const out = await run(env, idOf(3), "function invoke(i) { log('hello-log'); return 'v' }", f);
      const { logs } = f.seen();
      check("a log line reaches fwd.log", text(out) === "v" && logs.length === 1 && JSON.stringify(logs[0]).includes("hello-log"), logs);
    });
    await kase("a raw log line arrives unescaped", async () => {
      const f = new Fwd();
      const src = "function invoke(i) { log('a' + String.fromCharCode(0x9b, 0x22, 0x5c) + 'z'); return 'v' }";
      const out = await run(env, idOf(7), src, f);
      const { logs } = f.seen();
      const want = "a" + String.fromCharCode(0x9b, 0x22, 0x5c) + "z";
      check("a raw log line arrives unescaped", text(out) === "v" && logs.length === 1 && logs[0].line === want && logs[0].truncated === false, logs);
    });
    await kase("a refuse reply is catchable", async () => {
      const f = new Fwd({ reply: () => ({ k: "refuse", code: "forbidden", message: "not you" }) });
      const src = "function invoke(i) { try { compose('x', ''); return 'ran' } catch (e) { return 'caught:' + e.message } }";
      const out = await run(env, idOf(8), src, f);
      const one = String.fromCharCode(1);
      check("a refuse reply is catchable with the exact refusal text", text(out) === "caught:" + one + "restact-host-error" + one + "forbidden" + one + "not you", out);
    });
    await kase("a host reply is not catchable", async () => {
      const f = new Fwd({ reply: () => ({ k: "host" }) });
      const src = "function invoke(i) { try { compose('x', ''); return 'survived' } catch (e) { return 'caught' } }";
      const out = await run(env, idOf(9), src, f);
      check("a host reply ends the call as host-error the guest cannot catch", out.ok === false && out.error.code === "host-error", out);
    });
    // 5e6 iterations is past the first poll (256 ticks) and far below maxTicks 10000 on the in-process runner, measured.
    const loop = "function invoke() { var s = 0; for (var i = 0; i < 5000000; i++) s += i; return String(s) }";
    await kase("a stopping poll ends the loop as timeout", async () => {
      const f = new Fwd({ poll: () => ({ stop: true }) });
      const out = await run(env, idOf(4), loop, f);
      const { polls } = f.seen();
      check("the first poll fell due", polls[0] === 1, polls);
      check("stop gives timeout", out.ok === false && out.error.code === "timeout", out);
      check("nothing asked again after the stop", polls.length === 1, polls);
    });
    await kase("a go-on poll lets the loop finish", async () => {
      const f = new Fwd({ poll: () => ({ stop: false, k: 65536 }) });
      const out = await run(env, idOf(5), loop, f);
      const { polls } = f.seen();
      check("the poll was asked", polls.length >= 1 && polls[0] === 1, polls);
      check("the loop finished with its value", text(out) === "12499997500000", out);
    });
    await kase("two runs on one id share no guest state", async () => {
      const src = "function invoke() { globalThis.n = (globalThis.n || 0) + 1; return String(globalThis.n) }";
      const a = text(await run(env, idOf(6), src, new Fwd()));
      const b = text(await run(env, idOf(6), src, new Fwd()));
      check("two runs on one id share no guest state", a === "1" && b === "1", [a, b]);
    });
    return new Response(lines.join("\\n"));
  },
};
`;

test("the generated js child runs verbs on local workerd through a workerLoader binding", {
  timeout: 150_000,
}, async (t) => {
  const gen = ensureGen();
  assert.ok(existsSync(join(gen, "workerd", "js-child.js")), "gen/workerd/js-child.js is missing");
  assert.ok(existsSync(join(PKG, "src", "workerd", "code.ts")), "src/workerd/code.ts is missing");

  // A temp root, so the generated worker never lands in the repo. workerd takes wasm only as modules in its config; the
  // child's cores travel inside the bundle as base64, so none is listed here.
  const root = mkdtempSync(join(tmpdir(), "loader-worker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const srcFiles = files("src").filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !/^src\/(node|contract)\//.test(f),
  );
  const genFiles = files("gen").filter((f) => f.endsWith(".js"));
  for (const rel of [...srcFiles, ...genFiles]) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(PKG, rel), join(root, rel));
  }
  writeFileSync(join(root, "worker.js"), WORKER);
  const modules: [string, Kind][] = [
    ["worker.js", "esModule"],
    ...[...srcFiles, ...genFiles].map((f): [string, Kind] => [f, "esModule"]),
  ];

  let body = "";
  const code = await withWorkerd(
    root,
    modules,
    async (port, signal) => {
      body = await (await fetch(`http://127.0.0.1:${port}/`, { signal })).text();
      return !body.includes("FAIL");
    },
    {
      experimental: true,
      bindings: '(name = "LOADER", workerLoader = (id = "restact-w3b"))',
      timeoutMs: 60_000,
    },
  );
  assert.equal(code, 0, body);
  for (const want of [
    "ok the worker loader binding is present",
    "ok a plain verb returns its output",
    "ok compose reaches fwd.call as iface compose, with no trailing remainingMs",
    "ok compose's answer is the verb's value",
    "ok a log line reaches fwd.log",
    "ok a raw log line arrives unescaped",
    "ok a refuse reply is catchable with the exact refusal text",
    "ok a host reply ends the call as host-error the guest cannot catch",
    "ok stop gives timeout",
    "ok the loop finished with its value",
    "ok two runs on one id share no guest state",
  ])
    assert.ok(body.includes(want), `missing "${want}" in:\n${body}`);
});

// #314 W3c (W3b decisions section 6 "W3c" item 6): the wr and cc bundles load through the same workerLoader binding. wr runs
// the probe fixture on the JSPI wasm runner with fuel at most 10,000,000, and cc validates probe.wasm on the compiler. The
// artifact and the expected envelope come from the in-process driver on Node, so a cc failure does not hide a wr result.
// Same safety as above: no retire, the fuel-exhausting verb is bounded at 1,000,000, workerd is killed after 60 s.
const WASM_WORKER = (probe: unknown) => `
import { RpcTarget } from "cloudflare:workers";
import { childCode } from "./src/workerd/code.ts";
import { decodeEnvelope, encodeRun, encodeValidate } from "./src/wasmFrame.ts";
import * as wr from "./gen/workerd/wr-child.js";
import * as cc from "./gen/workerd/cc-child.js";

const PROBE = ${JSON.stringify(probe)};
const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const pick = (b) => ({ mainModule: b.mainModule, compatibilityDate: b.compatibilityDate, modules: b.modules, cores: b.cores });
const cc2 = childCode({ wr: pick(wr), cc: pick(cc) });
const cat = (...xs) => Uint8Array.from(xs.flatMap((x) => [...x]));

// No poll: the wasm runner reads no clock, so a child that asks the front for one fails the case.
class Fwd extends RpcTarget {
  #h; #calls = []; #logs = [];
  constructor(h = {}) { super(); this.#h = h; }
  async call(iface, fn, args) { this.#calls.push({ iface, fn, n: args.length, first: args[0] }); return { k: "ok", v: this.#h.call ? this.#h.call(iface, fn, args) : enc("") }; }
  log(line) { this.#logs.push(line); }
  seen() { return { calls: this.#calls, logs: this.#logs }; }
}

const idOf = (kind, n) => kind + ":" + cc2.build + ":loader-test:" + n;
const wrRun = (env, n, input, fwd, fuel = 10000000, opts = { kind: "wr" }) => {
  const entry = env.LOADER.get(idOf("wr", n), cc2.code("wr")).getEntrypoint("Runner", { limits: { cpuMs: 5000 } });
  const frame = encodeRun({ hash: PROBE.hash, fuel, memory: 16 * 1024 * 1024, artifact: unb64(PROBE.artifact), input });
  return entry.run(frame, fwd, opts);
};
const ccRun = (env, n, component, opts = { kind: "cc" }) => {
  const entry = env.LOADER.get(idOf("cc", n), cc2.code("cc")).getEntrypoint("Runner", { limits: { cpuMs: 20000 } });
  return entry.run(encodeValidate(component, 10 * 1024 * 1024), new Fwd(), opts);
};
const text = (o) => { if (!o.ok) throw new Error("expected ok, got " + JSON.stringify(o.error)); return dec(o.value); };

export default {
  async fetch(_req, env) {
    const lines = [];
    const check = (name, pass, detail) => lines.push((pass ? "ok " : "FAIL ") + name + (pass ? "" : " " + JSON.stringify(detail)));
    const kase = async (name, fn) => { try { await fn(); } catch (e) { lines.push("FAIL " + name + " threw " + ((e && e.stack) || e)); } };

    await kase("wr echoes its input", async () => {
      check("wr echoes its input", text(await wrRun(env, 1, cat(Uint8Array.of(0), enc("hi")), new Fwd())) === "hi");
    });
    await kase("wr compose", async () => {
      const f = new Fwd({ call: () => enc("kid") });
      const out = await wrRun(env, 2, cat(Uint8Array.of(5, 5), enc("child"), enc("xyz")), f);
      const { calls } = f.seen();
      check("wr compose reaches fwd.call with the verb and the input only", calls.length === 1 && calls[0].iface === "compose" && calls[0].fn === "invoke" && calls[0].n === 2 && calls[0].first === "child", calls);
      check("wr compose's answer is the verb's value", text(out) === "kid", out);
    });
    await kase("wr log", async () => {
      const f = new Fwd();
      const out = await wrRun(env, 3, cat(Uint8Array.of(6), enc("hello-log")), f);
      const { logs, calls } = f.seen();
      check("wr log line reaches fwd.log", out.ok && logs.length === 1 && JSON.stringify(logs[0]).includes("hello-log") && calls.length === 0, { logs, calls });
    });
    await kase("wr loop", async () => {
      const f = new Fwd();
      const out = await wrRun(env, 4, Uint8Array.of(1), f, 1000000);
      check("wr fuel-exhausting loop is cpu-budget, minted", out.ok === false && out.error.code === "cpu-budget" && out.error.minted === true, out);
      check("wr loop sent nothing to the front", f.seen().calls.length === 0);
    });
    await kase("wr two runs", async () => {
      const a = await wrRun(env, 5, Uint8Array.of(8), new Fwd());
      const b = await wrRun(env, 5, Uint8Array.of(8), new Fwd());
      check("wr two runs on one id share no guest state", a.ok && b.ok && hex(a.value) === "01000000" && hex(b.value) === "01000000", [a, b]);
    });
    await kase("wr refuses cc", async () => {
      const out = await wrRun(env, 6, Uint8Array.of(0), new Fwd(), 1000000, { kind: "cc" });
      check("wr isolate refuses another kind", out.ok === false, out);
    });
    await kase("cc validates", async () => {
      const out = await ccRun(env, 7, unb64(PROBE.component));
      if (!out.ok) throw new Error("expected ok, got " + JSON.stringify(out.error));
      const env2 = decodeEnvelope(out.value);
      check("cc envelope hash, imports and functions are the in-process compile's", env2.hash === PROBE.hash && JSON.stringify(env2.imports) === JSON.stringify(PROBE.imports) && JSON.stringify(env2.functions) === JSON.stringify(PROBE.functions), { hash: env2.hash, imports: env2.imports });
      check("cc envelope artifact is the in-process artifact", hex(env2.artifact) === hex(unb64(PROBE.artifact)));
    });
    await kase("cc refuses a core module", async () => {
      const out = await ccRun(env, 8, unb64(PROBE.notComponent));
      check("cc refuses not-a-component as invalid-component", out.ok === false && out.error.code === "invalid-component", out);
    });
    await kase("cc refuses wr", async () => {
      const out = await ccRun(env, 9, unb64(PROBE.component), { kind: "wr" });
      check("cc isolate refuses another kind", out.ok === false, out);
    });
    return new Response(lines.join("\\n"));
  },
};
`;

test("the generated wr and cc children run a wasm verb and a compile on local workerd through a workerLoader binding", {
  timeout: 150_000,
}, async (t) => {
  const gen = ensureGen();
  for (const f of ["wr-child.js", "cc-child.js"])
    assert.ok(existsSync(join(gen, "workerd", f)), `gen/workerd/${f} is missing`);
  const { env } = await compiledFixtures();
  const e = await (await compiledFixtures()).verbs.compile(fixture("probe"), { recompile: false });
  assert.ok(e.ok, "the probe must compile in process");
  const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
  const probe = {
    hash: (env.probe as { hash: string }).hash,
    artifact: b64(e.value.artifact),
    imports: e.value.imports,
    functions: e.value.functions,
    component: b64(fixture("probe")),
    notComponent: b64(fixture("not-a-component")),
  };

  const root = mkdtempSync(join(tmpdir(), "loader-worker-wasm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const srcFiles = files("src").filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !/^src\/(node|contract)\//.test(f),
  );
  const genFiles = files("gen").filter((f) => f.endsWith(".js"));
  for (const rel of [...srcFiles, ...genFiles]) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(PKG, rel), join(root, rel));
  }
  writeFileSync(join(root, "worker.js"), WASM_WORKER(probe));
  const modules: [string, Kind][] = [
    ["worker.js", "esModule"],
    ...[...srcFiles, ...genFiles].map((f): [string, Kind] => [f, "esModule"]),
  ];

  let body = "";
  const code = await withWorkerd(
    root,
    modules,
    async (port, signal) => {
      body = await (await fetch(`http://127.0.0.1:${port}/`, { signal })).text();
      return !body.includes("FAIL");
    },
    {
      experimental: true,
      bindings: '(name = "LOADER", workerLoader = (id = "restact-w3c"))',
      timeoutMs: 60_000,
    },
  );
  assert.equal(code, 0, body);
  for (const want of [
    "ok wr echoes its input",
    "ok wr compose reaches fwd.call with the verb and the input only",
    "ok wr compose's answer is the verb's value",
    "ok wr log line reaches fwd.log",
    "ok wr fuel-exhausting loop is cpu-budget, minted",
    "ok wr loop sent nothing to the front",
    "ok wr two runs on one id share no guest state",
    "ok wr isolate refuses another kind",
    "ok cc envelope hash, imports and functions are the in-process compile's",
    "ok cc envelope artifact is the in-process artifact",
    "ok cc refuses not-a-component as invalid-component",
    "ok cc isolate refuses another kind",
  ])
    assert.ok(body.includes(want), `missing "${want}" in:\n${body}`);
});
