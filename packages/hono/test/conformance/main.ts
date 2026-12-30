// `pnpm conformance`: runs restact-conformance against this repository's core in three passes, --profile core and then
// the full profile narrowed to the HTTP Verbs and MCP checks, and to the accessor checks, and exits 0 only when every
// run is exactly the expected one (ADR 0008, ADR 0039). `--driver process` runs the same passes on the process pool
// under bubblewrap (ADR 0024), and `--driver external` on a Worker in workerd with the executor server beside it
// (ADR 0042).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { CoreOptions } from "../../../core/src/index.ts";
import type { ProcessPool } from "../../../runner/src/node/process/index.ts";
import {
  ACCESSOR_EXPECTED,
  ACCESSOR_ONLY,
  ACCESSOR_PASSES,
  ACCESSOR_REQUIRED_FEATURES,
  ACCESSOR_SKIPS,
  COMPOSITION_ONLY,
  EXPECTED,
  EXPECTED_PASSES,
  EXPECTED_SKIPS,
  type Expected,
  HTTPV_EXPECTED,
  HTTPV_ONLY,
  HTTPV_PASSES,
  HTTPV_REQUIRED_FEATURES,
  HTTPV_SKIPS,
  REQUIRED_FEATURES,
} from "./expected.ts";
import type { ExternalServer } from "./external.ts";
import {
  binaryEnv,
  checkMillis,
  DEPLOYER_SUBJECT,
  deployPorts,
  deployVerbs,
  documentDiff,
  type Exit,
  type Inputs,
  judge,
  type Parsed,
  PORTS,
  parseOutput,
  resolveInputs,
  SECRETS_PATH,
  type Server,
  sameCells,
  startServer,
  WEBHOOK_SECRET_PATH,
  warmChain,
} from "./harness.ts";

// The binary gets five minutes per pass: a hung check must fail the run, not the CI job's own timeout.
const LIMIT_MS = 5 * 60_000;

type Pass = {
  name: string;
  args: string[];
  only?: readonly string[];
  requireFeatures: readonly string[];
  httpVerbs?: NonNullable<CoreOptions["httpVerbs"]>;
  accessors?: NonNullable<CoreOptions["accessors"]>;
  webhooks?: boolean;
  names: { passes: string; skips: string };
  expected: readonly Expected[];
  passes: number;
  skips: number;
};

const PASSES: Pass[] = [
  {
    name: "core",
    args: ["--profile", "core"],
    requireFeatures: REQUIRED_FEATURES,
    expected: EXPECTED,
    passes: EXPECTED_PASSES,
    skips: EXPECTED_SKIPS,
    names: { passes: "EXPECTED_PASSES", skips: "EXPECTED_SKIPS" },
  },
  {
    name: "http-verbs",
    args: [], // no --profile: the full profile is the default
    only: HTTPV_ONLY,
    requireFeatures: HTTPV_REQUIRED_FEATURES,
    httpVerbs: {},
    webhooks: true,
    expected: HTTPV_EXPECTED,
    passes: HTTPV_PASSES,
    skips: HTTPV_SKIPS,
    names: { passes: "HTTPV_PASSES", skips: "HTTPV_SKIPS" },
  },
  {
    name: "accessors",
    args: [], // the OPT/ cells need the full profile
    only: ACCESSOR_ONLY,
    requireFeatures: ACCESSOR_REQUIRED_FEATURES,
    accessors: { implicitBinding: "allow" },
    expected: ACCESSOR_EXPECTED,
    passes: ACCESSOR_PASSES,
    skips: ACCESSOR_SKIPS,
    names: { passes: "ACCESSOR_PASSES", skips: "ACCESSOR_SKIPS" },
  },
];

// `--composition --runtime deno|bun` (#614): only the composition cells, each expected as the Node run's pinned table has
// it, on a Deno or Bun host whose pool slots are child processes. The runtime flag is checked against the globals so a
// leg that quietly ran under Node fails.
type Args = { composition: boolean; driver?: string; runtime?: string };
// Undefined for anything else: a mistyped argument must not run the default legs and pass.
const parseArgs = (argv: readonly string[]): Args | undefined => {
  const out: Args = { composition: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--composition") out.composition = true;
    else if (argv[i] === "--driver") out.driver = argv[++i] ?? "";
    else if (argv[i] === "--runtime") out.runtime = argv[++i] ?? "";
    else return undefined;
  }
  if (
    out.driver !== undefined &&
    (!["process", "external"].includes(out.driver) || out.composition)
  )
    return undefined;
  return out.runtime !== undefined && !out.composition ? undefined : out;
};
const ARGS = parseArgs(process.argv.slice(2));
const COMPOSITION = ARGS?.composition === true;
const DRIVER = ARGS?.driver;
const PINNED: Record<string, string> = {
  core: "pinned-run.txt",
  "http-verbs": "pinned-run-http-verbs.txt",
  accessors: "pinned-run-accessors.txt",
};
const ONLY: Record<string, readonly string[]> = {
  core: COMPOSITION_ONLY.core,
  "http-verbs": COMPOSITION_ONLY.httpVerbs,
  accessors: COMPOSITION_ONLY.accessors,
};
const pinnedTable = (pass: string): Parsed["results"] =>
  parseOutput(readFileSync(new URL(PINNED[pass] as string, import.meta.url), "utf8")).results;
const pinnedCells = (pass: string): Parsed["results"] =>
  pinnedTable(pass).filter((r) => ONLY[pass]?.some((p) => r.id.startsWith(p)));
const narrowed = (pass: Pass): Pass => {
  const cells = pinnedCells(pass.name);
  const count = (o: string) => cells.filter((c) => c.outcome === o).length;
  return {
    ...pass,
    only: ONLY[pass.name] as readonly string[],
    expected: pass.expected.filter((e) => cells.some((c) => c.id === e.id)),
    passes: count("PASS"),
    skips: count("SKIP"),
  };
};
const runtimeProblem = (): string | undefined => {
  const want = ARGS?.runtime;
  const g = globalThis as { Deno?: unknown; Bun?: unknown };
  const have = g.Deno !== undefined ? "deno" : g.Bun !== undefined ? "bun" : "node";
  return want === have ? undefined : `--runtime ${want} but this process is ${have}`;
};

// The pool starts a slot on first use, and OPT/COMP-05 (depth 8) needs eight slots within the verb's 2 s wall. Measured
// on one 2026-12-15 run (Deno 2.9.7, Bun 1.4.4): the cold chain answers in about 0.8 s on child processes, so the cell
// passes unwarmed with 1.2 s to spare, but a hosted runner starts processes slower and cold starts under load are #619.
// The leg therefore warms the chain until depth 8 answers, so every slot exists when the binary starts; the wall and the
// pool's size stay as in the Node run. Each call's time is printed, and a cold first call that is not 200 raises a
// ::warning:: so a slow or broken cold path shows on the run without failing it.
const warmPool = async (baseUrl: string, token: string): Promise<string | undefined> => {
  let calls = 0;
  let last = "";
  const warm = await warmChain(
    async (depth) => {
      const t = Date.now();
      const res = await fetch(`${baseUrl}/act/conf:c0`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
        body: `${Array.from({ length: depth - 1 }, (_, i) => `call conf:c${i + 1}`).join(" ")} echo x`,
      });
      const text = await res.text();
      calls++;
      const ok = res.status === 200;
      last = `the last call, at depth ${depth}, was ${res.status} ${text.slice(0, 200)}`;
      console.log(
        `conformance: warm-up ${calls}: ${res.status} in ${Date.now() - t} ms at depth ${depth} ${ok ? "" : text.slice(0, 300)}`,
      );
      if (!ok && calls === 1)
        console.log(
          `::warning::conformance: the first depth-8 call was ${res.status}, not 200; the pool's cold path is slow or broken`,
        );
      return res.status;
    },
    8,
    10,
  );
  return warm ? undefined : `the depth-8 chain never answered 200; ${last}`;
};

const POOL_OPTIONS = { size: 8 };
const SPARE_LIMIT_MS = 30_000;
const CHAIN = PORTS.filter(({ q }) => /^conf:c\d&/.test(q));
// conf:fan's starts: itself, its 16 children in turn and the one that is refused (OPT/COMP-06).
const FAN = PORTS.filter(({ q }) => q.startsWith("conf:fan&"));
const FAN_STARTS = 18;
// The core's default wall, which the chain and the fan have on the thread pool, and its ceiling.
const WALL_MS = 2_000;
const MAX_WALL_MS = 30_000;
const wallFor = (starts: number, startMs: number): number =>
  Math.min(WALL_MS + starts * startMs, MAX_WALL_MS);

// All the leg reads of a pool, the executor server's too.
type Spares = Pick<ProcessPool, "executors">;
type Contained = Omit<Server, "objects">;

// A child serves one job, so a used spare is gone until its successor has started.
const allSpares = async (pool: Spares): Promise<void> => {
  const end = Date.now() + SPARE_LIMIT_MS;
  while (pool.executors.spare < POOL_OPTIONS.size) {
    if (Date.now() > end)
      throw new Error(
        `conformance: ${pool.executors.spare} of ${POOL_OPTIONS.size} spare children after ${SPARE_LIMIT_MS / 1000} s`,
      );
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const discovery = async (server: Contained): Promise<unknown> => {
  const res = await fetch(`${server.baseUrl}/.well-known/restact`, {
    headers: { authorization: `Bearer ${server.tokens.RESTACT_CONFORMANCE_TOKEN}` },
  });
  if (!res.ok) throw new Error(`discovery answered ${res.status}: ${await res.text()}`);
  return res.json();
};

// Deploys the pass's verbs on the contained server, with walls on the chain and the fan that hold their starts on this
// machine, and throws unless its discovery document is that of a thread pool server with the same verbs and walls.
const prepareContained = async (
  server: Contained,
  pool: Spares,
  options: Parameters<typeof startServer>[0],
): Promise<void> => {
  const { RESTACT_CONFORMANCE_TOKEN: token, RESTACT_TOKEN_OPERATOR: operator } = server.tokens;
  const reference = await startServer(options);
  const compare = async () => {
    const differs = documentDiff(await discovery(reference), await discovery(server));
    if (differs.length)
      throw new Error(`conformance: discovery differs from the pool's:\n${differs.join("\n")}`);
  };
  try {
    // Before any deploy too: a runner that lacks a feature can refuse a port without naming the feature.
    await compare();
    const unwalled = PORTS.filter((p) => !CHAIN.includes(p) && !FAN.includes(p));
    await deployPorts(server.baseUrl, token, operator, unwalled);
    const call = async () => {
      await allSpares(pool);
      const t = Date.now();
      const res = await fetch(`${server.baseUrl}/act/conf:other`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
        body: "echo x",
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`conformance: the timing call answered ${res.status}: ${text}`);
      await allSpares(pool);
      return Date.now() - t;
    };
    // The first call also pays for this server's invoke path running for the first time, before V8 has compiled it, so
    // the second one is timed.
    await call();
    const start = await call();
    const chainWall = wallFor(CHAIN.length, start);
    const fanWall = wallFor(FAN_STARTS, start);
    console.log(
      `conformance: one start took ${start} ms; the chain's wall_ms is ${chainWall}, conf:fan's is ${fanWall}`,
    );
    const walled = (ports: typeof PORTS, wall: number) =>
      ports.map((p) => ({ ...p, q: `${p.q}&wall_ms=${wall}` }));
    const sized = [...walled(CHAIN, chainWall), ...walled(FAN, fanWall)];
    await deployVerbs(server.baseUrl, token, operator, sized);

    // In the same two steps: discovery lists verbs in deploy order.
    const { RESTACT_CONFORMANCE_TOKEN: refToken, RESTACT_TOKEN_OPERATOR: refOperator } =
      reference.tokens;
    await deployPorts(reference.baseUrl, refToken, refOperator, unwalled);
    await deployVerbs(reference.baseUrl, refToken, refOperator, sized);
    // Two documents that lack the same verbs compare as equal. At least, since a pass can list a built-in verb too.
    for (const [name, side] of [
      ["the pool server's", reference],
      ["the contained server's", server],
    ] as const) {
      const { verbs } = (await discovery(side)) as { verbs: unknown[] };
      if (verbs.length < PORTS.length)
        throw new Error(
          `conformance: ${name} discovery lists ${verbs.length} verbs after the deploys, fewer than the ${PORTS.length} deployed`,
        );
    }
    await compare();
  } finally {
    await reference.close();
  }
  await allSpares(pool);
};

// Node's default for these ends the process without close(), which would leave workerd and both directories.
const STOP_CODES = { SIGINT: 130, SIGTERM: 143 } as const;
const CLOSE_LIMIT_MS = 20_000;
// A supervisor can send one stop twice (GNU timeout sends SIGTERM to the child and to its group).
const REPEAT_MS = 1_000;
const stop = new AbortController();

// Until the returned function is called, a signal ends the external pass and then the process; a later one, or a close
// that hangs, ends the process as it is.
const stopOnSignal = (opening: () => Promise<ExternalServer> | undefined): (() => void) => {
  const signals = Object.keys(STOP_CODES) as (keyof typeof STOP_CODES)[];
  let first = 0;
  const onSignal = (signal: NodeJS.Signals) => {
    const code = STOP_CODES[signal as keyof typeof STOP_CODES];
    if (stop.signal.aborted) {
      if (performance.now() - first < REPEAT_MS) return;
      process.exit(code);
    }
    first = performance.now();
    console.error(`conformance: ${signal}: ending the pass`);
    setTimeout(() => process.exit(code), CLOSE_LIMIT_MS);
    // Also kills the binary and workerd, and rejects a start that is on its way.
    stop.abort(new Error(`conformance: ${signal}: the pass is ended`));
    void Promise.resolve(opening())
      // A start that was rejected has already ended what it had.
      .then(
        (server) => server?.close(),
        () => {},
      )
      .catch((e: unknown) => console.error(e instanceof Error ? e.message : e))
      .finally(() => process.exit(code));
  };
  for (const s of signals) process.on(s, onSignal);
  return () => {
    // Kept once a signal has come, so that a later one still gives its code.
    if (stop.signal.aborted) return;
    for (const s of signals) process.off(s, onSignal);
  };
};

const printReport = async (pass: string, server: ExternalServer): Promise<void> => {
  console.error(`conformance: ${pass}: what the server and the front report:`);
  for (const line of await server.report()) console.error(line);
};

// Returns the pass's problems, each already printed.
const runPass = async (pass: Pass, inputs: Inputs): Promise<number> => {
  let server: Contained | undefined;
  let external: ExternalServer | undefined;
  let opening: Promise<ExternalServer> | undefined;
  const release = DRIVER === "external" ? stopOnSignal(() => opening) : undefined;
  try {
    const { bin, fixtures } = inputs;
    console.log(`\nconformance: pass ${pass.name}`);
    const options = {
      ...(pass.httpVerbs ? { httpVerbs: pass.httpVerbs } : {}),
      ...(pass.accessors ? { accessors: pass.accessors } : {}),
      ...(pass.webhooks ? { webhooks: true } : {}),
    };
    if (DRIVER === "process") {
      // Loaded here: the Deno and Bun legs have no use for it.
      const { createProcessPool } = await import("../../../runner/src/node/process/index.ts");
      let started: ProcessPool | undefined;
      server = await startServer({
        ...options,
        makeRunner: async () => {
          started = await createProcessPool(POOL_OPTIONS);
          return started;
        },
      });
      const pool = started as ProcessPool;
      const { containment } = pool;
      console.log(
        `conformance: process pool ${JSON.stringify(POOL_OPTIONS)}, maxRunningPerKey not passed (default: size less 1), containment ${JSON.stringify(containment)}`,
      );
      // A green run on a pool that contains nothing would say the wrong thing.
      if (containment.preset !== "bubblewrap" || containment.reach !== "test") {
        console.error('conformance: the pool is not bubblewrap with reach "test"');
        return 2;
      }
      await prepareContained(server, pool, options);
    } else if (DRIVER === "external") {
      // Loaded here: it brings the bundler and workerd, which no other leg needs.
      const { startExternalServer } = await import("./external.ts");
      opening = startExternalServer(options, stop.signal);
      external = await opening;
      server = external;
      const { containment } = external;
      console.log(
        `conformance: executor server, pool ${JSON.stringify(POOL_OPTIONS)}, containment of the server ${JSON.stringify(containment.server)}, of the front ${JSON.stringify(containment.front)}`,
      );
      for (const side of ["server", "front"] as const) {
        const report = containment[side];
        if (
          report?.preset !== "bubblewrap" ||
          report.reach !== "test" ||
          report.uncontained !== false
        ) {
          console.error(`conformance: the ${side} is not bubblewrap with reach "test"`);
          return 2;
        }
      }
      await prepareContained(server, external.pool, options);
    } else {
      server = await startServer(options);
      await deployPorts(
        server.baseUrl,
        server.tokens.RESTACT_CONFORMANCE_TOKEN,
        server.tokens.RESTACT_TOKEN_OPERATOR,
      );
    }
    if (COMPOSITION) {
      const bad = await warmPool(server.baseUrl, server.tokens.RESTACT_CONFORMANCE_TOKEN);
      if (bad) {
        console.error(`conformance: ${bad}`);
        return 1;
      }
    }
    stop.signal.throwIfAborted();
    // Async: the server shares this process, and a synchronous spawn would starve it.
    const child = spawn(bin, pass.args, {
      signal: stop.signal,
      killSignal: "SIGKILL",
      env: binaryEnv({
        parent: process.env,
        baseUrl: server.baseUrl,
        tokens: server.tokens,
        fixtures,
        only: pass.only,
        requireFeatures: pass.requireFeatures,
        ...(pass.webhooks
          ? {
              webhook: {
                secretPath: WEBHOOK_SECRET_PATH,
                owner: DEPLOYER_SUBJECT,
                secretsPath: SECRETS_PATH,
              },
            }
          : {}),
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    // Only stdout is the table; stderr is for the user.
    let text = "";
    child.stdout.on("data", (s: string) => {
      text += s;
      process.stdout.write(s);
    });
    child.stderr.on("data", (s: string) => process.stderr.write(s));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, LIMIT_MS);
    const exit = await new Promise<Exit>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (c, signal) => resolve({ code: c, signal }));
    }).finally(() => clearTimeout(timer));
    const parsed = parseOutput(text);
    // Only the contained legs have a DRIVER.
    for (const id of DRIVER ? ["OPT/COMP-05", "OPT/COMP-06"] : []) {
      const millis = checkMillis(text, id);
      if (millis !== undefined) console.log(`conformance: ${pass.name}: ${id} took ${millis} ms`);
    }
    const problems = judge(parsed, exit, pass.expected, pass.passes, pass.skips, pass.names);
    const pinned = COMPOSITION ? pinnedCells(pass.name) : pinnedTable(pass.name);
    problems.push(...sameCells(parsed.results, pinned));
    let others: string[] = [];
    if (external) {
      // A child that replaces a used one starts after the binary's last call, and can break the protocol then.
      await allSpares(external.pool).catch((e: Error) => {
        problems.push(e.message.replace(/^conformance: /, ""));
      });
      const events = await external.events();
      problems.push(...events.breaches);
      others = events.others;
    }
    if (timedOut) problems.push(`the binary ran past ${LIMIT_MS / 1000} s and was killed`);
    for (const p of problems) console.error(`conformance: ${p}`);
    console.log(
      problems.length
        ? `\nconformance: ${pass.name}: ${problems.length} problem(s)`
        : `\nconformance: ${pass.name}: as expected`,
    );
    // A failing pass's report has every event.
    if (problems.length && external) await printReport(pass.name, external);
    else for (const line of others) console.log(`conformance: ${pass.name}: event: ${line}`);
    return problems.length ? 1 : 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    // The first error is the one to report.
    if (external) await printReport(pass.name, external).catch(() => {});
    return 2;
  } finally {
    await server?.close();
    release?.();
  }
};

// Every pass always runs, so one red does not hide the other; the worst exit wins.
const main = async (): Promise<number> => {
  if (!ARGS) {
    console.error(
      "conformance: the arguments are none, --driver process or external, or --composition --runtime deno|bun",
    );
    return 2;
  }
  let inputs: Inputs;
  try {
    inputs = resolveInputs(process.env);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    return 2;
  }
  if (COMPOSITION) {
    const bad = runtimeProblem();
    if (bad) {
      console.error(`conformance: ${bad}`);
      return 2;
    }
  }
  let worst = 0;
  for (const pass of COMPOSITION ? PASSES.map(narrowed) : PASSES) {
    if (stop.signal.aborted) break;
    worst = Math.max(worst, await runPass(pass, inputs));
  }
  return worst;
};

// exitCode rather than process.exit, so piped output drains.
process.exitCode = await main();
