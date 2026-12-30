// `pnpm conformance`: runs restact-conformance against this repository's core in three passes, --profile core and then
// the full profile narrowed to the HTTP Verbs and MCP checks, and to the accessor checks, and exits 0 only when every
// run is exactly the expected one (ADR 0008, ADR 0039).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { CoreOptions } from "../../../core/src/index.ts";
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
import {
  binaryEnv,
  DEPLOYER_SUBJECT,
  deployPorts,
  type Exit,
  type Inputs,
  judge,
  type Parsed,
  parseOutput,
  resolveInputs,
  SECRETS_PATH,
  type Server,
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
const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : (process.argv[i + 1] ?? "");
};
const COMPOSITION = process.argv.includes("--composition");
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
const pinnedCells = (pass: string): Parsed["results"] =>
  parseOutput(
    readFileSync(new URL(PINNED[pass] as string, import.meta.url), "utf8"),
  ).results.filter((r) => ONLY[pass]?.some((p) => r.id.startsWith(p)));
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
  const want = arg("--runtime");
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

// Returns the pass's problems, each already printed.
const runPass = async (pass: Pass, inputs: Inputs): Promise<number> => {
  let server: Server | undefined;
  try {
    const { bin, fixtures } = inputs;
    console.log(`\nconformance: pass ${pass.name}`);
    server = await startServer({
      ...(pass.httpVerbs ? { httpVerbs: pass.httpVerbs } : {}),
      ...(pass.accessors ? { accessors: pass.accessors } : {}),
      ...(pass.webhooks ? { webhooks: true } : {}),
    });
    await deployPorts(
      server.baseUrl,
      server.tokens.RESTACT_CONFORMANCE_TOKEN,
      server.tokens.RESTACT_TOKEN_OPERATOR,
    );
    if (COMPOSITION) {
      const bad = await warmPool(server.baseUrl, server.tokens.RESTACT_CONFORMANCE_TOKEN);
      if (bad) {
        console.error(`conformance: ${bad}`);
        return 1;
      }
    }
    // Async: the server shares this process, and a synchronous spawn would starve it.
    const child = spawn(bin, pass.args, {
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
    const problems = judge(
      parseOutput(text),
      exit,
      pass.expected,
      pass.passes,
      pass.skips,
      pass.names,
    );
    if (timedOut) problems.push(`the binary ran past ${LIMIT_MS / 1000} s and was killed`);
    for (const p of problems) console.error(`conformance: ${p}`);
    console.log(
      problems.length
        ? `\nconformance: ${pass.name}: ${problems.length} problem(s)`
        : `\nconformance: ${pass.name}: as expected`,
    );
    return problems.length ? 1 : 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    return 2;
  } finally {
    await server?.close();
  }
};

// Every pass always runs, so one red does not hide the other; the worst exit wins.
const main = async (): Promise<number> => {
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
  for (const pass of COMPOSITION ? PASSES.map(narrowed) : PASSES)
    worst = Math.max(worst, await runPass(pass, inputs));
  return worst;
};

// exitCode rather than process.exit, so piped output drains.
process.exitCode = await main();
