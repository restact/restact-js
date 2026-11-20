// The conformance harness (ADR 0008, "The harness"): serves the core through @restact/hono, mints the binary's tokens,
// builds its environment, and judges its table. Under test/, so `node:` imports are allowed here.
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Hono } from "hono";
import { bearerProvider } from "../../../core/src/bearer.ts";
import { createCore, memoryStore } from "../../../core/src/index.ts";
import { createPool } from "../../../runner/src/node/index.ts";
import { restact } from "../../src/index.ts";
import { listen } from "../harness.ts";
import {
  EXPECTED,
  EXPECTED_PASSES,
  EXPECTED_SKIPS,
  type Expected,
  REQUIRED_FEATURES,
} from "./expected.ts";

export const ISSUER = "restact-conformance";
export const AUDIENCE = "restact-js";
const DELEGATED = "restact-delegated";
const BASE = "/restact";

export type Outcome = "PASS" | "FAIL" | "SKIP" | "WARN";
export type Line = { id: string; outcome: Outcome; reason: string };
export type Parsed = {
  results: Line[];
  summary?: { passed: number; failed: number; warned: number; skipped: number };
};
export type Exit = { code: number | null; signal: NodeJS.Signals | null };

export type Tokens = {
  RESTACT_CONFORMANCE_TOKEN: string;
  RESTACT_TOKEN_ALICE: string;
  RESTACT_TOKEN_BOB: string;
  RESTACT_TOKEN_GROUPS: string;
  RESTACT_TOKEN_DELEGATED_AUD: string;
};
export type Fixtures = { demo: string; wc: string; net: string; counter: string };
export type Port = { q: string; source: "demo" | "wc" };

export type Server = {
  baseUrl: string;
  secret: Uint8Array;
  tokens: Tokens;
  close(): Promise<void>;
};

// A copy of restactd's setup() at the pin (conformance/src/main.rs), in its order. `conf:slow` leaves out `fuel`, so
// the wall limit is the only one in play (ADR 0008). Moves with a bump of the nightly pin.
const d = (q: string): Port => ({ q, source: "demo" });
const w = (q: string): Port => ({ q, source: "wc" });
export const PORTS: Port[] = [
  d("conf:run&calls=conf:other&wall_ms=2000"),
  d("conf:other"),
  d("conf:loop&calls=conf:loop"),
  w("conf:wc&kind=function"),
  w("conf:tmp&kind=function"),
  w("conf:htmlfn&kind=function&produces=text/html"),
  d("conf:greet"),
  w("conf/%7Bid%7D:item&kind=function"),
  d("conf/7:item&kind=function"),
  d("conf/1/%7Bid%7D:crossa&kind=function"),
  w("conf/%7Bid%7D/p:crossa&kind=function"),
  w("conf/%7Bid%7D/p:crossb&kind=function"),
  d("conf/1/%7Bid%7D:crossb&kind=function"),
  w("dp-default:carry&kind=function"),
  d(":rootping"),
  d("conf:slow&wall_ms=300"),
  d("conf:fan&calls=conf:other"),
  ...Array.from({ length: 9 }, (_, i) =>
    d(i < 8 ? `conf:c${i}&calls=conf:c${i + 1}` : `conf:c${i}`),
  ),
];

// What the demo wasm does for the commands the checks send; any other command throws.
const DEMO = `function invoke(input) {
  const [cmd, a, ...rest] = input.split(" ");
  if (cmd === "echo") return [a, ...rest].join(" ");
  if (cmd === "call") return "via " + a + ": " + compose(a, rest.join(" "));
  if (cmd === "loop") { while (true) {} }
  if (cmd === "grow") { const keep = []; for (let i = 0; i < Number(a); i++) keep.push(new Uint8Array(1 << 20)); return "ok"; }
  if (cmd === "fanout") { for (let i = 0; i < Number(rest[0]); i++) compose(a, "echo x"); return "ok"; }
  throw new Error("unknown command: " + cmd);
}`;
const WORD_COUNT = `function invoke(input) { return String(input.split(/\\s+/).filter(Boolean).length); }`;

// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC starts the binary's colour codes
const ANSI = /\x1b\[[0-9;]*m/g;

// Parses the binary's ANSI table; keeps every result line in order, so a repeated id stays visible to the judge.
export const parseOutput = (text: string): Parsed => {
  const parsed: Parsed = { results: [] };
  for (const raw of text.replace(ANSI, "").split("\n")) {
    const m = /^ +(PASS|FAIL|SKIP|WARN) (\S+) (.*)$/.exec(raw);
    if (m) {
      parsed.results.push({
        id: m[2] as string,
        outcome: m[1] as Outcome,
        reason: (m[3] as string).replace(/ \[\d+ ms\]$/, ""),
      });
      continue;
    }
    const s = /^(\d+) passed, (\d+) failed, (\d+) warned, (\d+) skipped\s*$/.exec(raw);
    if (s) {
      parsed.summary = {
        passed: +(s[1] as string),
        failed: +(s[2] as string),
        warned: +(s[3] as string),
        skipped: +(s[4] as string),
      };
    }
  }
  return parsed;
};

// Every problem in the run, one string each; empty when the run is as expected.
export const judge = (
  p: Parsed,
  exit: Exit,
  expected: readonly Expected[] = EXPECTED,
  passes: number = EXPECTED_PASSES,
  skips: number = EXPECTED_SKIPS,
): string[] => {
  const out: string[] = [];
  const count = (o: Outcome) => p.results.filter((r) => r.outcome === o).length;
  if (exit.signal) out.push(`the binary died on ${exit.signal}`);
  else if (exit.code !== 0 && exit.code !== 1)
    out.push(`the binary exited ${exit.code}, not 0 or 1`);
  else if (exit.code === 1 && count("FAIL") === 0) out.push("exit 1 but no FAIL line");
  else if (exit.code === 0 && count("FAIL") > 0) out.push("exit 0 but a FAIL line");

  const s = p.summary;
  if (!s) out.push("no summary line");
  else if (
    s.passed !== count("PASS") ||
    s.failed !== count("FAIL") ||
    s.warned !== count("WARN") ||
    s.skipped !== count("SKIP")
  ) {
    out.push(`summary ${JSON.stringify(s)} differs from the ${p.results.length} lines`);
  }
  const seen = new Set<string>();
  for (const r of p.results) {
    if (seen.has(r.id)) out.push(`${r.id} printed twice`);
    seen.add(r.id);
  }

  const want = new Map(expected.map((e) => [e.id, e.outcome]));
  for (const r of p.results) {
    if ((r.outcome === "FAIL" || r.outcome === "WARN") && want.get(r.id) !== r.outcome) {
      out.push(`${r.id} is ${r.outcome} and not on the expected list as that: ${r.reason}`);
    }
    // A SKIP for a missing variable or token means the harness is broken, not the server.
    if (r.outcome === "SKIP" && /RESTACT_(FIX|TOKEN)_/.test(r.reason)) {
      out.push(`${r.id} skipped for the harness's own input: ${r.reason}`);
    }
  }
  // A passing check that turns into a SKIP or vanishes leaves no FAIL to catch it; more passes means the list is stale.
  if (count("PASS") !== passes)
    out.push(`${count("PASS")} checks passed, expected ${passes} (update EXPECTED_PASSES)`);
  if (count("SKIP") !== skips)
    out.push(`${count("SKIP")} checks skipped, expected ${skips} (update EXPECTED_SKIPS)`);
  for (const [id, outcome] of want) {
    const got = p.results.find((r) => r.id === id)?.outcome;
    if (got !== outcome)
      out.push(`${id} is expected ${outcome} but ${got ? `came out ${got}` : "is absent"}`);
  }
  return out;
};

export const newSecret = (): Uint8Array => crypto.getRandomValues(new Uint8Array(32));

const b64 = (b: Uint8Array | string) => Buffer.from(b as Uint8Array).toString("base64url");

async function sign(claims: Record<string, unknown>, secret: Uint8Array): Promise<string> {
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify(claims));
  const key = await crypto.subtle.importKey(
    "raw",
    secret as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64(new Uint8Array(sig))}`;
}

export const mintTokens = async (secret: Uint8Array): Promise<Tokens> => {
  const now = Math.floor(Date.now() / 1000);
  const mint = (sub: string, extra: Record<string, unknown> = {}) =>
    sign({ iss: ISSUER, sub, aud: AUDIENCE, iat: now, exp: now + 3600, ...extra }, secret);
  return {
    RESTACT_CONFORMANCE_TOKEN: await mint("conformance"),
    RESTACT_TOKEN_ALICE: await mint("alice"),
    RESTACT_TOKEN_BOB: await mint("bob"),
    RESTACT_TOKEN_GROUPS: await mint("gina", { groups: ["builders"] }),
    // The reserved audience, which the core never accepts (OPT/JS-COMPOSE-DENY's delegated-token check).
    RESTACT_TOKEN_DELEGATED_AUD: await mint("alice", { aud: [AUDIENCE, DELEGATED] }),
  };
};

// The binary's whole environment, built from scratch; `parent` only supplies PATH.
export const binaryEnv = (a: {
  parent: NodeJS.ProcessEnv;
  baseUrl: string;
  tokens: Tokens;
  fixtures: Fixtures;
}): Record<string, string> => ({
  PATH: a.parent.PATH ?? "",
  RESTACT_BASE_URL: a.baseUrl,
  RESTACT_CONFORMANCE_NO_SETUP: "1",
  RESTACT_CONFORMANCE_TIMING: "1",
  // Required, not computed from discovery: a core that loses a feature then fails its checks instead of skipping.
  RESTACT_CONFORMANCE_REQUIRE_FEATURES: REQUIRED_FEATURES.join(","),
  ...a.tokens,
  RESTACT_FIX_DEMO: a.fixtures.demo,
  RESTACT_FIX_WC: a.fixtures.wc,
  RESTACT_FIX_NET: a.fixtures.net,
  RESTACT_FIX_COUNTER: a.fixtures.counter,
});

// Throws with a message on a relative dir, or a missing binary or counter.js.
export const checkInputs = (dir: string): { bin: string; counter: string } => {
  if (!isAbsolute(dir)) throw new Error(`RESTACTD_DIR must be an absolute path, got "${dir}"`);
  const bin = join(dir, "target/debug/restact-conformance");
  const counter = join(dir, "site/examples/counter.js");
  for (const p of [bin, counter]) {
    if (!existsSync(p))
      throw new Error(`RESTACTD_DIR: ${p} does not exist (build restact-conformance first)`);
  }
  return { bin, counter };
};

export type Inputs = { bin: string; counter?: string; fixtures?: Fixtures };

// Exactly one mode: CI (the released binary and its fixtures directory) or a local restactd checkout. Throws with a
// message otherwise; only the checkout mode lacks real wasm fixtures, so it returns `counter` and no `fixtures`.
export const resolveInputs = (env: NodeJS.ProcessEnv): Inputs => {
  const dir = env.RESTACTD_DIR;
  const bin = env.RESTACT_CONFORMANCE_BIN;
  const fx = env.RESTACT_CONFORMANCE_FIXTURES;
  if (dir && (bin || fx)) {
    throw new Error(
      "set exactly one of RESTACTD_DIR or RESTACT_CONFORMANCE_BIN with RESTACT_CONFORMANCE_FIXTURES, not both",
    );
  }
  if (dir) return checkInputs(dir);
  if (!bin && !fx) {
    throw new Error(
      "set RESTACTD_DIR (a built restactd checkout) or RESTACT_CONFORMANCE_BIN with RESTACT_CONFORMANCE_FIXTURES (absolute paths)",
    );
  }
  for (const [name, v] of [
    ["RESTACT_CONFORMANCE_BIN", bin],
    ["RESTACT_CONFORMANCE_FIXTURES", fx],
  ] as const) {
    if (!v) throw new Error(`${name} must be set together with the other CI-mode variable`);
    if (!isAbsolute(v)) throw new Error(`${name} must be an absolute path, got "${v}"`);
  }
  const f = (n: string) => join(fx as string, n);
  const fixtures = {
    demo: f("demo.wasm"),
    wc: f("word_count.wasm"),
    net: f("netizen.wasm"),
    counter: f("counter.js"),
  };
  for (const p of [bin as string, ...Object.values(fixtures)]) {
    if (!existsSync(p)) throw new Error(`${p} does not exist`);
  }
  return { bin: bin as string, fixtures };
};

// Component preamble only: the core answers every wasm upload 501 without reading it (#27), so no placeholder can pass.
export const writePlaceholders = async (dir: string): Promise<Omit<Fixtures, "counter">> => {
  await mkdir(dir, { recursive: true });
  const preamble = Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00);
  const one = async (name: string) => {
    const p = join(dir, name);
    await writeFile(p, preamble);
    return p;
  };
  return { demo: await one("demo.wasm"), wc: await one("wc.wasm"), net: await one("net.wasm") };
};

// Pool, memoryStore, bearerProvider on 127.0.0.1:0 under /restact.
export const startServer = async (): Promise<Server> => {
  const secret = newSecret();
  const pool = createPool();
  const { objects, verbs, artifacts } = memoryStore();
  const core = createCore({
    basePath: BASE,
    runner: pool,
    etagKey: "k".repeat(32),
    // ADR 0017: the pinned binary's MCP checks run only with verb-http-handler, which this harness does not
    // enable (#191).
    mcp: true,
    objects,
    verbs,
    artifacts,
    principal: bearerProvider({
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["HS256"],
      key: secret,
    }),
  });
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  const srv = await listen(app);
  return {
    baseUrl: `${srv.origin}${BASE}`,
    secret,
    tokens: await mintTokens(secret),
    close: async () => {
      await srv.close();
      await pool.close();
    },
  };
};

// Deploys PORTS under `token`; rejects on any answer but 201.
export const deployPorts = async (baseUrl: string, token: string): Promise<void> => {
  for (const { q, source } of PORTS) {
    const res = await fetch(`${baseUrl}/v1/modules?verb=${q}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "text/javascript" },
      body: source === "demo" ? DEMO : WORD_COUNT,
    });
    if (res.status !== 201)
      throw new Error(`deploy ${q} answered ${res.status}, not 201: ${await res.text()}`);
  }
};
