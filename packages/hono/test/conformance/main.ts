// `pnpm conformance`: runs restact-conformance against this repository's core in three passes, --profile core and then
// the full profile narrowed to the HTTP Verbs and MCP checks, and to the accessor checks, and exits 0 only when every
// run is exactly the expected one (ADR 0008, ADR 0039).
import { spawn } from "node:child_process";
import type { CoreOptions } from "../../../core/src/index.ts";
import {
  ACCESSOR_EXPECTED,
  ACCESSOR_ONLY,
  ACCESSOR_PASSES,
  ACCESSOR_REQUIRED_FEATURES,
  ACCESSOR_SKIPS,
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
  parseOutput,
  resolveInputs,
  type Server,
  startServer,
  WEBHOOK_SECRET_PATH,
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
          ? { webhook: { secretPath: WEBHOOK_SECRET_PATH, owner: DEPLOYER_SUBJECT } }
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
  let worst = 0;
  for (const pass of PASSES) worst = Math.max(worst, await runPass(pass, inputs));
  return worst;
};

// exitCode rather than process.exit, so piped output drains.
process.exitCode = await main();
