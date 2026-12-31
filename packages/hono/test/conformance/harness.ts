// The conformance harness (ADR 0008, "The harness"): serves the core through @restact/hono, mints the binary's tokens,
// builds its environment, and judges its table. Under test/, so `node:` imports are allowed here.
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Hono } from "hono";
import { bearerProvider } from "../../../core/src/bearer.ts";
import {
  type CoreOptions,
  createCore,
  memoryLedger,
  memorySecrets,
  memoryStore,
  type ObjectStore,
} from "../../../core/src/index.ts";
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
// The one subject the core's `operator` predicate admits: root-scope verbs (ADR 0027 section 2) need it, and nothing
// else in the run holds it.
export const OPERATOR_SUBJECT = "restact-operator";
// The deploying principal, and the owner a webhook check's secret is stored under.
export const DEPLOYER_SUBJECT = "alice";
const BASE = "/restact";
export const WEBHOOK_MOUNT = "ws/{id}/secrets/{id}";
export const WEBHOOK_SECRET_PATH = "ws/1/secrets";
// The path the secrets checks put their objects at; the binary appends a suffix, so it names an entry of the mount.
export const SECRETS_PATH = "ws/1/secrets/conf";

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
  RESTACT_TOKEN_OPERATOR: string;
  RESTACT_TOKEN_DELEGATED_AUD: string;
};
export type Fixtures = {
  demo: string;
  wc: string;
  net: string;
  counter: string;
  http: string;
  httpQuery: string;
  objprobe: string;
  bytes: string;
};
export type Port = { q: string; source: "demo" | "wc" };

export type Server = {
  baseUrl: string;
  secret: Uint8Array;
  tokens: Tokens;
  // The core's object store, so a test can read what the harness wrote.
  objects: ObjectStore;
  close(): Promise<void>;
};

// A copy of restactd's setup() at the pin (conformance/src/main.rs), in its order. `conf:slow` leaves out `fuel`, so
// the wall limit is the only one in play (ADR 0008), and every port names its `kind`, which has no default. Moves with a
// bump of the nightly pin.
const d = (q: string): Port => ({ q, source: "demo" });
const w = (q: string): Port => ({ q, source: "wc" });
export const PORTS: Port[] = [
  d("conf:run&kind=action&calls=conf:other&wall_ms=2000"),
  d("conf:other&kind=action"),
  d("conf:loop&kind=action&calls=conf:loop"),
  w("conf:wc&kind=function"),
  w("conf:tmp&kind=function"),
  w("conf:htmlfn&kind=function&produces=text/html"),
  d("conf:greet&kind=action"),
  w("conf/%7Bid%7D:item&kind=function"),
  d("conf/7:item&kind=function"),
  d("conf/1/%7Bid%7D:crossa&kind=function"),
  w("conf/%7Bid%7D/p:crossa&kind=function"),
  w("conf/%7Bid%7D/p:crossb&kind=function"),
  d("conf/1/%7Bid%7D:crossb&kind=function"),
  w("dp-default:carry&kind=function"),
  // The operator owns this one and the suite's own credential calls it, so it is open, as setup() leaves it.
  d(":rootping&kind=action&exec=public"),
  d("conf:slow&kind=action&wall_ms=300"),
  d("conf:fan&kind=action&calls=conf:other"),
  ...Array.from({ length: 9 }, (_, i) =>
    d(`conf:c${i}&kind=action${i < 8 ? `&calls=conf:c${i + 1}` : ""}`),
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
  names: { passes: string; skips: string } = { passes: "EXPECTED_PASSES", skips: "EXPECTED_SKIPS" },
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
  const detail = new Map(expected.map((e) => [e.id, e.detail]));
  for (const r of p.results) {
    if ((r.outcome === "FAIL" || r.outcome === "WARN") && want.get(r.id) !== r.outcome) {
      out.push(`${r.id} is ${r.outcome} and not on the expected list as that: ${r.reason}`);
    } else if (want.get(r.id) === r.outcome && !r.reason.includes(detail.get(r.id) ?? "")) {
      // Listed for one cause; a different failure of the same check is a new problem.
      out.push(`${r.id} is ${r.outcome} and not on the expected list as that: ${r.reason}`);
    }
    // A SKIP for a missing variable or token means the harness is broken, not the server.
    if (r.outcome === "SKIP" && /RESTACT_(FIX|TOKEN)_/.test(r.reason)) {
      out.push(`${r.id} skipped for the harness's own input: ${r.reason}`);
    }
  }
  // A passing check that turns into a SKIP or vanishes leaves no FAIL to catch it; more passes means the list is stale.
  if (count("PASS") !== passes)
    out.push(`${count("PASS")} checks passed, expected ${passes} (update ${names.passes})`);
  if (count("SKIP") !== skips)
    out.push(`${count("SKIP")} checks skipped, expected ${skips} (update ${names.skips})`);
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
    // The deploying principal is alice, as in restactd's own run: AUTHZ/OWNER-01 deploys at conf as alice, and under
    // strict binding that needs the object the setup's deploys created to be hers.
    RESTACT_CONFORMANCE_TOKEN: await mint(DEPLOYER_SUBJECT, { scope: "identity:disclose" }),
    // identity:disclose is the consent a signed-in caller needs for set-subject on a verb it does not own, under the
    // pairwise identity this core runs (OPT/WSCOPE-SETSUBJECT calls the verb as alice, deployed by the other principal).
    RESTACT_TOKEN_ALICE: await mint("alice", { scope: "identity:disclose" }),
    RESTACT_TOKEN_BOB: await mint("bob", { scope: "identity:disclose" }),
    RESTACT_TOKEN_GROUPS: await mint("gina", { groups: ["builders"] }),
    RESTACT_TOKEN_OPERATOR: await mint(OPERATOR_SUBJECT),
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
  // The second pass's selection (ADR 0008, "The second pass"); the core pass sets neither.
  only?: readonly string[];
  requireFeatures?: readonly string[];
  // The secrets mount path the webhook checks write their keys under, the subject that owns them, and the path of the
  // secrets checks.
  webhook?: { secretPath: string; owner: string; secretsPath: string };
}): Record<string, string> => ({
  PATH: a.parent.PATH ?? "",
  RESTACT_BASE_URL: a.baseUrl,
  RESTACT_CONFORMANCE_NO_SETUP: "1",
  RESTACT_CONFORMANCE_TIMING: "1",
  // Required, not computed from discovery: a core that loses a feature then fails its checks instead of skipping.
  RESTACT_CONFORMANCE_REQUIRE_FEATURES: (a.requireFeatures ?? REQUIRED_FEATURES).join(","),
  ...(a.only ? { RESTACT_CONFORMANCE_ONLY: a.only.join(",") } : {}),
  ...a.tokens,
  RESTACT_FIX_DEMO: a.fixtures.demo,
  RESTACT_FIX_WC: a.fixtures.wc,
  RESTACT_FIX_NET: a.fixtures.net,
  RESTACT_FIX_COUNTER: a.fixtures.counter,
  RESTACT_FIX_OBJPROBE: a.fixtures.objprobe,
  RESTACT_FIX_BYTES: a.fixtures.bytes,
  ...(a.only
    ? { RESTACT_FIX_HTTP: a.fixtures.http, RESTACT_FIX_HTTP_QUERY: a.fixtures.httpQuery }
    : {}),
  ...(a.webhook
    ? {
        RESTACT_CONFORMANCE_WEBHOOK_SECRET_PATH: a.webhook.secretPath,
        RESTACT_CONFORMANCE_WEBHOOK_OWNER: a.webhook.owner,
        RESTACT_CONFORMANCE_SECRETS_PATH: a.webhook.secretsPath,
      }
    : {}),
});

// Throws with a message on a relative dir or a missing binary.
export const checkInputs = (dir: string): { bin: string } => {
  if (!isAbsolute(dir)) throw new Error(`RESTACTD_DIR must be an absolute path, got "${dir}"`);
  const bin = join(dir, "target/debug/restact-conformance");
  if (!existsSync(bin))
    throw new Error(`RESTACTD_DIR: ${bin} does not exist (build restact-conformance first)`);
  return { bin };
};

export type Inputs = { bin: string; fixtures: Fixtures };

// One binary, a restactd checkout's (RESTACTD_DIR) or the released one (RESTACT_CONFORMANCE_BIN), and in both cases the
// asset's fixtures directory: the binary's checks need real wasm. Throws with a message otherwise.
export const resolveInputs = (env: NodeJS.ProcessEnv): Inputs => {
  const dir = env.RESTACTD_DIR;
  const fx = env.RESTACT_CONFORMANCE_FIXTURES;
  if (dir && env.RESTACT_CONFORMANCE_BIN) {
    throw new Error("set exactly one of RESTACTD_DIR or RESTACT_CONFORMANCE_BIN, not both");
  }
  if (!dir && !env.RESTACT_CONFORMANCE_BIN && !fx) {
    throw new Error(
      "set RESTACTD_DIR (a built restactd checkout) or RESTACT_CONFORMANCE_BIN, with RESTACT_CONFORMANCE_FIXTURES (absolute paths)",
    );
  }
  const bin = dir ? checkInputs(dir).bin : env.RESTACT_CONFORMANCE_BIN;
  if (!bin) throw new Error("RESTACT_CONFORMANCE_BIN must be set (or RESTACTD_DIR)");
  if (!fx) throw new Error("RESTACT_CONFORMANCE_FIXTURES must be set with the binary");
  for (const [name, v] of [
    ["RESTACT_CONFORMANCE_BIN", bin],
    ["RESTACT_CONFORMANCE_FIXTURES", fx],
  ] as const) {
    if (!isAbsolute(v)) throw new Error(`${name} must be an absolute path, got "${v}"`);
  }
  const f = (n: string) => join(fx, n);
  const fixtures = {
    demo: f("demo.wasm"),
    wc: f("word_count.wasm"),
    net: f("netizen.wasm"),
    counter: f("counter.js"),
    http: f("http_probe.wasm"),
    httpQuery: f("http_probe_query.wasm"),
    objprobe: f("obj_probe_wscope_sdk.wasm"),
    bytes: f("bytes_sdk.wasm"),
  };
  for (const p of [bin, ...Object.values(fixtures)]) {
    if (!existsSync(p)) throw new Error(`${p} does not exist`);
  }
  return { bin, fixtures };
};

export type ClosableRunner = CoreOptions["runner"] & { close(): Promise<unknown> };

// The runner, memoryStore, bearerProvider on 127.0.0.1:0 under /restact.
export const startServer = async (
  opts: {
    httpVerbs?: NonNullable<CoreOptions["httpVerbs"]>;
    accessors?: NonNullable<CoreOptions["accessors"]>;
    webhooks?: boolean;
    // The runner under test; the thread pool by default.
    makeRunner?: () => ClosableRunner | Promise<ClosableRunner>;
  } = {},
): Promise<Server> => {
  const secret = newSecret();
  const pool = await (opts.makeRunner ?? createPool)();
  try {
    return await serve(pool, secret, opts);
  } catch (e) {
    // The first error is the one to report.
    await pool.close().catch(() => {});
    throw e;
  }
};

const serve = async (
  pool: ClosableRunner,
  secret: Uint8Array,
  opts: NonNullable<Parameters<typeof startServer>[0]>,
): Promise<Server> => {
  const { objects, verbs, artifacts } = memoryStore();
  const core = createCore({
    basePath: BASE,
    runner: pool,
    etagKey: "k".repeat(32),
    // The MCP checks run only with verb-http-handler (ADR 0017), so the second pass turns `httpVerbs` on.
    mcp: true,
    ...(opts.httpVerbs ? { httpVerbs: opts.httpVerbs } : {}),
    // The third pass (ADR 0039).
    ...(opts.accessors ? { accessors: opts.accessors } : {}),
    // ADR 0032: the webhook checks need a secrets mount and a durable ledger. The mount's shape is what
    // WEBHOOK_SECRET_PATH names. The ledger is in memory and one run is one process, so the durability the core asks
    // for (a restart keeps it) is claimed, not kept.
    ...(opts.webhooks
      ? {
          secrets: { mounts: [WEBHOOK_MOUNT], backend: memorySecrets() },
          webhooks: { ledger: { ...memoryLedger(), durable: true } },
        }
      : {}),
    objects,
    verbs,
    artifacts,
    // Strict, the default under authentication (ADR 0027): the checks that deploy create their own anchors. The
    // root-scope gate applies in both modes, so only the operator subject may deploy at root scope.
    objectBinding: "strict",
    // ADR 0038: advertise runs-as-owner in every pass so discovery and the owner-run checks see it.
    runsAsOwner: true,
    // ADR 0029 section 8: the core honors Idempotency-Key and advertises `idempotency-key`, so REC/IDEM-01 runs.
    idempotency: { ledger: memoryLedger() },
    // ADR 0028: pairwise subjects, so the IDENT/* checks run instead of skipping on a missing feature. The key is fresh
    // per run; nothing in the run compares identifiers across runs.
    identity: { pairwiseKey: newSecret() },
    operator: (p) => p.sub === OPERATOR_SUBJECT,
    principal: bearerProvider({
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["HS256"],
      key: secret,
    }),
  });
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  // Before the listener, so nothing that can fail comes after it.
  const tokens = await mintTokens(secret);
  const srv = await listen(app, { problems: true });
  return {
    baseUrl: `${srv.origin}${BASE}`,
    secret,
    tokens,
    objects,
    close: async () => {
      await srv.close();
      await pool.close();
    },
  };
};

// The object path a port's pattern is anchored at (ADR 0027 section 3): the literal segments before the first `{id}`.
// "" is a root-scope port, which has no anchor.
export const anchorOfPort = (q: string): string => {
  const pattern = decodeURIComponent(q.split("&")[0]?.split(":")[0] ?? "");
  const literal: string[] = [];
  for (const seg of pattern.split("/").filter(Boolean)) {
    if (seg === "{id}") break;
    literal.push(seg);
  }
  return literal.length ? `/${literal.join("/")}` : "";
};

// Calls a chain of `depth` verbs until it answers 200, at most `tries` calls in all; `call` gives the status. The first
// call is the whole chain, so its time shows the cold path. A chain starts a worker only when it reaches that level, and a
// timeout ends all of them, so calling the whole chain again would start from nothing each time. After a 504 the chain
// grows by one level per call, which starts one worker and keeps the others. Any other answer is a fault, not a slow
// start, and ends the warm-up.
export const warmChain = async (
  call: (depth: number) => Promise<number>,
  depth: number,
  tries: number,
): Promise<boolean> => {
  let next = depth;
  for (let i = 0; i < tries; i++) {
    const status = await call(next);
    if (status !== 200 && status !== 504) return false;
    if (status === 200 && next === depth) return true;
    next = status === 200 ? next + 1 : Math.min(2, depth);
  }
  return false;
};

// Deploys PORTS under `token`, the root-scope ports under `operatorToken`; rejects on any answer
// but 201.
export const deployPorts = async (
  baseUrl: string,
  token: string,
  operatorToken: string,
  ports: readonly Port[] = PORTS,
): Promise<void> => {
  // Strict binding (ADR 0027): a verb binds to an object that exists, so each port's anchor and its ancestors are
  // created first, by the deploying principal, and nothing else is.
  const anchors = new Set(ports.map(({ q }) => anchorOfPort(q)).filter(Boolean));
  for (const path of [...anchors].sort((x, y) => x.length - y.length || x.localeCompare(y))) {
    const res = await fetch(`${baseUrl}/act${path}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "if-none-match": "*",
      },
      body: "{}",
    });
    if (!res.ok) throw new Error(`anchor ${path} answered ${res.status}: ${await res.text()}`);
  }
  await deployVerbs(baseUrl, token, operatorToken, ports);
};

// The deploys alone, for ports whose anchors exist already.
export const deployVerbs = async (
  baseUrl: string,
  token: string,
  operatorToken: string,
  ports: readonly Port[],
): Promise<void> => {
  for (const { q, source } of ports) {
    const by = anchorOfPort(q) === "" ? operatorToken : token;
    const res = await fetch(`${baseUrl}/act/modules?verb=${q}`, {
      method: "POST",
      headers: { authorization: `Bearer ${by}`, "content-type": "text/javascript" },
      body: source === "demo" ? DEMO : WORD_COUNT,
    });
    if (res.status !== 201)
      throw new Error(`deploy ${q} answered ${res.status}, not 201: ${await res.text()}`);
  }
};

// Every id whose outcome differs between a run and the pinned table, that only one of them has, or that one of them
// prints twice.
export const sameCells = (results: readonly Line[], pinned: readonly Line[]): string[] => {
  const twice = (lines: readonly Line[], where: string) =>
    [...new Set(lines.map((l) => l.id).filter((id, i, all) => all.indexOf(id) !== i))].map(
      (id) => `${id} is printed twice in the ${where}`,
    );
  const got = new Map(results.map((r) => [r.id, r.outcome]));
  const want = new Map(pinned.map((r) => [r.id, r.outcome]));
  const differs = [...new Set([...want.keys(), ...got.keys()])]
    .filter((id) => got.get(id) !== want.get(id))
    .map((id) => `${id} is ${got.get(id) ?? "absent"}, pinned as ${want.get(id) ?? "absent"}`);
  return [...twice(results, "run"), ...twice(pinned, "pinned table"), ...differs];
};

// The time the binary printed for one check, which parseOutput drops.
export const checkMillis = (text: string, id: string): number | undefined => {
  for (const line of text.replace(ANSI, "").split("\n")) {
    const m = /^ +(?:PASS|FAIL|SKIP|WARN) (\S+) .*\[(\d+) ms\]$/.exec(line);
    if (m?.[1] === id) return Number(m[2]);
  }
  return undefined;
};

type Discovery = {
  service: { features: string[] };
  verbs: { route: string; verb: { name: string; capabilities: { interfaces?: string[] } } }[];
};

// Where two /.well-known/restact documents differ in what a verb can use: the service's features and each verb's
// interfaces.
export const sameDiscovery = (poolDoc: unknown, containedDoc: unknown): string[] => {
  const read = (doc: unknown) => {
    const { service, verbs } = doc as Discovery;
    const all = new Map([["service.features", service.features]]);
    for (const { route, verb } of verbs)
      all.set(`${route} ${verb.name}`, verb.capabilities.interfaces ?? []);
    return all;
  };
  const pool = read(poolDoc);
  const contained = read(containedDoc);
  const out: string[] = [];
  for (const key of new Set([...pool.keys(), ...contained.keys()])) {
    const a = pool.get(key);
    const b = contained.get(key);
    if (!a || !b) {
      out.push(`${key}: only on the ${a ? "pool" : "contained"} server`);
      continue;
    }
    const onlyA = a.filter((x) => !b.includes(x));
    const onlyB = b.filter((x) => !a.includes(x));
    if (onlyA.length) out.push(`${key}: ${onlyA.join(", ")} only on the pool server`);
    if (onlyB.length) out.push(`${key}: ${onlyB.join(", ")} only on the contained server`);
  }
  return out;
};
