// ADR 0042 slice X6: the driver contract suite run by the external front inside the pinned workerd (bare, no wrangler),
// against an executor server whose containment proof alone is canned, over its Unix socket. At most 4 children at once.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 480
// biome-ignore-all lint/suspicious/noExplicitAny: the replies are JSON from the worker, read by field
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { contractChecks } from "../src/contract/index.ts";
import { createExternalDriver, type ExternalDriver } from "../src/external/driver.ts";
import {
  type CannedServer,
  frontModules,
  socketParent,
  startCanned,
} from "./external-e2e-helpers.ts";
import { frontBinding, until } from "./external-server-helpers.ts";
import { bytes, verb } from "./invoke-helpers.ts";
import { withWorkerd } from "./smoke/workerd-serve.ts";
import { fixture } from "./wasm-contract.ts";

const PARENT =
  process.platform === "linux" ? socketParent() : { skip: "the executor server needs linux" };
const SKIP = "skip" in PARENT ? PARENT.skip : false;
const CHECKS = 29;
const COLD = [
  "p1-signal-invoke-cold",
  "p1-signal-validate-cold",
  "p1-signal-compile-cold",
  "p1-signal-wasm-invoke-cold",
];
const FIX =
  "start the executor server without uncontained: true, under a preset (bubblewrap or uid) or under a launcher of your own that passes the reach test";

// /ids lists the suite's checks, /check/<id> runs one against a driver of its own, and /refused builds a front that did
// not opt in to an uncontained server.
const WORKER = `
import { contractChecks } from "./src/contract/index.ts";
import { waitUntil } from "cloudflare:workers";
import * as ext from "./src/workerd/external.ts";

const KEY = "k".repeat(32);
const make = (binding) => ext.createExternalDriver({ binding, waitUntil, tenantKey: KEY, uncontained: true, onEvent: () => {} });

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === "/ids") return Response.json(contractChecks.map((c) => c.id));
    if (path === "/refused") {
      try {
        await ext.createExternalDriver({ binding: env.EXECUTOR, waitUntil, tenantKey: KEY, onEvent: () => {} });
        return Response.json({ ok: true });
      } catch (e) {
        return Response.json({ ok: false, code: e?.code, message: String(e?.message) });
      }
    }
    const check = contractChecks.find((c) => path === "/check/" + c.id);
    if (!check) return new Response("unknown " + path, { status: 404 });
    let held = 0; // calls that met the closed gate
    const makeGated = async (gate) => {
      let gated = false;
      let open = false;
      gate.then(() => { open = true; });
      const driver = await make({
        fetch: async (url, init) => {
          if (gated && !open) {
            held++;
            await gate;
          }
          return env.EXECUTOR.fetch(url, init);
        },
      });
      gated = true;
      return driver;
    };
    const result = await check.run(() => make(env.EXECUTOR), { concurrency: 4, makeGated });
    return Response.json({ ...result, held });
  },
};
`;

// Starts workerd with the worker above and the server's socket as its EXECUTOR binding, for as long as use() runs.
async function inWorkerd(
  socketPath: string,
  timeoutMs: number,
  use: (get: (path: string) => Promise<any>) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join((PARENT as { dir: string }).dir, "restact-x6-root-"));
  try {
    const modules = { "worker.js": WORKER, ...frontModules() };
    for (const [name, source] of Object.entries(modules)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), source);
    }
    let failure: unknown;
    const code = await withWorkerd(
      root,
      Object.keys(modules).map((n) => [n, "esModule"]),
      async (port, signal) => {
        try {
          await use(async (path) => {
            const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal });
            const body = await res.text();
            assert.ok(res.ok, `${path} answered ${res.status}: ${body.slice(0, 2000)}`);
            return JSON.parse(body);
          });
          return true;
        } catch (e) {
          failure = e;
          return false;
        }
      },
      {
        bindings: '(name = "EXECUTOR", service = "restact-executor")',
        services: `(name = "restact-executor", external = (address = "unix:${socketPath}", http = ()))`,
        timeoutMs,
      },
    );
    if (failure !== undefined) throw failure;
    assert.equal(code, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const inProc = (pid: number): boolean => {
  try {
    readFileSync(`/proc/${pid}/stat`);
    return true;
  } catch {
    return false;
  }
};

describe("X6e the external front inside workerd against a real server", { skip: SKIP }, () => {
  let canned: CannedServer;

  before(async () => {
    canned = await startCanned({ size: 4, maxProcesses: 4 });
  });
  after(async () => {
    await canned?.end();
  });

  test("X6e.01 the contract suite in the Worker: every check passes", {
    timeout: 420_000,
  }, async (t) => {
    await inWorkerd(canned.socketPath, 400_000, async (get) => {
      const ids = (await get("/ids")) as string[];
      assert.equal(ids.length, CHECKS);
      assert.deepEqual(
        ids,
        contractChecks.map((c) => c.id),
      );
      const results: { id: string; status: string; message: string; held: number; took: number }[] =
        [];
      const from = performance.now();
      // One request at a time: the server's four children are one check's.
      for (const id of ids) {
        const at = performance.now();
        const r = await get(`/check/${id}`);
        results.push({ ...r, took: performance.now() - at });
      }
      const slowest = results.toSorted((a, b) => b.took - a.took)[0];
      t.diagnostic(
        `X6e.01 ${results.length} checks in ${Math.round(performance.now() - from)} ms; slowest ${slowest?.id} ${Math.round(slowest?.took ?? 0)} ms`,
      );
      assert.deepEqual(
        results.map((r) => [r.id, r.status]),
        ids.map((id) => [id, "pass"]),
        results
          .filter((r) => r.status !== "pass")
          .map((r) => r.message)
          .join("\n"),
      );
      // A gate that held nothing would let a cold check pass without a cold stage.
      assert.deepEqual(
        results.filter((r) => r.held > 0).map((r) => [r.id, r.held]),
        COLD.map((id) => [id, 1]).toSorted(
          (a, b) => ids.indexOf(a[0] as string) - ids.indexOf(b[0] as string),
        ),
      );
    });
    assert.ok(canned.jobs().length > 0, "the server's children ran the checks");
  });

  test("X6e.02 a front without uncontained: true refuses the server", {
    timeout: 90_000,
  }, async () => {
    await inWorkerd(canned.socketPath, 60_000, async (get) => {
      const r = await get("/refused");
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.equal(r.code, "external-uncontained");
      assert.ok(r.message.includes(FIX), r.message);
    });
  });

  // Last: it closes the server.
  test("X6e.05 the closed server leaves no child and an empty socket directory", {
    timeout: 60_000,
  }, async () => {
    const pids = canned.pids();
    assert.ok(pids.length > 0, "children were recorded");
    await canned.server.close();
    // Before end(), which would reap the children and remove the directory itself.
    await until(
      `none of ${pids.length} children to be alive`,
      () => pids.every((p) => !inProc(p)),
      1_000,
    );
    assert.deepEqual(readdirSync(dirname(canned.socketPath)), []);
  });
});

// The later X6 rows read the helper's job record, so what it says is held here.
test("X6e.06 the canned server records each job's kind and tenant, and drops a call that reached no child", {
  skip: SKIP,
  timeout: 90_000,
}, async () => {
  let open = (_: unknown): void => {};
  const parked = new Promise<unknown>((resolve) => {
    open = resolve;
  });
  const answer = { tag: "text", val: "v" };
  let asked = false;
  // One child at most, so a parked call keeps every later one queued.
  const canned = await startCanned({ size: 1, maxProcesses: 1 });
  const binding = frontBinding(canned.socketPath);
  let d: ExternalDriver | undefined;
  try {
    d = await createExternalDriver({
      binding,
      waitUntil: () => {},
      tenantKey: "k".repeat(32),
      uncontained: true,
      onEvent: () => {},
    });
    const driver = d;
    const echo = (tenant: string, signal?: AbortSignal) =>
      driver.invoke(verb("return input"), bytes("same"), {
        deadlineMs: 20_000,
        tree: { token: "t", tenant },
        ...(signal && { signal }),
      });
    const [alice, bob] = ["a".repeat(32), "b".repeat(32)];
    const holder = d.invoke(verb('return String(obj.get("k"))'), bytes(""), {
      deadlineMs: 20_000,
      imports: {
        object: {
          get: () => {
            asked = true;
            return parked;
          },
        },
      },
    });
    await until("the parked call's import", () => asked, 20_000);
    const leave = new AbortController();
    const dropped = echo(alice, leave.signal);
    await until("the call in the server's pool", () => canned.waiting() === 1, 20_000);
    leave.abort();
    assert.equal((await dropped).ok, false, "the call ended while it was queued");
    await until("the server to drop it", () => canned.waiting() === 0, 20_000);
    assert.equal(canned.jobs().length, 1, "it reached no child");
    open(answer);
    assert.equal((await holder).ok, true);

    for (const tenant of [bob, bob, alice]) {
      const o = await echo(tenant);
      assert.equal(o.ok, true, JSON.stringify(o));
    }
    const [, first, second, other] = canned.jobs().map((j) => j.tenant);
    assert.ok(first !== undefined && other !== undefined, "each job has its caller's tenant");
    assert.equal(first, second, "the dropped call lent its tenant to no later one");
    assert.notEqual(first, other);

    await d.validate(verb("return input"));
    const compiled = (await d.wasmVerbs.compile(fixture("identity"), { recompile: false })) as {
      ok: boolean;
      value: { artifact: Uint8Array; artifactSha256: string };
    };
    assert.equal(compiled.ok, true);
    await d.wasmVerbs.invoke(compiled.value.artifact, bytes("y"), {
      expectedSha256: compiled.value.artifactSha256,
      fuel: 1_000_000,
      memoryBytes: 16 * 1_048_576,
      deadlineMs: 20_000,
      imports: { identity: { subject: () => "bob" } },
    });
    assert.deepEqual(
      canned
        .jobs()
        .slice(4)
        .map((j) => [j.kind, j.op]),
      [
        ["validate", undefined],
        ["validate", "compile"],
        ["run", "run"],
      ],
    );
  } finally {
    open(answer);
    binding.destroy();
    try {
      await d?.close();
    } finally {
      await canned.end();
    }
  }
});
