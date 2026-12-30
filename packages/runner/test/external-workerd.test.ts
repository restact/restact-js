// ADR 0042 slice X3c, live: the external front and its construction wrapper inside the pinned workerd 1.20261029.1
// (bare, no wrangler), reaching an executor over an external service on a unix socket and over a service binding to a
// scripted Worker server. Safety: verbs are pass-throughs or scripted builds, each test is bound by withWorkerd's 60 s, the sockets
// live in a fresh 0700 directory under $XDG_RUNTIME_DIR that is removed after, and workerd is stopped by withWorkerd with child.kill(), and the stale-socket listener is killed with its process group in an after hook.
// Run it under the repo's safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300.
// biome-ignore-all lint/suspicious/noExplicitAny: the replies are JSON from the worker, read by field
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { socketParent } from "./external-e2e-helpers.ts";
import { ensureGen, PKG } from "./helpers.ts";
import { withWorkerd } from "./smoke/workerd-serve.ts";

type Kind = "esModule" | "wasm" | "data" | "json";
const files = (dir: string): string[] =>
  readdirSync(join(PKG, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  );

const PARENT =
  process.platform === "linux"
    ? socketParent()
    : { skip: "the live external-front checks need linux" };
const SKIP = "skip" in PARENT ? PARENT.skip : false;
const RUNTIME = "dir" in PARENT ? PARENT.dir : undefined;

// The pinned workerd text for a connect with nothing behind it, and for a call made at global scope.
const NETWORK_LOST = "Network connection lost.";
const GLOBAL_SCOPE = "Disallowed operation called within global scope";

// The front. /driver builds a driver and reports how it ended; /handler goes through the construction wrapper and runs
// one pass-through verb. The namespace import keeps a missing createExternalHandler from failing the module's link, so
// the precondition below, not workerd, names what is missing.
const FRONT = `
import { env, waitUntil } from "cloudflare:workers";
import * as ext from "./src/workerd/external.ts";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const KEY = "k".repeat(32);
const opts = (e) => ({ binding: e.EXECUTOR, waitUntil, tenantKey: KEY });
const refusal = (e) => ({ ok: false, name: e?.name, code: e?.code, message: String(e?.message), values: e?.refusal?.values });

// Global scope on purpose: workerd refuses random-number work here, so the driver must refuse, not hang.
let early;
try {
  early = ext.createExternalDriver(opts(env)).then(() => ({ ok: true }), refusal);
} catch (e) {
  early = Promise.resolve(refusal(e));
}

const handler = ext.createExternalHandler((e) => ({
  driver: {
    ...opts(e),
    onEvent: (ev) =>
      events.push({ kind: ev.kind, classification: ev.classification, ...(ev.kind === "protocol-breach" ? { dropped: ev.dropped } : {}) }),
  },
  app: (runner) => ({
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.startsWith("/breach")) {
        // "/breach2" makes two calls of this one request, "/breach1" one.
        const calls = await Promise.all(
          Array.from({ length: Number(path.slice(7)) }, async () => {
            const t0 = Date.now();
            const o = await runner.invoke("function invoke(i) { return i }", enc("x"), { deadlineMs: 5000 });
            return { ok: o.ok, code: o.error?.code, ms: Date.now() - t0 };
          }),
        );
        return Response.json(calls);
      }
      const out = await runner.invoke("function invoke(i) { return i }", enc("hello"), { deadlineMs: 5000 });
      return Response.json({ ok: out.ok, text: out.ok ? dec(out.value) : undefined, error: out.ok ? undefined : out.error, containment: runner.containment });
    },
  }),
}));
const events = [];

export default {
  async fetch(req, e, ctx) {
    const path = new URL(req.url).pathname;
    if (path === "/early") return Response.json(await early);
    if (path === "/unbound") {
      try {
        await ext.createExternalDriver({ ...opts(e), waitUntil: ctx.waitUntil });
        return Response.json({ ok: true });
      } catch (err) {
        return Response.json(refusal(err));
      }
    }
    if (path === "/driver") {
      try {
        const d = await ext.createExternalDriver(opts(e));
        return Response.json({ ok: true, containment: d.containment });
      } catch (err) {
        return Response.json(refusal(err));
      }
    }
    if (path === "/url") {
      // The URL form: the driver reads globalThis.fetch at construction, so this call is the one that must reach the Node server.
      try {
        const d = await ext.createExternalDriver({ url: e.EXECUTOR_URL, trustedLocalUsers: true, waitUntil, tenantKey: KEY });
        return Response.json({ ok: true, containment: d.containment });
      } catch (err) {
        return Response.json(refusal(err));
      }
    }
    if (path === "/handler" || path.startsWith("/breach")) {
      const res = await handler.fetch(req, e, ctx);
      const body = await res.text();
      return Response.json({ status: res.status, retryAfter: res.headers.get("Retry-After"), contentType: res.headers.get("Content-Type"), body, events });
    }
    return new Response("unknown " + path, { status: 404 });
  },
};
`;

// A scripted executor server as a second Worker: it answers the upgrade with a WebSocketPair, sends a hello made from
// this front's own pinned values, reads one job and answers done with the job's input bytes. HELLO_DELAY_MS delays the
// hello of the first connection only, which is the front's handshake.
const SCRIPTED = `
import * as gen from "./gen/integrity.js";
import { runnerVersion } from "./gen/version.js";
import { createStreamReader } from "./src/external/stream.ts";
import { encodeServerHello, selectFromFront } from "./src/external/wire.ts";
import { encodeDone } from "./src/process/frames.ts";

let released = false;
let connections = 0;
const hello = {
  wire: 1, runnerVersion, auth: "none", transport: "unix", pin: gen.pin, integrityDigest: gen.integrityDigest,
  memoryLimitBytes: 1073741824, maxMemoryBytes: 536870912, maxComponentBytes: 2097152, maxOutputBytes: 67108850,
  containment: { preset: "bubblewrap", presetVersion: "0.11.0", reach: "test", uncontained: false, notContained: [] },
};

export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname === "/release") {
      released = true;
      return new Response(null);
    }
    if (req.headers.get("Upgrade") !== "websocket") return new Response("not an upgrade", { status: 404 });
    const first = connections++ === 0;
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.binaryType = "arraybuffer";
    const reader = createStreamReader("server-job");
    const send = (e) => { if (!e.ok) throw new Error("encode " + e.why); server.send(e.bytes); };
    server.addEventListener("message", async (ev) => {
      reader.push(new Uint8Array(ev.data));
      const r = reader.next();
      if (r.k !== "frame") return;
      const j = selectFromFront(r.frame, { k: "job" });
      if (j.k !== "job") return server.close(1008, "bad job");
      if (j.job.op.k === "compile") {
        while (!released) await new Promise(resolve => setTimeout(resolve, 10));
        const value = { artifact: new TextEncoder().encode("abc"), imports: [], functions: [],
          artifactSha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" };
        send(encodeDone({ ok: true, value }, "envelope"));
        return server.close(1000, "done");
      }
      // A frame of no known type: length 5, type 0x7f, id 0.
      if (env.BREACH) return server.send(new Uint8Array([5, 0, 0, 0, 0x7f, 0, 0, 0, 0]));
      send(encodeDone({ ok: true, value: j.job.op.input }, "bytes"));
      server.close(1000, "done");
    });
    const delay = first ? Number(env.HELLO_DELAY_MS) : 0;
    setTimeout(() => send(encodeServerHello(hello)), delay);
    return new Response(null, { status: 101, webSocket: client });
  },
};
`;

function needHandler(): void {
  // Without it every case below would run against a worker that cannot build the wrapper, and fail for that reason.
  assert.ok(
    existsSync(join(PKG, "src", "external", "handler.ts")),
    "src/external/handler.ts is missing: the construction wrapper is not written",
  );
}

type Reply = Record<string, any>;
type Rig = {
  // The capnp text of the "restact-executor" service the front's EXECUTOR binding names.
  executor: string;
  extraFiles?: string[];
  compile?: boolean;
  timeoutMs?: number;
  // The URL form's target: a text binding EXECUTOR_URL, and an outbound service that may reach loopback.
  url?: string;
};

// Starts workerd with the front and the executor service, runs the paths in order, and returns each JSON answer.
async function runFront(
  t: TestContext,
  rig: Rig,
  paths: string[],
  at?: (path: string, port: number) => Promise<Reply>,
) {
  const gen = ensureGen();
  assert.ok(existsSync(join(gen, "version.js")), "gen/version.js is missing");
  const root = mkdtempSync(join(RUNTIME as string, "restact-x3-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const srcFiles = files("src").filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !/^src\/(node|contract)\//.test(f),
  );
  const genFiles = files("gen").filter((f) => f.endsWith(".js"));
  for (const rel of [...srcFiles, ...genFiles]) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(PKG, rel), join(root, rel));
  }
  if (rig.compile) {
    for (const file of files("../core/src")) {
      if (!file.endsWith(".ts") || file.includes("/contract/")) continue;
      const rel = file.slice(3);
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      cpSync(join(PKG, file), join(root, rel));
      srcFiles.push(rel);
    }
  }
  writeFileSync(join(root, "worker.js"), rig.compile ? COMPILE : FRONT);
  writeFileSync(join(root, "scripted-main.js"), SCRIPTED);
  const shared: [string, Kind][] = [...srcFiles, ...genFiles].map((f) => [f, "esModule"]);
  const got: Record<string, Reply> = {};
  let failure = "";
  const code = await withWorkerd(
    root,
    [["worker.js", "esModule"], ...shared],
    async (port, signal) => {
      for (const path of paths) {
        if (at) {
          got[path] = await at(path, port);
          continue;
        }
        const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal });
        const body = await res.text();
        if (!res.ok) {
          failure = `${path} answered ${res.status}: ${body.slice(0, 2000)}`;
          return false;
        }
        got[path] = JSON.parse(body) as Reply;
      }
      return true;
    },
    {
      bindings:
        '(name = "EXECUTOR", service = "restact-executor")' +
        (rig.url ? `, (name = "EXECUTOR_URL", text = "${rig.url}")` : ""),
      services: rig.url
        ? `${rig.executor}, (name = "local", network = (allow = ["local"]))`
        : rig.executor,
      globalOutbound: rig.url ? "local" : undefined,
      files: ["scripted-main.js", ...(rig.extraFiles ?? [])],
      timeoutMs: rig.timeoutMs ?? 60_000,
    },
  );
  assert.equal(code, 0, failure || JSON.stringify(got));
  return got;
}

function socketDir(t: TestContext): string {
  const dir = mkdtempSync(join(RUNTIME as string, "restact-x3-"));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const external = (address: string): string =>
  `(name = "restact-executor", external = (address = "unix:${address}", http = ()))`;

// The scripted Worker as the executor service, with the hello delay as a text binding.
function scripted(delayMs: number, breach = false): string {
  const shared = [...files("src"), ...files("gen")].filter(
    (f) =>
      (f.endsWith(".js") || (f.endsWith(".ts") && !f.endsWith(".d.ts"))) &&
      !/^src\/(node|contract)\//.test(f),
  );
  const modules = [["scripted-main.js", "esModule"], ...shared.map((f) => [f, "esModule"])]
    .map(([n, k]) => `(name = "${n}", ${k} = embed "${n}")`)
    .join(", ");
  return (
    '(name = "restact-executor", worker = (compatibilityDate = "2026-10-01", modules = [' +
    modules +
    '], bindings = [(name = "HELLO_DELAY_MS", text = "' +
    delayMs +
    '")' +
    (breach ? ', (name = "BREACH", text = "1")' : "") +
    "]))"
  );
}

const body503 = (r: Reply): void => {
  assert.equal(r.status, 503);
  assert.equal(r.contentType, "application/problem+json");
  assert.equal(r.retryAfter, "1");
  const parsed = JSON.parse(r.body) as Record<string, unknown>;
  assert.equal(parsed.restact_code, "unavailable");
  // The refusal's text reaches onEvent only, never the response.
  assert.doesNotMatch(r.body, /restact:|Cause:|Fix:|Network connection lost/);
};

test("X3c.08L a driver built at global scope refuses with external-global-scope and quotes workerd's own text", {
  skip: SKIP,
  timeout: 90_000,
}, async (t) => {
  needHandler();
  const dir = socketDir(t);
  const got = await runFront(t, { executor: external(join(dir, "none.sock")) }, ["/early"]);
  const r = got["/early"] as Reply;
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.code, "external-global-scope");
  assert.ok(String(r.message).includes(GLOBAL_SCOPE), `the cause quotes workerd: ${r.message}`);
});

test("X3c.09L a missing socket file is external-unreachable, and the wrapper answers 503 with Retry-After 1", {
  skip: SKIP,
  timeout: 90_000,
}, async (t) => {
  needHandler();
  const dir = socketDir(t);
  const got = await runFront(t, { executor: external(join(dir, "none.sock")) }, [
    "/driver",
    "/handler",
  ]);
  const d = got["/driver"] as Reply;
  assert.equal(d.ok, false, JSON.stringify(d));
  assert.equal(d.code, "external-unreachable");
  // Measured on 1.20261029.1: a path with no file gives workerd's "internal error" with a reference, where a stale
  // file gives "Network connection lost." (next test). The plan expected the second text for both.
  assert.match(String(d.message), /"internal error; reference = [0-9a-z]+"/, d.message);
  assert.match(String(d.values?.reference), /^[0-9a-z]+$/, "the reference is kept as a value");
  body503(got["/handler"] as Reply);
  const events = (got["/handler"] as Reply).events as { kind: string; classification: string }[];
  assert.deepEqual(events, [{ kind: "start-failed", classification: "external-unreachable" }]);
});

test("X3c.09bL a stale socket file left by a killed listener gives the same refusal", {
  skip: SKIP,
  timeout: 90_000,
}, async (t) => {
  needHandler();
  const dir = socketDir(t);
  const path = join(dir, "stale.sock");
  // A listener in its own process group, killed outright so its socket file stays behind with nothing listening.
  const child: ChildProcess = spawn(
    process.execPath,
    [
      "-e",
      "require('node:net').createServer().listen(process.argv[1], () => console.log('up'))",
      path,
    ],
    { detached: true, stdio: ["ignore", "pipe", "inherit"] },
  );
  const reap = (): void => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch {
      // already gone
    }
  };
  t.after(reap);
  await new Promise<void>((resolve, reject) => {
    const bound = setTimeout(
      () => reject(new Error("the listener did not come up in 10 s")),
      10_000,
    );
    child.once("error", reject);
    child.stdout?.once("data", () => {
      clearTimeout(bound);
      resolve();
    });
  });
  const ended = new Promise<void>((r) => child.once("exit", () => r()));
  reap();
  await Promise.race([
    ended,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error("the listener did not end in 10 s")), 10_000),
    ),
  ]);
  assert.ok(existsSync(path), "the stale socket file is still there");
  const got = await runFront(t, { executor: external(path) }, ["/driver", "/handler"]);
  const d = got["/driver"] as Reply;
  assert.equal(d.code, "external-unreachable", JSON.stringify(d));
  assert.ok(String(d.message).includes(NETWORK_LOST), d.message);
  body503(got["/handler"] as Reply);
});

test("X3c.10L a server that answers 404 to everything is external-upgrade with its status and its text", {
  skip: SKIP,
  timeout: 90_000,
}, async (t) => {
  needHandler();
  const dir = socketDir(t);
  const path = join(dir, "x.sock");
  let hits = 0;
  const server: Server = createServer((_req, res) => {
    hits++;
    res.statusCode = 404;
    res.end("nope");
  });
  t.after(
    () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  const got = await runFront(t, { executor: external(path) }, ["/driver", "/handler"]);
  const d = got["/driver"] as Reply;
  assert.equal(d.ok, false, JSON.stringify(d));
  assert.equal(d.code, "external-upgrade");
  assert.equal(d.values?.status, 404);
  assert.ok(String(d.message).includes("it answers HTTP but is not an executor server"), d.message);
  // The intercept fired: the front reached this server, so the refusal is about its answer and not about a missing socket.
  assert.ok(hits >= 1, "the 404 server was asked");
  body503(got["/handler"] as Reply);
});

test("workerd refuses an unbound ctx.waitUntil at driver construction", {
  skip: SKIP,
}, async (t) => {
  const got = await runFront(t, { executor: scripted(0) }, ["/unbound"]);
  assert.equal(got["/unbound"]?.name, "TypeError");
  assert.match(got["/unbound"]?.message, /waitUntil threw/);
});

test("X3c.11L a scripted Worker server: construction resolves and invoke returns the input", {
  skip: SKIP,
  timeout: 90_000,
}, async (t) => {
  needHandler();
  const got = await runFront(t, { executor: scripted(0) }, ["/driver", "/handler"]);
  const d = got["/driver"] as Reply;
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.equal(d.containment.preset, "bubblewrap");
  const h = got["/handler"] as Reply;
  assert.equal(h.status, 200, JSON.stringify(h));
  const out = JSON.parse(h.body) as Reply;
  assert.equal(out.ok, true, h.body);
  assert.equal(out.text, "hello");
  assert.deepEqual(h.events, []);
});

test("X3c.11bL a first request dropped at 200 ms leaves a second one at 300 ms awaiting the same construction", {
  skip: SKIP,
  timeout: 90_000,
}, async (t) => {
  needHandler();
  let second: Reply = {};
  let tookMs = Infinity;
  await runFront(t, { executor: scripted(2_000) }, ["/handler"], async (path, port) => {
    const url = `http://127.0.0.1:${port}${path}`;
    const first = fetch(url, { signal: AbortSignal.timeout(200) }).then(
      () => "answered",
      () => "aborted",
    );
    await new Promise((r) => setTimeout(r, 300));
    const t0 = performance.now();
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    tookMs = performance.now() - t0;
    second = JSON.parse(await res.text()) as Reply;
    assert.equal(await first, "aborted", "the first request was dropped before the hello");
    return second;
  });
  assert.equal(second.status, 200, JSON.stringify(second));
  assert.equal((JSON.parse(second.body as string) as Reply).text, "hello");
  // The hello of the shared construction arrives at 2 s, so the second request waited for it; a handler that built its
  // own construction per request would answer at once.
  assert.ok(
    tookMs > 1_500,
    `the second request did not wait for the shared construction: ${tookMs} ms`,
  );
  assert.ok(tookMs < 5_000, `the second request settled in ${tookMs} ms`);
});

test("X6e.03 breaches inside one second reach onEvent once, and the next one counts what was held back", {
  skip: SKIP,
  timeout: 90_000,
}, async (t) => {
  needHandler();
  const got = await runFront(
    t,
    { executor: scripted(0, true) },
    ["/breach2", "/breach1"],
    async (path, port) => {
      // Past the one-second window of the first event.
      if (path === "/breach1") await new Promise((r) => setTimeout(r, 1_500));
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        signal: AbortSignal.timeout(10_000),
      });
      return JSON.parse(await res.text()) as Reply;
    },
  );
  const events = (path: string) =>
    ((got[path] as Reply).events as { kind: string; dropped?: number }[])
      .filter((e) => e.kind === "protocol-breach")
      .map((e) => e.dropped);
  const two = got["/breach2"] as Reply;
  assert.equal(two.status, 200, JSON.stringify(two));
  const calls = JSON.parse(two.body as string) as { ok: boolean; code?: string; ms: number }[];
  assert.equal(calls.length, 2, two.body);
  for (const c of calls) {
    assert.deepEqual([c.ok, c.code], [false, "host-error"], two.body);
    assert.ok(c.ms < 1_000, `the breach ended the call after ${c.ms} ms`);
  }
  assert.deepEqual(events("/breach2"), [0], "one event for two breaches of one request");
  assert.deepEqual(events("/breach1"), [0, 1], "the third event counts the second");
});

test("X3d.04L the URL form reaches a Node server that answers 302, and a redirect is refused, never followed", {
  skip: SKIP,
  timeout: 90_000,
}, async (t) => {
  needHandler();
  const dir = socketDir(t);
  const seen: { url?: string; upgrade?: string }[] = [];
  const server: Server = createServer((req, res) => {
    seen.push({ url: req.url, upgrade: req.headers.upgrade });
    res.statusCode = 302;
    res.setHeader("Location", "/elsewhere");
    res.end();
  });
  t.after(
    () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as { port: number };
  const got = await runFront(
    t,
    // The EXECUTOR binding stays declared (the front's other paths need it) but points at nothing; /url never uses it.
    { executor: external(join(dir, "unused.sock")), url: `http://127.0.0.1:${port}` },
    ["/url"],
  );
  const r = got["/url"] as Reply;
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.code, "external-upgrade");
  assert.equal(r.values?.status, 302);
  // The intercept fired and the redirect was not followed: exactly one request, to the fixed path.
  assert.equal(seen.length, 1, JSON.stringify(seen));
  assert.equal(seen[0]?.url, "/restact-executor");
  assert.equal(seen[0]?.upgrade?.toLowerCase(), "websocket");
});

// Drive the core's actual flight and store path. Node consumes the leader's response before starting
// the waiter. Only a lookup that joins an existing flight releases the scripted compile.
const COMPILE = `
import { waitUntil } from "cloudflare:workers";
import { artifactOf } from "./core/src/artifact.ts";
import { createExternalHandler } from "./src/workerd/external.ts";

let stored, puts = 0, holds = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const artifacts = {
  async get() {},
  async put(key, bytes) {
    puts++;
    // Cross an I/O turn after the socket closes, as a remote store would.
    await sleep(100);
    stored = new TextDecoder().decode(bytes);
  }
};
export default createExternalHandler(e => ({
  driver: {
    binding: e.EXECUTOR, tenantKey: "k".repeat(32),
    waitUntil(build) { holds++; waitUntil(build); },
  },
  app(runner) {
    const driver = runner.wasmVerbs;
    class Builds extends Map {
      get(key) {
        const flight = super.get(key);
        if (flight && !this.released) {
          this.released = true;
          void e.EXECUTOR.fetch("https://executor/release");
        }
        return flight;
      }
    }
    const builds = new Builds();
    const rec = { pattern: "/x", name: "run", code: new Uint8Array([0,97,115,109]),
      artifactHashes: [{ pin: driver.pin, sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" }] };
    return { async fetch(req) {
      const path = new URL(req.url).pathname;
      // Construct the cached driver on a different request from the compile.
      if (path === "/warm") {
        const probes = holds;
        holds = 0;
        return Response.json({ probes });
      }
      if (path === "/stored") {
        for (let i = 0; i < 100 && builds.size; i++) await sleep(20);
        return Response.json({ stored, puts, holds, pending: builds.size });
      }
      const leader = path === "/leader";
      const at = performance.now() + (leader ? 500 : 3000);
      const dl = { at, expired: () => performance.now() >= at, gate: f => f() };
      const result = await artifactOf({ wasm: { driver, artifacts, builds }, dl,
        executors: { begin: () => ({ id: "compile", end() {} }) } }, rec, at, true);
      return Response.json({ status: result.status, art: result.art && new TextDecoder().decode(result.art), pending: builds.size });
    }};
  }
}));
`;

test("shared compile outlives the leader and stores the artifact", { skip: SKIP }, async (t) => {
  const got = await runFront(t, { executor: scripted(0), compile: true }, [
    "/warm",
    "/leader",
    "/waiter",
    "/stored",
  ]);
  assert.deepEqual(got["/warm"], { probes: 1 });
  assert.deepEqual(got["/leader"], { status: 504, pending: 1 });
  assert.equal(got["/waiter"]?.art, "abc", JSON.stringify(got));
  assert.deepEqual(got["/stored"], { stored: "abc", puts: 1, holds: 1, pending: 0 });
});
