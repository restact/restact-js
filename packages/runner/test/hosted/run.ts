// The local runner of the one-time hosted run: it sends the fixed plan to the gated front, one request at a time, and writes
// what came back. It holds the gate token and the front's URL, so nothing it prints or writes may carry either.
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { contractChecks } from "../../src/contract/index.ts";
import { suiteSteps } from "./plan.ts";

type Phase = "run" | "burst";
type GateName = "G1" | "G2" | "G3" | "G4" | "G5";
type GateState = "pass" | "fail" | "unknown";
type Outcome = "pass" | "fail" | "recorded" | "failed" | "refused" | "transport-error";
type Rec = {
  route: string;
  attempt: 1 | 2;
  outcome: Outcome;
  message?: string;
  clock?: string | null;
  detail?: string;
};
type Step = { method: "POST"; path: string };

export const MAX_REQUESTS = 120;
const MAX_DETAIL = 24_000;
export const REQUEST_MS = 180_000;
export const RETRY_WAIT_MS = 70_000;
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

export function planFor(phase: Phase, checkIds: readonly string[]): Step[] {
  if (phase === "burst") return [{ method: "POST", path: "/w8/probe/burst" }];
  return [
    ...suiteSteps(checkIds),
    { method: "POST", path: "/w8/probe/g5" },
    ...MEASURES.map((m) => ({ method: "POST" as const, path: "/w8/" + m })),
  ];
}

const routeOf = (s: Step) => s.path.replace(/^\/w8\//, "");
// A gate item decides one of G1 to G5; the rest are measurements.
const gateOf = (route: string): GateName | undefined =>
  route.startsWith("check/")
    ? "G1"
    : route.startsWith("compose/")
      ? "G2"
      : route.startsWith("core/")
        ? "G3"
        : route === "probe/g5"
          ? "G5"
          : undefined;

export async function runPlan(o: {
  phase: Phase;
  baseUrl: string;
  secret: string;
  checkIds: readonly string[];
  fetch: typeof fetch;
  outDir: string;
  log(line: string): void;
}): Promise<{ exitCode: number; requests: number; gate: Record<GateName, GateState> }> {
  const host = new URL(o.baseUrl).host;
  // Every text copied from an answer or an error passes here first.
  const scrub = (s: string) =>
    s
      .split(o.baseUrl)
      .join("[front]")
      .split(host)
      .join("[front]")
      .split(o.secret)
      .join("[secret]")
      .replace(/\b[0-9a-f]{32}\b/gi, "[id]");
  const say = (line: string) => o.log(scrub(line));

  const plan = planFor(o.phase, o.checkIds);
  const records: Rec[] = [];
  let requests = 0;
  let stopped: string | undefined;
  let done = false;
  let refused = false;
  let transportRow = 0;

  type Answer =
    | { kind: "transport"; message: string }
    | {
        kind: "http";
        http: number;
        clock: string | null;
        body: Record<string, unknown>;
        text: string;
      };

  async function send(step: Step, attempt: 1 | 2): Promise<Answer> {
    requests++;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), REQUEST_MS);
    try {
      const res = await o.fetch(o.baseUrl + step.path + "?attempt=" + attempt, {
        method: "POST",
        headers: { authorization: "Bearer " + o.secret },
        signal: ac.signal,
      });
      const text = await res.text();
      let body: Record<string, unknown> = {};
      try {
        const j: unknown = JSON.parse(text);
        if (typeof j === "object" && j !== null) body = j as Record<string, unknown>;
      } catch {
        // an HTML error page from the platform: the status code says enough
      }
      return { kind: "http", http: res.status, clock: res.headers.get("x-w8-clock"), body, text };
    } catch (e) {
      return { kind: "transport", message: e instanceof Error ? e.message : String(e) };
    } finally {
      clearTimeout(timer);
    }
  }

  // Runs one attempt, records it and says whether it was a clean pass or answer.
  async function attemptOf(step: Step, attempt: 1 | 2): Promise<"ok" | "bad" | "transport"> {
    const route = routeOf(step);
    const gated = gateOf(route) !== undefined;
    const a = await send(step, attempt);
    if (a.kind === "transport") {
      transportRow++;
      const message = scrub(a.message).slice(0, 300);
      records.push({ route, attempt, outcome: "transport-error", message });
      flush();
      say(route + " attempt " + attempt + ": transport error: " + message);
      if (transportRow >= 2) stopped = "two transport errors in a row";
      return "transport";
    }
    transportRow = 0;
    if (a.http === 404) {
      refused = true;
      stopped = "gate refused";
      records.push({ route, attempt, outcome: "refused", message: "the front answered 404" });
      flush();
      say("gate refused: the front answered 404 to " + route + "; nothing more is sent");
      return "bad";
    }
    const status = typeof a.body.status === "string" ? a.body.status : undefined;
    const message = scrub(
      typeof a.body.message === "string" ? a.body.message : "http " + a.http,
    ).slice(0, 600);
    const ok200 = a.http === 200;
    const rec: Rec = {
      route,
      attempt,
      outcome: gated
        ? ok200 && status === "pass"
          ? "pass"
          : "fail"
        : ok200 && status !== "failed"
          ? "recorded"
          : "failed",
      message,
    };
    // Only the two values the front sets are copied; anything else is a header nobody vouches for.
    if (ok200)
      rec.clock =
        a.clock === null || a.clock === "frozen" || a.clock === "advanced" ? a.clock : "invalid";
    if (!gated) rec.detail = scrub(a.text).slice(0, MAX_DETAIL);
    // A gate item keeps its events and the driver's call records when it failed and always for the core item (#621, #622), so an
    // unavailable deploy shows which cause it was.
    else if (rec.outcome !== "pass" || route.startsWith("core/")) {
      const { events, calls } = a.body;
      if (Array.isArray(calls) && calls.length > 0)
        rec.detail = scrub(JSON.stringify({ events, calls })).slice(0, MAX_DETAIL);
    }
    records.push(rec);
    flush();
    say(route + " attempt " + attempt + ": " + rec.outcome + (status ? " (" + status + ")" : ""));
    return rec.outcome === "pass" || rec.outcome === "recorded" ? "ok" : "bad";
  }

  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  // A gate holds when every one of its items passed on attempt 1; one that never ran leaves it unknown.
  const first = (route: string) => records.find((r) => r.route === route && r.attempt === 1);
  const planned = (g: GateName) => plan.map(routeOf).filter((r) => gateOf(r) === g);
  const judge = (routes: string[], good: (r: Rec) => boolean, bad: (r: Rec) => boolean) => {
    const seen = routes
      .map(first)
      .filter((r): r is Rec => r !== undefined && r.outcome !== "refused");
    if (seen.some(bad)) return "fail" as const;
    return seen.length === routes.length && routes.length > 0 && seen.every(good)
      ? ("pass" as const)
      : ("unknown" as const);
  };
  const passes = (r: Rec) => r.outcome === "pass";
  // G4 covers every answer that carries the header: the suite, composition and core routes must, and a measurement route
  // that built a driver does.
  const g4routes = () => [
    ...planned("G1"),
    ...planned("G2"),
    ...planned("G3"),
    ...plan
      .map(routeOf)
      .filter((r) => gateOf(r) === undefined && typeof first(r)?.clock === "string"),
  ];
  // The status a file written now would claim: a run that is cut off leaves "running" behind.
  const statusNow = () => (stopped !== undefined ? "stopped" : done ? "finished" : "running");
  const judgeAll = (): Record<GateName, GateState> => {
    const gate: Record<GateName, GateState> = {
      G1: judge(planned("G1"), passes, (r) => r.outcome !== "pass"),
      G2: judge(planned("G2"), passes, (r) => r.outcome !== "pass"),
      G3: judge(planned("G3"), passes, (r) => r.outcome !== "pass"),
      // An answer without the frozen header cannot be verified, so it fails the gate.
      G4: judge(
        g4routes(),
        (r) => r.clock === "frozen",
        (r) => r.clock !== undefined && r.clock !== "frozen",
      ),
      G5: judge(planned("G5"), passes, (r) => r.outcome !== "pass"),
    };
    // The routes G4 covers grow as measurements answer, so a pass is final only once the run is.
    if (gate.G4 === "pass" && statusNow() !== "finished") gate.G4 = "unknown";
    if (o.phase === "burst") for (const k of Object.keys(gate) as GateName[]) gate[k] = "unknown";
    return gate;
  };

  mkdirSync(o.outDir, { recursive: true });
  const stem = o.phase === "burst" ? "burst" : "results";
  // Written after every attempt, through a temporary file and a rename, so an interrupted run keeps what it finished.
  const put = (name: string, text: string) => {
    const path = join(o.outDir, name);
    writeFileSync(path + ".tmp", text);
    renameSync(path + ".tmp", path);
  };
  const flush = () => {
    const gate = judgeAll();
    const status = statusNow();
    const head = { phase: o.phase, status, ...(stopped ? { reason: stopped } : {}), requests };
    const json = o.phase === "burst" ? { ...head, records } : { ...head, gate, records };
    put(stem + ".json", scrub(JSON.stringify(json, null, 2)) + "\n");
    const md = [
      "# Hosted run: " + o.phase,
      "",
      "Status: " + status + (stopped ? ": " + stopped : ""),
      "Requests sent: " + requests,
      ...(o.phase === "run"
        ? ["", "## Gate", "", ...Object.entries(gate).map(([k, v]) => "- " + k + ": " + v)]
        : []),
      "",
      "## Records",
      "",
      ...records.map(
        (r) =>
          "- " +
          r.route +
          " attempt " +
          r.attempt +
          ": " +
          r.outcome +
          (r.message ? " - " + r.message : ""),
      ),
      ...records.flatMap((r) =>
        r.detail
          ? ["", "### " + r.route + " attempt " + r.attempt, "", "```json", r.detail, "```"]
          : [],
      ),
      "",
    ].join("\n");
    put(stem + ".md", scrub(md));
    return gate;
  };
  for (const step of plan) {
    if (stopped !== undefined) break;
    if (requests >= MAX_REQUESTS) {
      stopped = "request cap of " + MAX_REQUESTS + " reached";
      break;
    }
    const gated = gateOf(routeOf(step)) !== undefined;
    const first = await attemptOf(step, 1);
    if (stopped !== undefined) break;
    // Strict retry: the second result is kept, and the gate still counts the first.
    if (first === "transport" || (first === "bad" && gated)) {
      if (requests >= MAX_REQUESTS) {
        stopped = "request cap of " + MAX_REQUESTS + " reached";
        break;
      }
      say(routeOf(step) + ": attempt 2 after " + RETRY_WAIT_MS / 1000 + " s");
      await wait(RETRY_WAIT_MS);
      await attemptOf(step, 2);
    }
  }

  done = true;
  const gate = flush();
  const exitCode =
    o.phase === "burst"
      ? records.some((r) => r.clock !== undefined)
        ? 0
        : 1
      : stopped === undefined && Object.values(gate).every((v) => v === "pass")
        ? 0
        : 1;
  say(
    "done: " +
      Object.entries(gate)
        .map(([k, v]) => k + " " + v)
        .join(", ") +
      "; exit " +
      exitCode +
      (refused ? " (gate refused)" : ""),
  );
  return { exitCode, requests, gate };
}

const FLAGS = ["--phase", "--out", "--env-file"];

function readEnvFile(path: string): Record<string, string> | undefined {
  if ((statSync(path).mode & 0o077) !== 0) return undefined;
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  deps: {
    fetch?: typeof fetch;
    log?(line: string): void;
    checkIds?: readonly string[];
  } = {},
): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  // The URL and the secret never travel in argv, where ps and shell history would keep them; a refused value is not echoed.
  const opts: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i] as string;
    const v = argv[i + 1];
    if (!FLAGS.includes(k) || v === undefined) {
      log(
        "run: only --phase, --out and --env-file are accepted; the URL and the secret come from the env file or the environment",
      );
      return 2;
    }
    opts[k] = v;
  }
  const phase = opts["--phase"];
  if (phase !== "run" && phase !== "burst") {
    log("run: --phase must be run or burst");
    return 2;
  }
  const outDir = opts["--out"];
  if (outDir === undefined) {
    log("run: --out <directory> is required");
    return 2;
  }
  let vars: Record<string, string | undefined> = env;
  if (opts["--env-file"] !== undefined) {
    let file: Record<string, string> | undefined;
    try {
      file = readEnvFile(opts["--env-file"]);
    } catch {
      log("run: the env file could not be read");
      return 2;
    }
    if (file === undefined) {
      log("run: the env file must not be readable by group or others (mode 0600)");
      return 2;
    }
    vars = { ...env, ...file };
  }
  const url = vars.W8_FRONT_URL;
  const secret = vars.W8_GATE;
  if (!url || !secret) {
    log("run: W8_FRONT_URL and W8_GATE are both needed");
    return 2;
  }
  let baseUrl: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") throw new Error("scheme");
    baseUrl = u.origin;
  } catch {
    log("run: W8_FRONT_URL is not an https URL");
    return 2;
  }
  const checkIds = deps.checkIds ?? contractChecks.map((c) => c.id);
  const r = await runPlan({
    phase,
    baseUrl,
    secret,
    checkIds,
    fetch: deps.fetch ?? globalThis.fetch,
    outDir,
    log,
  });
  return r.exitCode;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
