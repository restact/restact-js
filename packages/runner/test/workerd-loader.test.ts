// #314 W3b (ADR 0026 sections 1, 2, 5 and 7; W3b decisions section 6, item 7): the generated child bundle runs under the pinned
// local workerd (1.20261029.1, --experimental) through a workerLoader binding, as the hosted Dynamic Workers load it:
// childCode(...).code("js") is the getCode callback and the verb runs in the loaded isolate. Node only builds the config and
// reads the answers. Safety: every verb here is bounded (maxTicks of at most 10000, and the loop is finite), the harness
// kills workerd after 60 s, and this file never calls retire, because the real abortIsolate aborts the local process.
// Red until the bundle, src/workerd/code.ts and the entry exist. It needs no JSPI on Node: the verb runs in workerd.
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
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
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
  async call(iface, fn, args) { this.#calls.push({ iface, fn, n: args.length, first: args[0] }); return this.#h.call ? this.#h.call(iface, fn, args) : enc(""); }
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
    "ok stop gives timeout",
    "ok the loop finished with its value",
    "ok two runs on one id share no guest state",
  ])
    assert.ok(body.includes(want), `missing "${want}" in:\n${body}`);
});
