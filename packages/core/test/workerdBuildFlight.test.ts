// A cold build shared by two requests on the Dynamic Workers front (#707): the build runs under the driver's own limit, so
// it can settle after the request that started it has ended. The other request still gets its outcome, a later one is
// served, and the artifact is stored. Live: the core on createWorkerdDriver, with the executor and its compile child in a
// second service of one local workerd. The executor holds each compile until the test lets it go. Safety: the verb is a
// finite component, and workerd is stopped by withWorkerd, after 90 s at the latest.
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureGen } from "../../runner/test/helpers.ts";
import { withWorkerd } from "../../runner/test/smoke/workerd-serve.ts";

const packages = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REQUEST_MS = 6_000;

const FRONT = `
import { RpcTarget, waitUntil } from "cloudflare:workers";
import { createCore, memoryStore } from "./core/src/index.ts";
import { createWorkerdDriver } from "./runner/src/workerd/index.ts";

let core;
let miss = false;
let stored = 0;
const make = (env) => {
  const m = memoryStore();
  return createCore({
    basePath: "",
    runner: createWorkerdDriver({ executor: env.EXEC, RpcTarget, waitUntil, uncontained: true, budget: false }),
    trustedVerbs: true,
    objects: m.objects,
    verbs: m.verbs,
    artifacts: {
      get: async (key, opts) => (miss ? undefined : m.artifacts.get(key, opts)),
      // Real I/O first, as a store over the network does: a write in memory alone could land before the request ends.
      put: async (key, bytes, opts) => {
        await (await env.EXEC_TEST.fetch("http://executor/__test/hold")).arrayBuffer();
        await m.artifacts.put(key, bytes, opts);
        stored++;
      },
    },
    objectBinding: "implicit",
    requestTimeoutMs: ${REQUEST_MS},
    principal: {
      configured: true,
      identityFields: ["x-test-user"],
      challenge: 'Bearer realm="restact"',
      authenticate: async (req) => ({
        principal: { sub: req.headers.get("x-test-user"), roles: [], groups: [], scopes: [], claims: new Map() },
      }),
    },
  });
};
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/__test/miss") {
      miss = url.searchParams.get("on") === "1";
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/__test/stored") return Response.json({ stored });
    if (url.pathname.startsWith("/__test/")) return env.EXEC_TEST.fetch(req);
    core ??= make(env);
    return core.fetch(req, {}, null);
  },
};
`;

// The hold is a poll, since a promise made by one request must not be what another waits for.
const EXECUTOR = `
import { DurableObject, RpcTarget } from "cloudflare:workers";
import { defineExecutor } from "./runner/src/workerd/executor-script.ts";
import * as js from "./runner/gen/workerd/js-child.js";
import * as wr from "./runner/gen/workerd/wr-child.js";
import * as cc from "./runner/gen/workerd/cc-child.js";

let held = false;
let compiles = 0;
const wrapped = new WeakSet();
const holding = (r) => {
  if (r.status !== "admitted") return r;
  const proto = Object.getPrototypeOf(r.session);
  if (wrapped.has(proto)) return r;
  wrapped.add(proto);
  const run = proto.run;
  proto.run = async function (frame, bridge, cpuMs, kind, opts) {
    if (kind === "cc") {
      compiles++;
      while (held) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return run.call(this, frame, bridge, cpuMs, kind, opts);
  };
  return r;
};
export class Executor extends defineExecutor({ DurableObject, RpcTarget, bundles: { js, wr, cc } }) {
  async tryAdmit(a) { return holding(await super.tryAdmit(a)); }
  async admit(a) { return holding(await super.admit(a)); }
}
export default {
  fetch(req) {
    const url = new URL(req.url);
    const on = url.searchParams.get("on");
    if (on !== null) held = on === "1";
    return Response.json({ compiles });
  },
};
`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a waiter on a shared cold build gets its outcome after the leader's request has ended", {
  timeout: 150_000,
}, async (t) => {
  ensureGen();
  const list = (dir: string, end: string) =>
    (readdirSync(join(packages, dir), { recursive: true }) as string[])
      .filter((f) => f.endsWith(end) && !f.endsWith(".d.ts"))
      .map((f) => `${dir}/${f}`);
  // bearer.ts imports jose, which nothing here loads; src/node and src/contract need Node.
  const shared = [
    ...list("core/src", ".ts").filter((f) => f !== "core/src/bearer.ts"),
    ...list("runner/src", ".ts").filter((f) => !/^runner\/src\/(node|contract)\//.test(f)),
    ...list("runner/gen", ".js"),
  ];
  const component = readFileSync(join(packages, "runner/test/fixtures/wasm/probe.wasm"));

  const root = mkdtempSync(join(tmpdir(), "restact-flight-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const p of ["core", "runner"]) symlinkSync(join(packages, p), join(root, p));
  writeFileSync(join(root, "worker.js"), FRONT);
  writeFileSync(join(root, "executor.js"), EXECUTOR);

  type Answer = { status: number; body: string; at: number };
  type Round = {
    led: Answer;
    waited: Answer;
    later: Answer;
    compiles: number;
    stored: number;
  };
  const seen: Record<string, Round> = {};
  const code = await withWorkerd(
    root,
    ["worker.js", ...shared].map((f) => [f, "esModule"]),
    async (port, signal) => {
      const send = async (path: string, body?: BodyInit, type = "text/plain"): Promise<Answer> => {
        const r = await fetch(`http://127.0.0.1:${port}${path}`, {
          signal,
          headers: { "x-test-user": "alice", "content-type": type },
          ...(body === undefined ? {} : { method: "POST", body }),
        });
        return { status: r.status, body: await r.text(), at: performance.now() };
      };
      const compiles = async (hold = "") =>
        (JSON.parse((await send(`/__test/hold${hold}`)).body) as { compiles: number }).compiles;
      const stored = async () =>
        (JSON.parse((await send("/__test/stored")).body) as { stored: number }).stored;
      await send("/__test/miss?on=1"); // every call compiles unless it joins a build
      for (const leaderIs of ["waiting", "out of time"]) {
        // A component of its own for each round, so no round can join another's build.
        const verb = leaderIs.replaceAll(" ", "");
        const mark = new TextEncoder().encode(verb);
        const deployed = await send(
          `/act/modules?verb=alice%3A${verb}&kind=action&produces=text%2Fplain`,
          Buffer.concat([component, Uint8Array.of(0, mark.length + 1, mark.length), mark]),
          "application/wasm",
        );
        assert.equal(deployed.status, 201, deployed.body);
        const [compiled, puts] = [await compiles("?on=1"), await stored()];
        const from = performance.now();
        const leader = send(`/act/alice:${verb}`, "\0one");
        while ((await compiles()) === compiled) {
          assert.ok(performance.now() - from < 3_000, "the leader's compile did not start");
          await sleep(20);
        }
        // Late enough that the second request outlives the first by most of its own time.
        if (leaderIs === "out of time")
          await sleep(REQUEST_MS - 1_500 - (performance.now() - from));
        const waiter = send(`/act/alice:${verb}`, "\0two");
        await sleep(300); // the waiter joins
        if (leaderIs !== "waiting") await leader;
        await sleep(300); // workerd ends the leader's request
        await compiles("?on=0");
        const [led, waited] = await Promise.all([leader, waiter]);
        const built = (await compiles()) - compiled;
        for (let i = 0; i < 50 && (await stored()) === puts; i++) await sleep(20);
        const wrote = (await stored()) - puts;
        const later = await send(`/act/alice:${verb}`, "\0three");
        seen[leaderIs] = { led, waited, later, compiles: built, stored: wrote };
      }
      return true;
    },
    {
      experimental: true,
      files: ["executor.js"],
      timeoutMs: 90_000,
      bindings:
        '(name = "EXEC", durableObjectNamespace = (className = "Executor", serviceName = "exec")), (name = "EXEC_TEST", service = "exec")',
      services: `(name = "exec", worker = (
    compatibilityDate = "2026-10-01",
    modules = [(name = "executor.js", esModule = embed "executor.js"), ${shared.map((f) => `(name = "${f}", esModule = embed "${f}")`).join(", ")}],
    bindings = [(name = "LOADER", workerLoader = (id = "restact-flight"))],
    durableObjectNamespaces = [(className = "Executor", uniqueKey = "restact-flight-executor")],
    durableObjectStorage = (inMemory = void),
  ))`,
    },
  );
  assert.equal(code, 0);
  t.diagnostic(JSON.stringify(seen));
  assert.equal(seen.waiting?.led.status, 200);
  assert.equal(seen["out of time"]?.led.status, 504);
  for (const [leaderIs, s] of Object.entries(seen)) {
    const say = `the leader is ${leaderIs}`;
    assert.deepEqual([s.waited.status, s.waited.body], [200, "two"], say);
    assert.deepEqual([s.later.status, s.later.body], [200, "three"], `a later request, ${say}`);
    assert.equal(s.compiles, 1, `one compile for both requests, ${say}`);
    assert.equal(s.stored, 1, `the artifact is stored, ${say}`);
  }
});
