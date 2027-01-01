// Tests for the local runner of the one-time hosted run (#318, part of #314).
//
// MODULE API (test/hosted/run.ts; it may import node: modules, plan.ts and the contract list):
//
//   export function planFor(phase: "run" | "burst", checkIds: readonly string[]): { method: "POST"; path: string }[];
//     // "run": suiteSteps(checkIds) from plan.ts (checks, compose x4, core), then "/w8/probe/g5", then the measurements in
//     // this order: /w8/measure/m2, /w8/probe/m3, /w8/probe/m4, /w8/measure/m5, m6a, m6b, m7, m8, m9, m10.
//     // "burst": exactly [POST /w8/probe/burst]. The burst is never part of "run".
//
//   export async function runPlan(o: {
//     phase: "run" | "burst";
//     baseUrl: string;                 // the front's URL
//     secret: string;                  // W8_GATE
//     checkIds: readonly string[];     // main() passes the ids of contractChecks
//     fetch: typeof fetch;             // injected; called as fetch(url, { method: "POST", headers, signal })
//     outDir: string;                  // exists; the runner writes its files here
//     log(line: string): void;         // stdout; main() passes console.log
//   }): Promise<{ exitCode: number; requests: number; gate: Record<"G1" | "G2" | "G3" | "G4" | "G5", "pass" | "fail" | "unknown"> }>;
//
//   Timing uses the global setTimeout, clearTimeout and AbortController only (no AbortSignal.timeout, no timers/promises
//   import), so node:test's fake timers drive it.
//   Requests. POST ${baseUrl}/w8/<kind>/<id>?attempt=1|2 with header "authorization: Bearer <secret>" on every request, one at a
//   time, at most 120 in all, each aborted through its signal after 180000 ms. A run that reaches 120 requests stops.
//   Attempts. A gate item is a check, a compose route (G2), the core route (G3) or probe/g5 (G5). A transport error (fetch
//   rejects or the 180 s abort) on any step, or a gate item that is not a 200 with status "pass", runs once more as
//   ?attempt=2 after a wait of 70000 ms. Both results are kept. A measurement that answers 200 with status "failed" is
//   recorded and not retried. Two transport errors in a row stop the run.
//   Refusal. Any 404 means the gate refused: record outcome "refused", log a line containing "gate refused", stop at once, no
//   retry, exit code non-zero. It is never reported as a failed check.
//   G4. Every 200 answer of a check, compose or core route must carry "x-w8-clock: frozen"; a missing header or any other
//   value fails G4.
//   Exit code. 0 only when G1 (all checks "pass" on attempt 1), G2, G3, G4 and G5 all hold on attempt 1; otherwise non-zero.
//   Measurements never change it. The burst phase exits 0 when its one request answered 200, else non-zero.
//   Files in outDir. Run: results.md and results.json. Burst: burst.md and burst.json. results.json is
//   { phase, requests, gate, records } and each record is
//   { route: "check/<id>", attempt: 1 | 2, outcome: "pass" | "fail" | "recorded" | "failed" | "refused" | "transport-error",
//     message?: string, clock?: string | null }. route is the path after "/w8/".
//   Secrecy. Neither files, nor log lines, nor stderr carry the secret, the base URL, its host, or any 32-hex-character token
//   (the shape of an account id); the runner scrubs those from every message it copies, an error text included.
//
//   export async function main(argv: string[], env: Record<string, string | undefined>,
//     deps?: { fetch?: typeof fetch; log?(line: string): void; checkIds?: readonly string[] }): Promise<number>;
//     // argv: --phase run|burst and --out <dir>, and optionally --env-file <path>. The URL and the secret come from the file
//     // (lines W8_FRONT_URL=... and W8_GATE=..., mode 0600 or the file is refused) or from the env variables of the same
//     // names; the file wins. No flag carries either of them: --url, --secret, --gate, --token and every other unknown flag
//     // is refused, with no request made and the flag's value not echoed. Returns the exit code.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { contractChecks } from "../src/contract/index.ts";

type Json = Record<string, unknown>;
type Call = {
  url: string;
  path: string;
  attempt: string | null;
  headers: Headers;
  signal: AbortSignal | null;
  at: number;
};
type Handler = (c: Call, n: number) => Response | Promise<Response>;

const SECRET = "w8-secret-" + "0123456789abcdef".repeat(3);
const HOST = "restact-w8-front.w8test.workers.dev";
const URL_BASE = "https://" + HOST;
const ACCOUNT = "9f8e7d6c5b4a39281706f5e4d3c2b1a0";
const IDS = ["c-one", "c-two", "c-three"];
const COMPOSE = ["depth8", "two", "parent-lost", "depth8-busy"];
const MEASURES = [
  "measure/m2",
  "probe/m3",
  "probe/m4",
  "measure/m5",
  "measure/m6a",
  "measure/m6b",
  "measure/m7",
  "measure/m8",
  "measure/m9",
  "measure/m10",
];

const dirs: string[] = [];
const outDir = () => {
  const d = mkdtempSync(join(tmpdir(), "w8-run-"));
  dirs.push(d);
  return d;
};
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 }));
afterEach(() => mock.timers.reset());

const load = () => import("./hosted/run.ts");

const reply = (
  status: string,
  o: { clock?: string | null; http?: number; message?: string } = {},
) =>
  new Response(
    JSON.stringify({
      id: "x",
      status,
      message: o.message ?? status,
      ms: 5,
      reason: null,
      events: [],
    }),
    {
      status: o.http ?? 200,
      headers: {
        "content-type": "application/json",
        ...(o.clock === null ? {} : { "x-w8-clock": o.clock ?? "frozen" }),
      },
    },
  );
const pathOf = (u: string) => new URL(u).pathname.replace(/^\/w8\//, "");

// A fake front. The default answers what the real one answers: "pass" on gate routes with a frozen clock, "recorded" on the rest.
function rig(handler?: Handler) {
  const calls: Call[] = [];
  let live = 0;
  let maxLive = 0;
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const c: Call = {
      url: u,
      path: pathOf(u),
      attempt: new URL(u).searchParams.get("attempt"),
      headers: new Headers(init?.headers),
      signal: init?.signal ?? null,
      at: Date.now(),
    };
    assert.equal(init?.method, "POST");
    calls.push(c);
    live++;
    maxLive = Math.max(maxLive, live);
    try {
      await new Promise<void>((r) => setImmediate(r));
      const n = calls.filter((x) => x.path === c.path).length;
      if (handler) return await handler(c, n);
      return /^(measure|probe)\//.test(c.path) && c.path !== "probe/g5"
        ? reply("recorded", { clock: null })
        : reply("pass");
    } finally {
      live--;
    }
  }) as unknown as typeof fetch;
  return { fetch: f, calls, maxLive: () => maxLive };
}

// Fake timers only move when told: advance them one second per turn until the run settles.
async function drive<T>(p: Promise<T>, maxTurns = 20_000): Promise<T> {
  let settled = false;
  const guarded = p.finally(() => {
    settled = true;
  });
  guarded.catch(() => {});
  for (let i = 0; i < maxTurns && !settled; i++) {
    await new Promise<void>((r) => setImmediate(r));
    mock.timers.tick(1000);
  }
  assert.ok(settled, "the run did not settle");
  return guarded;
}

async function go(handler?: Handler, o: { ids?: readonly string[]; phase?: "run" | "burst" } = {}) {
  const { runPlan } = await load();
  const r = rig(handler);
  const dir = outDir();
  const lines: string[] = [];
  const result = await drive(
    runPlan({
      phase: o.phase ?? "run",
      baseUrl: URL_BASE,
      secret: SECRET,
      checkIds: o.ids ?? IDS,
      fetch: r.fetch,
      outDir: dir,
      log: (l: string) => lines.push(l),
    }),
  );
  return { ...r, dir, lines, result };
}
const files = (dir: string, names: string[]) =>
  names.map((n) => readFileSync(join(dir, n), "utf8"));
const records = (dir: string) =>
  (JSON.parse(readFileSync(join(dir, "results.json"), "utf8")) as { records: Json[] }).records;

const FULL = [
  ...IDS.map((i) => "check/" + i),
  ...COMPOSE.map((n) => "compose/" + n),
  "core/depth8",
  "probe/g5",
  ...MEASURES,
];

test("the plan: checks, compose, core, g5, then the measurements; the burst only in its own phase", async () => {
  const { planFor } = await load();
  assert.deepEqual(
    planFor("run", IDS).map((s: { method: string; path: string }) => s.method + " " + s.path),
    FULL.map((p) => "POST /w8/" + p),
  );
  assert.deepEqual(planFor("burst", IDS), [{ method: "POST", path: "/w8/probe/burst" }]);
  assert.ok(
    !planFor("run", IDS).some((s: { path: string }) => s.path.includes("burst")),
    "the burst leaked into the run",
  );
});

test("the run sends the plan in order, one request at a time, each with the bearer header and attempt 1", async () => {
  const g = await go();
  assert.ok(g.calls.length > 0, "the fake front was never called");
  assert.deepEqual(
    g.calls.map((c) => c.path),
    FULL,
  );
  assert.equal(g.maxLive(), 1, "requests overlapped");
  for (const c of g.calls) {
    assert.equal(c.headers.get("authorization"), "Bearer " + SECRET, c.path);
    assert.equal(c.attempt, "1", c.path);
    assert.ok(c.url.startsWith(URL_BASE + "/w8/"), c.url);
  }
  assert.equal(g.result.exitCode, 0);
  assert.deepEqual(g.result.gate, { G1: "pass", G2: "pass", G3: "pass", G4: "pass", G5: "pass" });
});

test("the real contract list is the default plan: every check once, all gates held", async () => {
  const ids = contractChecks.map((c: { id: string }) => c.id);
  assert.ok(ids.length >= 29, "the suite shrank below 29 checks");
  const g = await go(undefined, { ids });
  assert.equal(g.calls.length, ids.length + COMPOSE.length + 2 + MEASURES.length);
  assert.equal(g.result.exitCode, 0);
});

test("a request is aborted at 180 s, not before, and the abort counts as a transport error", async () => {
  const { runPlan } = await load();
  const signals: AbortSignal[] = [];
  const f = (async (_u: string, init?: RequestInit) => {
    signals.push(init?.signal as AbortSignal);
    return new Promise<Response>((_res, rej) => {
      init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
    });
  }) as unknown as typeof fetch;
  const p = runPlan({
    phase: "run",
    baseUrl: URL_BASE,
    secret: SECRET,
    checkIds: IDS,
    fetch: f,
    outDir: outDir(),
    log: () => {},
  });
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(signals.length, 1);
  assert.ok(signals[0], "the request carried no signal");
  mock.timers.tick(179_000);
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(signals[0]?.aborted, false, "aborted before 180 s");
  mock.timers.tick(1_000);
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(signals[0]?.aborted, true, "not aborted at 180 s");
  const out = await drive(p);
  assert.notEqual(out.exitCode, 0);
});

test("two transport errors in a row stop the run; a first and its retry count as a row", async () => {
  const g = await go(() => {
    throw new TypeError("fetch failed");
  });
  assert.equal(g.calls.length, 2, "attempt 1 and attempt 2 of the first step, then stop");
  assert.deepEqual(
    g.calls.map((c) => [c.path, c.attempt]),
    [
      ["check/c-one", "1"],
      ["check/c-one", "2"],
    ],
  );
  assert.notEqual(g.result.exitCode, 0);
  assert.deepEqual(
    records(g.dir).map((r) => r.outcome),
    ["transport-error", "transport-error"],
  );
});

test("transport errors that are not in a row do not stop the run", async () => {
  const g = await go((c) => {
    if (c.attempt === "1" && (c.path === "check/c-one" || c.path === "compose/two"))
      throw new TypeError("fetch failed");
    return /^(measure|probe)\//.test(c.path) && c.path !== "probe/g5"
      ? reply("recorded", { clock: null })
      : reply("pass");
  });
  assert.deepEqual(
    g.calls.map((c) => c.path + "#" + c.attempt).filter((s) => s.endsWith("#2")),
    ["check/c-one#2", "compose/two#2"],
  );
  assert.equal(g.calls.at(-1)?.path, "measure/m10", "the run did not reach its end");
  assert.notEqual(g.result.exitCode, 0, "a gate item failed attempt 1");
});

test("a transport error runs attempt 2 after 70 s and both results are kept", async () => {
  const g = await go((c) => {
    if (c.path === "check/c-two" && c.attempt === "1") throw new TypeError("fetch failed");
    return /^(measure|probe)\//.test(c.path) && c.path !== "probe/g5"
      ? reply("recorded", { clock: null })
      : reply("pass");
  });
  const [a1, a2] = g.calls.filter((c) => c.path === "check/c-two");
  assert.equal(a1?.attempt, "1");
  assert.equal(a2?.attempt, "2");
  const gap = (a2?.at ?? 0) - (a1?.at ?? 0);
  assert.ok(gap >= 70_000 && gap < 80_000, "gap " + gap);
  assert.deepEqual(
    records(g.dir)
      .filter((r) => r.route === "check/c-two")
      .map((r) => [r.attempt, r.outcome]),
    [
      [1, "transport-error"],
      [2, "pass"],
    ],
  );
  assert.notEqual(g.result.exitCode, 0, "G1 holds only if every check passes on attempt 1");
  assert.equal(g.result.gate.G1, "fail");
});

for (const [name, answer] of [
  ["a failed check", () => reply("fail", { message: "no" })],
  ["a skipped check", () => reply("skipped")],
  ["a not-applicable check", () => reply("not-applicable")],
  ["clock-advanced", () => reply("clock-advanced", { clock: "advanced" })],
  ["a Cloudflare 5xx", () => new Response("<html>bad gateway</html>", { status: 502 })],
] as const) {
  test(
    name + " on attempt 1 holds the gate even when attempt 2 passes (strict retry)",
    async () => {
      const g = await go((c) => {
        if (c.path === "check/c-three" && c.attempt === "1") return answer();
        return /^(measure|probe)\//.test(c.path) && c.path !== "probe/g5"
          ? reply("recorded", { clock: null })
          : reply("pass");
      });
      const mine = g.calls.filter((c) => c.path === "check/c-three");
      assert.deepEqual(
        mine.map((c) => c.attempt),
        ["1", "2"],
      );
      assert.ok((mine[1]?.at ?? 0) - (mine[0]?.at ?? 0) >= 70_000);
      assert.notEqual(g.result.exitCode, 0);
      assert.equal(g.result.gate.G1, "fail");
      assert.equal(records(g.dir).filter((r) => r.route === "check/c-three").length, 2);
    },
  );
}

test("attempt 2 failing too is the last try: no attempt 3", async () => {
  const g = await go((c) =>
    c.path === "core/depth8"
      ? reply("fail")
      : /^(measure|probe)\//.test(c.path) && c.path !== "probe/g5"
        ? reply("recorded", { clock: null })
        : reply("pass"),
  );
  assert.deepEqual(
    g.calls.filter((c) => c.path === "core/depth8").map((c) => c.attempt),
    ["1", "2"],
  );
  assert.equal(g.result.gate.G3, "fail");
  assert.notEqual(g.result.exitCode, 0);
});

for (const [route, gateName] of [
  ["compose/parent-lost", "G2"],
  ["probe/g5", "G5"],
] as const) {
  test(route + " failing on attempt 1 fails " + gateName, async () => {
    const g = await go((c) => {
      if (c.path === route && c.attempt === "1") return reply("fail");
      return /^(measure|probe)\//.test(c.path) && c.path !== "probe/g5"
        ? reply("recorded", { clock: null })
        : reply("pass");
    });
    assert.equal(g.result.gate[gateName], "fail");
    assert.notEqual(g.result.exitCode, 0);
    assert.ok(g.calls.some((c) => c.path === route && c.attempt === "2"));
  });
}

test("G4 reads x-w8-clock: an advanced header fails it although the body says pass", async () => {
  const g = await go((c) =>
    c.path === "compose/two"
      ? reply("pass", { clock: "advanced" })
      : /^(measure|probe)\//.test(c.path) && c.path !== "probe/g5"
        ? reply("recorded", { clock: null })
        : reply("pass"),
  );
  assert.equal(g.result.gate.G4, "fail");
  assert.notEqual(g.result.exitCode, 0);
});

test("G4: a driver-building answer with no clock header cannot be verified and fails it", async () => {
  const g = await go((c) =>
    c.path === "check/c-one"
      ? reply("pass", { clock: null })
      : /^(measure|probe)\//.test(c.path) && c.path !== "probe/g5"
        ? reply("recorded", { clock: null })
        : reply("pass"),
  );
  assert.equal(g.result.gate.G4, "fail");
  assert.notEqual(g.result.exitCode, 0);
});

const ordinary = (c: Call) =>
  /^(measure|probe)\//.test(c.path) && c.path !== "probe/g5"
    ? reply("recorded", { clock: null })
    : reply("pass");

// The front sets the header on every answer from a route that built a driver, a failed measurement included.
for (const [route, status] of [
  ["measure/m2", "failed"],
  ["measure/m6a", "failed"],
  ["measure/m6b", "recorded"],
  ["measure/m7", "recorded"],
  ["measure/m9", "failed"],
] as const) {
  test(
    "G4 fails and the exit code is non-zero when " + route + " answers with an advanced clock",
    async () => {
      const g = await go((c) =>
        c.path === route ? reply(status, { clock: "advanced" }) : ordinary(c),
      );
      assert.equal(g.result.gate.G4, "fail");
      assert.notEqual(g.result.exitCode, 0);
      assert.equal(
        g.calls.filter((c) => c.path === route).length,
        1,
        "a measurement is not retried",
      );
    },
  );
}

test("G4 holds when the measurement routes that built a driver answer frozen", async () => {
  const g = await go((c) =>
    /^measure\/m(2|6a|6b|7|9)$/.test(c.path) ? reply("recorded", { clock: "frozen" }) : ordinary(c),
  );
  assert.equal(g.result.gate.G4, "pass");
  assert.equal(g.result.exitCode, 0);
});

test("results are on disk after every attempt: a run that never finishes keeps the steps that did", async () => {
  const { runPlan } = await load();
  const r = rig((c) =>
    c.path === "compose/two"
      ? new Promise<Response>((_res, rej) => {
          c.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
        })
      : ordinary(c),
  );
  const dir = outDir();
  const p = runPlan({
    phase: "run",
    baseUrl: URL_BASE,
    secret: SECRET,
    checkIds: IDS,
    fetch: r.fetch,
    outDir: dir,
    log: () => {},
  });
  for (let i = 0; i < 200 && !r.calls.some((c) => c.path === "compose/two"); i++)
    await new Promise<void>((x) => setImmediate(x));
  assert.ok(
    r.calls.some((c) => c.path === "compose/two"),
    "the run never reached the hanging step",
  );
  assert.deepEqual(
    records(dir).map((x) => x.route),
    ["check/c-one", "check/c-two", "check/c-three", "compose/depth8"],
  );
  assert.ok((files(dir, ["results.md"])[0] ?? "").includes("compose/depth8"));
  await drive(p);
  assert.deepEqual(
    readdirSync(dir).sort(),
    ["results.json", "results.md"],
    "a temporary file was left behind",
  );
});

type Saved = { status?: string; reason?: string; gate: Record<string, string> } & Json;
const saved = (dir: string) => JSON.parse(readFileSync(join(dir, "results.json"), "utf8")) as Saved;

// A run that is killed leaves the last write behind, so every write must say whether the run is over.
test("the files say running until the last attempt is done, and a G4 pass is not final before then", async () => {
  const { runPlan } = await load();
  let dir = "";
  let midJson: Saved | undefined;
  let midMd = "";
  const r = rig((c) => {
    if (c.path === "measure/m9") {
      midJson = saved(dir);
      midMd = readFileSync(join(dir, "results.md"), "utf8");
    }
    return /^measure\/m(2|6a|6b|7|9)$/.test(c.path)
      ? reply("recorded", { clock: "frozen" })
      : ordinary(c);
  });
  dir = outDir();
  const p = runPlan({
    phase: "run",
    baseUrl: URL_BASE,
    secret: SECRET,
    checkIds: IDS,
    fetch: r.fetch,
    outDir: dir,
    log: () => {},
  });
  const out = await drive(p);
  assert.equal(midJson?.status, "running", "a file written mid-run reads as finished");
  assert.match(midMd, /Status: running/);
  assert.equal(
    midJson?.gate.G4,
    "unknown",
    "G4 reported final before the last measurement answered",
  );
  const end = saved(dir);
  assert.equal(end.status, "finished");
  assert.match(readFileSync(join(dir, "results.md"), "utf8"), /Status: finished/);
  assert.equal(end.gate.G4, "pass");
  assert.equal(out.gate.G4, "pass");
});

test("a run that stops says stopped and why, and G4 is not reported as held", async () => {
  const g = await go((c) =>
    /^measure\/m(2|6a|6b|7|9)$/.test(c.path)
      ? reply("recorded", { clock: "frozen" })
      : c.path === "probe/m4"
        ? new Response(null, { status: 404 })
        : ordinary(c),
  );
  const end = saved(g.dir);
  assert.equal(end.status, "stopped");
  assert.equal(typeof end.reason, "string");
  assert.match(String(end.reason), /gate refused/);
  assert.match(files(g.dir, ["results.md"])[0] ?? "", /Status: stopped.*gate refused/);
  assert.notEqual(end.gate.G4, "pass");
});

// R4: a transport error is on disk before the pause that precedes its retry.
test("a transport error is written before the retry pause", async () => {
  const { runPlan } = await load();
  let dir = "";
  let seen: string[] | undefined;
  const r = rig((c) => {
    if (c.path === "check/c-one" && c.attempt === "1") throw new TypeError("fetch failed");
    if (c.path === "check/c-one" && c.attempt === "2")
      seen = records(dir).map((x) => String(x.outcome));
    return ordinary(c);
  });
  dir = outDir();
  await drive(
    runPlan({
      phase: "run",
      baseUrl: URL_BASE,
      secret: SECRET,
      checkIds: IDS,
      fetch: r.fetch,
      outDir: dir,
      log: () => {},
    }),
  );
  assert.deepEqual(seen, ["transport-error"]);
});

// The clock header is copied only when it is one of the two values the front sets.
test("an x-w8-clock value that is neither frozen nor advanced is recorded as invalid, never copied, and fails G4", async () => {
  const odd = "weird-" + HOST + "-" + SECRET;
  const g = await go((c) =>
    c.path === "measure/m2" ? reply("recorded", { clock: odd }) : ordinary(c),
  );
  const rec = records(g.dir).find((x) => x.route === "measure/m2");
  assert.equal(rec?.clock, "invalid");
  const all = files(g.dir, ["results.md", "results.json"]).join("\n") + g.lines.join("\n");
  assert.ok(!all.includes("weird-"), "the header value reached a file or the log");
  assert.equal(g.result.gate.G4, "fail");
});

test("a failed measurement is recorded, never retried, and never changes the exit code", async () => {
  const g = await go((c) => {
    if (c.path === "measure/m2" || c.path === "probe/m3") return reply("failed", { clock: null });
    return /^(measure|probe)\//.test(c.path) && c.path !== "probe/g5"
      ? reply("recorded", { clock: null })
      : reply("pass");
  });
  assert.equal(g.calls.filter((c) => c.path === "measure/m2").length, 1);
  assert.equal(g.calls.filter((c) => c.path === "probe/m3").length, 1);
  assert.deepEqual(
    records(g.dir)
      .filter((r) => r.route === "measure/m2")
      .map((r) => r.outcome),
    ["failed"],
  );
  assert.equal(g.result.exitCode, 0);
});

test("a 404 is reported as the gate refusing, stops the run and is no check failure", async () => {
  const g = await go(() => new Response(null, { status: 404 }));
  assert.equal(g.calls.length, 1, "a refused gate is not retried and nothing follows it");
  assert.notEqual(g.result.exitCode, 0);
  assert.deepEqual(
    records(g.dir).map((r) => r.outcome),
    ["refused"],
  );
  const text = g.lines.join("\n") + files(g.dir, ["results.md"])[0];
  assert.match(text, /gate refused/i);
  assert.equal(g.result.gate.G1, "unknown", "no check ran, so G1 is not a failure of a check");
});

test("at most 120 requests: the run stops there and is not a pass", async () => {
  const ids = Array.from({ length: 150 }, (_, i) => "k" + i);
  const g = await go(undefined, { ids });
  assert.equal(g.calls.length, 120);
  assert.notEqual(g.result.exitCode, 0);
});

test("the burst phase sends the burst alone, writes burst files and leaves results.* alone", async () => {
  const g = await go(() => reply("recorded", { clock: null }), { phase: "burst" });
  assert.deepEqual(
    g.calls.map((c) => c.path),
    ["probe/burst"],
  );
  assert.equal(g.result.exitCode, 0);
  assert.ok(readFileSync(join(g.dir, "burst.json"), "utf8").length > 2);
  assert.ok((files(g.dir, ["burst.md"])[0] ?? "").length > 0);
  assert.throws(() => readFileSync(join(g.dir, "results.json")));
});

test("the burst phase is non-zero when its request is refused", async () => {
  const g = await go(() => new Response(null, { status: 404 }), { phase: "burst" });
  assert.notEqual(g.result.exitCode, 0);
});

// Negative: what an operator pastes into an issue must not carry the secret, the URL, its host or an account id.
test("results.md, results.json and stdout carry neither the secret, the front URL nor an account id", async () => {
  const leak =
    "echoes " +
    SECRET +
    " at " +
    URL_BASE +
    "/w8/check/c-one in account " +
    ACCOUNT +
    " on " +
    HOST;
  const g = await go((c) => {
    if (c.path === "check/c-one") return reply("fail", { message: leak });
    // A measurement's whole answer is kept, so its text is scrubbed like the rest.
    if (c.path === "measure/m2") return reply("recorded", { clock: null, message: leak });
    if (c.path === "check/c-two" && c.attempt === "1")
      throw new TypeError(
        "fetch failed: connect ECONNREFUSED " + HOST + " " + URL_BASE + " " + SECRET,
      );
    return /^(measure|probe)\//.test(c.path) && c.path !== "probe/g5"
      ? reply("recorded", { clock: null })
      : reply("pass");
  });
  assert.ok(g.calls.some((c) => c.path === "check/c-one"));
  const all = [...files(g.dir, ["results.md", "results.json"]), g.lines.join("\n")].join("\n");
  for (const secret of [SECRET, URL_BASE, HOST, ACCOUNT])
    assert.ok(!all.includes(secret), "leaked " + secret);
  assert.ok(
    files(g.dir, ["results.md"])[0]?.includes("c-one"),
    "the failure itself must still be reported",
  );
});

// ---- main: where the URL and the secret may come from ----

const envFile = (body: string, mode = 0o600) => {
  const p = join(outDir(), "run.env");
  writeFileSync(p, body);
  chmodSync(p, mode);
  return p;
};
async function runMain(argv: string[], env: Record<string, string>, deps: Json = {}) {
  const { main } = await load();
  const r = rig();
  const lines: string[] = [];
  const code = await drive(
    main(argv, env, { fetch: r.fetch, log: (l: string) => lines.push(l), checkIds: IDS, ...deps }),
  );
  return { code, calls: r.calls, lines };
}

test("main reads the URL and the secret from the environment", async () => {
  const out = outDir();
  const m = await runMain(["--phase", "run", "--out", out], {
    W8_FRONT_URL: URL_BASE,
    W8_GATE: SECRET,
  });
  assert.equal(m.code, 0);
  assert.ok(m.calls.length > 0);
  assert.equal(m.calls[0]?.headers.get("authorization"), "Bearer " + SECRET);
});

test("main reads them from a 0600 file", {
  skip: process.platform === "win32" && "requires POSIX mode 0600",
}, async () => {
  const out = outDir();
  const f = envFile("W8_FRONT_URL=" + URL_BASE + "\nW8_GATE=" + SECRET + "\n");
  const m = await runMain(["--phase", "run", "--out", out, "--env-file", f], {});
  assert.equal(m.code, 0);
  assert.equal(m.calls[0]?.headers.get("authorization"), "Bearer " + SECRET);
});

test("main refuses an env file that others can read, before any request", async () => {
  const out = outDir();
  const f = envFile("W8_FRONT_URL=" + URL_BASE + "\nW8_GATE=" + SECRET + "\n", 0o644);
  const m = await runMain(["--phase", "run", "--out", out, "--env-file", f], {});
  assert.notEqual(m.code, 0);
  assert.equal(m.calls.length, 0);
  assert.ok(!m.lines.join("\n").includes(SECRET));
});

for (const flag of ["--url", "--secret", "--gate", "--token", "--bogus"]) {
  test("main refuses " + flag + ": neither the URL nor the secret travel in argv", async () => {
    const m = await runMain(["--phase", "run", "--out", outDir(), flag, SECRET], {
      W8_FRONT_URL: URL_BASE,
      W8_GATE: SECRET,
    });
    assert.notEqual(m.code, 0);
    assert.equal(m.calls.length, 0);
    assert.ok(!m.lines.join("\n").includes(SECRET), "the refused value was echoed");
  });
}

test("main with no secret makes no request and exits non-zero", async () => {
  const m = await runMain(["--phase", "run", "--out", outDir()], { W8_FRONT_URL: URL_BASE });
  assert.notEqual(m.code, 0);
  assert.equal(m.calls.length, 0);
});

test("main refuses an unknown phase", async () => {
  const m = await runMain(["--phase", "teardown", "--out", outDir()], {
    W8_FRONT_URL: URL_BASE,
    W8_GATE: SECRET,
  });
  assert.notEqual(m.code, 0);
  assert.equal(m.calls.length, 0);
});
