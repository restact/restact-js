// ADR 0042 slice X6h: the external front under miniflare's API, the documented way to develop without a workerd
// configuration. miniflare 4.20260730.0 runs its own workerd (1.20260730.1), so the compatibility date is 2026-07-01.
// The server's containment proof is canned. At most 9 children at once, and no verb loops: a waiting one is in an import.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
// biome-ignore-all lint/suspicious/noExplicitAny: the replies are JSON from the worker, read by field
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Miniflare, type MiniflareOptions, Response as MiniflareResponse } from "miniflare";
import { CONNECT_FAILED } from "../src/external/texts.ts";
import {
  type CannedServer,
  frontModules,
  socketParent,
  startCanned,
} from "./external-e2e-helpers.ts";
import { deferred, type Server, startServer } from "./external-process-helpers.ts";
import { until, within } from "./external-server-helpers.ts";

const PARENT =
  process.platform === "linux" ? socketParent() : { skip: "the executor server needs linux" };
const SKIP = "skip" in PARENT ? PARENT.skip : false;

// /tree composes to depth 8 through the driver's own compose import. /call?form=... builds a driver of one form and
// runs one pass-through verb; /kept does the same with one driver that outlives the request.
const WORKER = `
import { waitUntil } from "cloudflare:workers";
import * as ext from "./src/workerd/external.ts";

const KEY = "k".repeat(32);
const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const PASS = "function invoke(input) { return input }";
const CHAIN =
  "function invoke(input) { var n = Number(input); " +
  "if (n < 8) return n + ',' + compose('v', String(n + 1)); " +
  "obj.getAt('/park', 'x'); return '8' }";
const events = [];
const onEvent = (e) => events.push({ kind: e.kind, classification: e.classification });
const answer = (o) => o.ok ? { ok: true, text: dec(o.value) } : { ok: false, code: o.error.code, message: o.error.message };

const forms = (env) => ({
  unix: { binding: env.EXECUTOR, uncontained: true },
  url: { url: env.EXECUTOR_URL, uncontained: true, trustedLocalUsers: true },
  "url-untrusted": { url: env.EXECUTOR_URL, uncontained: true },
  // A binding the test writes, over the global fetch: a binding to a loopback address sends the binding's own Host,
  // which the server refuses before its hello.
  "loopback-untrusted": {
    binding: { fetch: (u, init) => fetch(env.EXECUTOR_URL + new URL(u).pathname, init) },
    uncontained: true,
  },
});
const make = (env, form) => ext.createExternalDriver({ ...forms(env)[form], waitUntil, tenantKey: KEY, onEvent });
let kept;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/tree") {
      const driver = await make(env, "unix");
      const failures = [];
      const imports = {
        compose: {
          invoke: async (_name, input, { remainingMs }) => {
            const o = await driver.invoke(CHAIN, input, { deadlineMs: remainingMs, imports });
            if (o.ok) return o.value;
            failures.push(answer(o));
            throw new Error("the composed call failed");
          },
        },
        object: {
          getAt: async () => { await env.GATE.fetch("http://gate/park"); return undefined; },
        },
      };
      const o = await driver.invoke(CHAIN, enc("1"), { deadlineMs: 20000, imports });
      return Response.json({ ...answer(o), failures });
    }
    let driver;
    try {
      driver = url.pathname === "/kept" ? (kept ??= await make(env, "unix")) : await make(env, url.searchParams.get("form"));
    } catch (e) {
      return Response.json({ refused: true, name: e?.name, code: e?.code, message: String(e?.message) });
    }
    const o = await driver.invoke(PASS, enc("hello"), { deadlineMs: 10000 });
    return Response.json({ ...answer(o), events });
  },
};
`;

// The worker and the front as miniflare takes modules: it runs no TypeScript, so the types are stripped here.
function modules() {
  const all = { "worker.js": WORKER, ...frontModules() };
  return Object.entries(all).map(([name, source]) => ({
    type: "ESModule" as const,
    path: `/x6h/${name}`,
    contents: name.endsWith(".ts") ? stripTypeScriptTypes(source) : source,
  }));
}

// The workerd processes this test process has started and that still run.
const workerds = (): number[] =>
  readdirSync("/proc")
    .filter((d) => /^\d+$/.test(d))
    .filter((d) => {
      try {
        const stat = readFileSync(`/proc/${d}/stat`, "utf8");
        const close = stat.lastIndexOf(")");
        return (
          stat.slice(stat.indexOf("(") + 1, close) === "workerd" &&
          Number(stat.slice(close + 2).split(" ")[1]) === process.pid
        );
      } catch {
        return false;
      }
    })
    .map(Number);

describe("X6h the external front under miniflare", { skip: SKIP }, () => {
  let temp: string;
  let tempBefore: string | undefined;

  before(() => {
    // miniflare makes its directory under os.tmpdir(), which reads TMPDIR at each call: a directory of this run's own
    // shows what it leaves.
    temp = mkdtempSync(join(tmpdir(), "restact-x6h-tmp-"));
    tempBefore = process.env.TMPDIR;
    process.env.TMPDIR = temp;
  });
  after(() => {
    if (tempBefore === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tempBefore;
    if (temp) rmSync(temp, { recursive: true, force: true });
  });

  // One miniflare for the time of use(), then disposed, with nothing of it left.
  // Nothing here leaves the machine: cf: false takes the fixed placeholder for request.cf instead of downloading it,
  // and telemetry is off (also its default). miniflare's API runs no update check, and no persist option is set.
  async function withMiniflare(
    options: Partial<MiniflareOptions>,
    use: (get: (path: string) => Promise<any>) => Promise<void>,
  ): Promise<void> {
    const mf = new Miniflare({
      modules: modules(),
      modulesRoot: "/x6h",
      compatibilityDate: "2026-07-01",
      cf: false,
      telemetry: { enabled: false },
      ...options,
    } as MiniflareOptions);
    try {
      await within("miniflare to be ready", mf.ready, 30_000);
      assert.equal(workerds().length, 1, "miniflare started one workerd");
      await use(async (path) => {
        const res = await within(
          `${path} to answer`,
          mf.dispatchFetch(`http://front.test${path}`),
          30_000,
        );
        const body = await res.text();
        assert.ok(res.ok, `${path} answered ${res.status}: ${body.slice(0, 2000)}`);
        return JSON.parse(body);
      });
    } finally {
      await within("miniflare to dispose", mf.dispose(), 30_000);
    }
    // dispose() removes its directory without waiting for that.
    await until(
      "the temporary directory to be empty",
      () => readdirSync(temp).length === 0,
      10_000,
    );
    await until("no workerd process", () => workerds().length === 0, 10_000);
  }

  const external = (address: string) => ({ external: { address, http: {} } });

  test("X6h.01 a composition of depth 8 over the Unix socket holds 8 connections and returns whole", {
    timeout: 90_000,
  }, async () => {
    const canned: CannedServer = await startCanned({ size: 8, maxProcesses: 9 });
    const parked = deferred();
    const release = deferred();
    try {
      await withMiniflare(
        {
          serviceBindings: {
            EXECUTOR: external(`unix:${canned.socketPath}`),
            GATE: async () => {
              parked.resolve();
              await release.promise;
              return new MiniflareResponse("go");
            },
          },
        },
        async (get) => {
          const answer = get("/tree");
          answer.catch(() => {});
          try {
            await within(
              "the leaf to be parked",
              Promise.race([
                parked.promise,
                answer.then((r) => assert.fail(`answered before it parked: ${JSON.stringify(r)}`)),
              ]),
              20_000,
            );
            // The handshake's connection closes on a later turn.
            await until("8 open connections", () => canned.server.connections.open === 8);
            assert.equal(new Set(canned.jobs().map((j) => j.pid)).size, 8, "one child per level");
          } finally {
            release.resolve();
          }
          const r = await answer;
          assert.deepEqual(r, { ok: true, text: "1,2,3,4,5,6,7,8", failures: [] });
        },
      );
    } finally {
      release.resolve();
      await canned.end();
    }
  });

  test("X6h.02 loopback needs trustedLocalUsers: true on the front, by URL and by binding", {
    timeout: 90_000,
  }, async () => {
    const canned = await startCanned({ size: 2, maxProcesses: 2, loopback: true });
    try {
      const at = canned.server.address;
      assert.ok(typeof at !== "string", "the server listens on loopback");
      await withMiniflare(
        {
          bindings: { EXECUTOR_URL: `http://127.0.0.1:${at.port}` },
        },
        async (get) => {
          const ok = await get("/call?form=url");
          assert.equal(ok.ok, true, JSON.stringify(ok));
          assert.equal(ok.text, "hello");
          assert.equal(canned.jobs().length, 1, "the server ran the call");

          // The URL form is refused from the options, before any connection.
          const url = await get("/call?form=url-untrusted");
          assert.equal(url.refused, true, JSON.stringify(url));
          assert.equal(url.name, "TypeError");
          assert.ok(
            url.message.includes(
              "url: needs trustedLocalUsers: true; the URL form is for development only",
            ),
            url.message,
          );
          // A binding says nothing of where it leads, so there the server's hello does.
          const binding = await get("/call?form=loopback-untrusted");
          assert.equal(binding.code, "external-loopback", JSON.stringify(binding));
          assert.equal(canned.jobs().length, 1, "no job from a refused front");
        },
      );
    } finally {
      await canned.end();
    }
  });

  test("X6h.03 with the killed server's socket file in place the driver's next call is unavailable", {
    timeout: 90_000,
  }, async () => {
    const parent = socketParent() as { dir: string };
    const dir = mkdtempSync(join(parent.dir, "restact-x6h-"));
    let server: Server | undefined;
    try {
      chmodSync(dir, 0o700);
      const socketPath = join(dir, "x.sock");
      const s = await startServer(socketPath, "uncontained");
      server = s;
      await withMiniflare(
        { serviceBindings: { EXECUTOR: external(`unix:${socketPath}`) } },
        async (get) => {
          const ok = await get("/kept");
          assert.equal(ok.text, "hello", JSON.stringify(ok));
          assert.equal(s.jobs.length, 1, "this server ran the call");
          s.proc.kill("SIGKILL");
          await within("the server to end", s.exited);
          assert.ok(statSync(socketPath).isSocket(), "the socket file is still there");

          const r = await get("/kept");
          assert.equal(r.ok, false, JSON.stringify(r));
          assert.equal(r.code, "unavailable");
          assert.equal(r.message, CONNECT_FAILED);
          assert.deepEqual(r.events, [
            { kind: "backoff-entered", classification: "connect" },
            { kind: "start-failed", classification: "unreachable" },
          ]);
        },
      );
    } finally {
      try {
        await server?.end();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
