// The process pool over HTTP with a second tenant (ADR 0024 slice 9, task 5), shared by the Hono and Express mounts.
// 9d.01 to 9d.04: real children and no wrapper, with the startup proof canned (test code only).
// Bounds: one pool at a time at 896 MiB per child, at most 4 children at once. A verb echoes, writes one field, or
// loops until the test kills its child (at most its 20 s wall). Every request and every wait has a timeout.
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { after, describe, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { NOT_CONTAINED } from "../../runner/src/process/report.ts";
import {
  type Config,
  cannedDeps,
  cannedProof,
  MIN_MEMORY,
  newRec,
  type Rec,
  startWith,
  until,
} from "../../runner/test/process-contract-helpers.ts";
import { reapAll } from "../../runner/test/process-proof-helpers.ts";
import type { Core, PrincipalProvider } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";
import { ensureAnchor } from "./helpers.ts";

const BASE = "/restact";
const SENTINEL = "sentinel-9d04";
const SKIP = process.platform === "linux" ? false : "the process executor runs on Linux only";

export type PoolMount = {
  name: string;
  serve(core: Core): Promise<{ origin: string; close(): Promise<void> }>;
};

type User = "alice" | "bob";
type Answer = { status: number; headers: Headers; body: string };

// The whole document, so a member nobody expects (a pid, a path, a report) fails the comparison.
const CHILD_ENDED = {
  type: "about:blank",
  title: "Internal error",
  status: 500,
  restact_code: "internal",
  detail:
    "the verb runner failed during the call; the verb may have written, so check state before retrying",
};
const NOT_RUN = {
  type: "about:blank",
  title: "Service unavailable",
  status: 503,
  restact_code: "unavailable",
  detail: "the verb runner is unavailable; nothing ran, so the request can be retried",
};

// A call of alice:note refused before its verb ran.
const NOT_RUN_NOTE = { ...NOT_RUN, restact_verb: ":note" };

// What a test does to real children. Each count is asserted, so a renamed seam fails loudly.
type Tap = {
  failStarts: boolean; // kill every child started now before it says hello
  failed: number;
  victim?: () => boolean; // kills the child that runs the job marked CRASH
  victimImported: boolean; // that job has made an import call
  held: (() => void)[]; // jobs marked HOLD: on a child, not yet given to it
};
const CRASH = "/*9d-crash*/";
const HOLD = "/*9d-hold*/";

const killVictim = (tap: Tap) => tap.victim?.();

function tappedDeps(rec: Rec, tap: Tap) {
  const canned = cannedDeps(rec);
  const real = canned.createProcessFactory as NonNullable<typeof canned.createProcessFactory>;
  return {
    ...canned,
    // A preset in the proof makes the report hold what a bubblewrap host's would.
    prove: async () => ({
      ...cannedProof(),
      preset: { name: "bubblewrap" as const, version: SENTINEL },
    }),
    createProcessFactory: (input: Parameters<typeof real>[0]) => {
      const factory = real(input);
      return {
        ...factory,
        start(slot: number) {
          const before = rec.spawned.length;
          const executor = factory.start(slot);
          const child = rec.spawned[before];
          assert.ok(child, "start spawned a child that the tap saw");
          if (tap.failStarts) {
            tap.failed += 1;
            child.killGroup();
          }
          let crashes = false;
          let tapped = false;
          return {
            ...executor,
            send(job: Parameters<typeof executor.send>[0]) {
              if (job.kind === "run" && job.source.includes(CRASH)) {
                crashes = true;
                tap.victim = () => child.killGroup();
              }
              if (job.kind === "run" && job.source.includes(HOLD)) {
                tap.held.push(() => executor.send(job));
              } else executor.send(job);
            },
            onMessage(cb: Parameters<typeof executor.onMessage>[0]) {
              executor.onMessage(cb);
              if (tapped) return;
              tapped = true;
              executor.onMessage((m: unknown) => {
                if (crashes && (m as { t?: string }).t === "bridge") tap.victimImported = true;
              });
            },
          };
        },
      };
    },
  };
}

const provider: PrincipalProvider = {
  configured: true,
  identityFields: ["authorization"],
  challenge: "Bearer",
  authenticate: (req: Request) => {
    const sub = /^Bearer (alice|bob)$/.exec(req.headers.get("authorization") ?? "")?.[1];
    if (sub === undefined) return Promise.resolve({ refuse: "unauthorized" as const });
    return Promise.resolve({
      principal: { sub, roles: [], groups: [], scopes: [], claims: new Map() },
    });
  },
};

export function processPoolSuite(mount: PoolMount): void {
  describe(`the process pool over HTTP (${mount.name})`, { skip: SKIP }, () => {
    // Every header and body any test of this mount received, for 9d.04.
    const received: string[] = [];
    const statuses = new Set<number>();
    after(() => {
      received.length = 0;
    });

    async function serve(t: TestContext, options: Config = {}) {
      const rec = newRec();
      const tap: Tap = { failStarts: false, failed: 0, victimImported: false, held: [] };
      const events: string[] = [];
      const pool = await startWith(
        {
          uncontained: true,
          memoryLimitBytes: MIN_MEMORY,
          maxProcesses: 4,
          onEvent: (e: { kind: string }) => events.push(e.kind),
          ...options,
        },
        tappedDeps(rec, tap),
      );
      const m = memoryStore();
      const core = createCore({
        basePath: BASE,
        runner: pool,
        etagKey: "k".repeat(32),
        objects: m.objects,
        verbs: m.verbs,
        artifacts: m.artifacts,
        principal: provider,
        mcp: true,
      });
      const served = await mount.serve(core);
      t.after(async () => {
        for (const release of tap.held.splice(0)) release();
        await reapAll(rec.spawned);
        await pool.close();
        await served.close();
      });

      async function send(
        user: User,
        method: string,
        path: string,
        body?: string,
        type = "application/json",
      ): Promise<Answer> {
        const res = await fetch(served.origin + BASE + path, {
          method,
          headers: {
            authorization: `Bearer ${user}`,
            accept: "application/json, text/event-stream",
            ...(body === undefined ? {} : { "content-type": type }),
          },
          ...(body === undefined ? {} : { body }),
          signal: AbortSignal.timeout(30_000),
        });
        const text = await res.text();
        received.push(JSON.stringify([...res.headers]), text);
        statuses.add(res.status);
        return { status: res.status, headers: res.headers, body: text };
      }

      const spare = () =>
        until(() => pool.executors.spare >= 1, 15_000).then((up) =>
          assert.ok(up, "no child came up"),
        );

      // Each user's verbs hang on that user's own object.
      async function deploy(user: User, name: string, code: string): Promise<void> {
        await ensureAnchor(
          (path, init) =>
            send(user, init?.method ?? "GET", path, init?.body as string | undefined).then(
              (r) => new Response(r.body, { status: r.status }),
            ),
          `${user}:${name}`,
        );
        await spare();
        const r = await send(
          user,
          "POST",
          `/act/modules?verb=${user}:${name}&kind=action&produces=text%2Fplain&wall_ms=20000`,
          `function invoke(input) { ${code} }`,
          "text/javascript",
        );
        assert.equal(r.status, 201, r.body);
      }

      const call = (user: User, route: string, input: string) =>
        send(user, "POST", `/act/${route}`, input, "application/octet-stream");

      const mcp = (user: User, method: string, params: unknown) =>
        send(user, "POST", "/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
      const toolCall = (user: User, route: string, input: string) =>
        mcp(user, "tools/call", { name: "call_action", arguments: { route, input: { v: input } } });

      const field = async (user: User, name: string): Promise<unknown> => {
        const r = await send(user, "GET", `/act/${user}`);
        assert.equal(r.status, 200, r.body);
        return (JSON.parse(r.body) as Record<string, unknown>)[name];
      };

      return { pool, rec, tap, events, send, call, mcp, toolCall, deploy, spare, field };
    }

    function isProblem(r: Answer, want: { status: number; [member: string]: unknown }): void {
      assert.equal(r.status, want.status, r.body);
      assert.match(r.headers.get("content-type") ?? "", /^application\/problem\+json(;|$)/);
      assert.deepEqual(JSON.parse(r.body), want);
    }

    // A tools/call carries the problem document as a tool error.
    function isToolProblem(r: Answer, want: unknown): void {
      assert.equal(r.status, 200, r.body);
      const out = JSON.parse(r.body) as {
        result?: { isError?: boolean; content: { text: string }[]; structuredContent?: unknown };
      };
      assert.equal(out.result?.isError, true, r.body);
      assert.deepEqual(JSON.parse(out.result?.content[0]?.text ?? "null"), want);
    }

    test("9d.01 a child that ends inside alice's action is her 500, and bob's call is served", {
      timeout: 90_000,
    }, async (t) => {
      const s = await serve(t);
      await s.deploy("alice", "crash", `${CRASH} obj.set('written', input); while (true) {}`);
      await s.deploy("bob", "echo", `${HOLD} return 'bob ' + input`);

      for (const [n, over] of (["http", "mcp"] as const).entries()) {
        s.tap.victim = undefined;
        s.tap.victimImported = false;
        let aliceDone = false;
        const alice = (over === "http" ? s.call : s.toolCall)("alice", "alice:crash", over).finally(
          () => {
            aliceDone = true;
          },
        );
        // Its import shows that the verb's code is running.
        const early = alice.then((r) => `${r.status} ${r.body}`);
        const imported = await until(() => s.tap.victimImported, 15_000);
        assert.ok(imported, imported ? "" : `alice's verb made no import: ${await early}`);
        let bobDone = false;
        const bob = s.call("bob", "bob:echo", over).finally(() => {
          bobDone = true;
        });
        assert.ok(await until(() => s.tap.held.length === 1, 15_000), "bob's job is on no child");
        assert.equal(aliceDone, false, "both calls are in flight");
        // Read through the object: the assignment above would narrow the member to undefined.
        assert.equal(killVictim(s.tap), true, "alice's child was killed");

        const a = await alice;
        if (over === "http") {
          isProblem(a, { ...CHILD_ENDED, restact_verb: ":crash" });
          assert.equal(a.headers.get("retry-after"), null, "a write is not offered for a retry");
        } else isToolProblem(a, { ...CHILD_ENDED, restact_verb: ":crash" });
        assert.equal(bobDone, false, "bob's call outlived alice's child");
        s.tap.held.shift()?.();
        const b = await bob;
        assert.equal(b.status, 200, b.body);
        assert.equal(b.body, `bob ${over}`, `round ${n}`);
      }
    });

    test("9d.02 during a failed-start backoff a call is a 503 that says when to retry", {
      timeout: 90_000,
    }, async (t) => {
      const s = await serve(t, { size: 1 });
      await s.deploy("alice", "note", "obj.set('ran', input); return input");
      await s.spare();
      s.tap.failStarts = true;
      // Takes the spare; its replacement is the first failed start.
      const first = await s.call("alice", "alice:note", "before");
      assert.equal(first.status, 200, first.body);
      const seen = (kind: string) => s.events.filter((k) => k === kind).length;
      assert.ok(await until(() => seen("backoff-entered") === 1, 15_000), "no backoff");
      assert.ok(await until(() => seen("backoff-left") === 1, 15_000), "the backoff did not end");

      // Each of these calls fails its own start, and each backoff is twice the last. The 4 s one leaves a loaded machine
      // time for the refused calls below.
      for (const [ended, seconds] of [
        [2, "2"],
        [3, "4"],
      ] as const) {
        const started = await s.call("alice", "alice:note", "during");
        isProblem(started, NOT_RUN_NOTE);
        assert.equal(started.headers.get("retry-after"), seconds);
        if (ended === 2) {
          assert.ok(await until(() => seen("backoff-left") === ended, 15_000), "still in backoff");
        }
      }
      const failed = s.tap.failed;
      assert.ok(failed >= 3, `failed starts: ${failed}`);

      const refused = await s.call("alice", "alice:note", "during");
      isProblem(refused, NOT_RUN_NOTE);
      assert.match(refused.headers.get("retry-after") ?? "", /^[1-4]$/);
      isToolProblem(await s.toolCall("alice", "alice:note", "during"), NOT_RUN_NOTE);
      assert.equal(s.tap.failed, failed, "a call refused for the backoff starts nothing");
      assert.equal(await s.field("alice", "ran"), "before");
    });

    test("9d.03 with every place taken at maxQueue 0, and after close(), a call is a 503", {
      timeout: 90_000,
    }, async (t) => {
      const s = await serve(t, { size: 1, maxProcesses: 1, maxQueue: 0 });
      await s.deploy("alice", "note", "obj.set('ran', input); return input");
      await s.deploy("bob", "echo", `${HOLD} return input`);
      await s.spare();
      const bob = s.call("bob", "bob:echo", "held");
      assert.ok(await until(() => s.tap.held.length === 1, 15_000), "bob's job is on no child");

      const full = await s.call("alice", "alice:note", "full");
      isProblem(full, NOT_RUN_NOTE);
      assert.equal(full.headers.get("retry-after"), "1");
      isToolProblem(await s.toolCall("alice", "alice:note", "full"), NOT_RUN_NOTE);
      s.tap.held.shift()?.();
      assert.equal((await bob).status, 200);

      // The same call runs once a place is free, so it was the full pool that refused it.
      await s.spare();
      const free = await s.call("alice", "alice:note", "free");
      assert.equal(free.status, 200, free.body);

      await s.pool.close();
      const closed = await s.call("alice", "alice:note", "closed");
      isProblem(closed, NOT_RUN_NOTE);
      assert.equal(closed.headers.get("retry-after"), "1");
      isToolProblem(await s.toolCall("alice", "alice:note", "closed"), NOT_RUN_NOTE);
      assert.equal(await s.field("alice", "ran"), "free");
    });

    test("9d.04 no header or body holds the containment report or a host path", {
      timeout: 90_000,
    }, async (t) => {
      const s = await serve(t);
      const report = s.pool.containment;
      assert.equal(report.presetVersion, SENTINEL, "the canned preset reached the report");
      assert.equal(report.preset, "bubblewrap");
      const lines = report.notContained;
      assert.ok(NOT_CONTAINED.bubblewrap.every((l) => lines.includes(l)));

      await s.deploy("alice", "echo", "return input");
      assert.equal((await s.call("alice", "alice:echo", "x")).status, 200);
      const bad = await s.send(
        "alice",
        "POST",
        "/act/modules?verb=alice:bad&kind=action",
        "function invoke( {",
        "text/javascript",
      );
      assert.equal(bad.status, 422, bad.body);
      for (const path of ["/.well-known/restact", "/act/alice"]) {
        const r = await s.send("alice", "GET", path);
        assert.equal(r.status, 200, `${path}: ${r.body}`);
      }
      // The core serves no /openapi.json; whatever it answers there is searched with the rest.
      await s.send("alice", "GET", "/openapi.json");
      assert.equal((await s.mcp("alice", "tools/list", {})).status, 200);
      await s.send("alice", "GET", "/mcp");
      // The rows above ran first in this mount, so their error answers are in the search.
      assert.ok(statuses.has(500) && statuses.has(503), "run 9d.01 to 9d.04 together");

      // The repository root holds the package's path and every other path of this checkout.
      const root = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
      const text = received.join("\n");
      for (const secret of [SENTINEL, ...lines, root, process.execPath]) {
        assert.ok(!text.includes(secret), `an answer holds ${JSON.stringify(secret)}`);
      }
    });
  });
}
