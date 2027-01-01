// A stand-in for restact-conformance in a checkout of its own, for the rows that run main.ts (9e, X6b). It records how
// it was called and the walls of the chain and the fan, then prints the pass's table.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const conf = join(import.meta.dirname, "conformance");
const pinned = (file: string) => readFileSync(join(conf, file), "utf8");

export const PINNED = {
  core: pinned("pinned-run.txt"),
  http: pinned("pinned-run-http-verbs.txt"),
  accessors: pinned("pinned-run-accessors.txt"),
};
// One PASS and one SKIP change places: every count stays, and no FAIL or WARN appears.
export const SWAPPED = PINNED.core
  .replace(/PASS (REC\/IDEM-01) /, "SWAP $1 ")
  .replace(/SKIP (IDENT\/INVOKER) /, "PASS $1 ")
  .replace(/SWAP (REC\/IDEM-01) /, "SKIP $1 ");

const FIXTURES = [
  "demo.wasm",
  "word_count.wasm",
  "netizen.wasm",
  "counter.js",
  "http_probe.wasm",
  "http_probe_query.wasm",
  "obj_probe_wscope_sdk.wasm",
  "bytes_sdk.wasm",
];

export type Wall = number | null | "absent";
export type Run = {
  args: string[];
  only: string;
  require: string;
  walls: (number | null)[];
  fan: Wall;
  at: number;
};

// One run for all the rows that only read its output.
export const runOnce = <T>(run: () => T) => {
  let result: T | undefined;
  return () => {
    result ??= run();
    return result;
  };
};

export const jsonLines = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as T)
    : [];

// Writes the checkout under root. during is JavaScript the stand-in runs before it prints, with fs, env and name (the
// pass: core, http or accessors) in scope; it may await.
export function standIn(
  root: string,
  { tables = {}, during = "" }: { tables?: Partial<typeof PINNED>; during?: string } = {},
): { env: Record<string, string>; runs: () => Run[] } {
  mkdirSync(join(root, "target/debug"), { recursive: true });
  mkdirSync(join(root, "fixtures"));
  for (const f of FIXTURES) writeFileSync(join(root, "fixtures", f), "x");
  const all = { ...PINNED, ...tables };
  for (const [name, text] of Object.entries(all)) writeFileSync(join(root, name), text);
  const runs = join(root, "runs.jsonl");
  const bin = join(root, "target/debug/restact-conformance");
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
const env = process.env;
(async () => {
  const res = await fetch(env.RESTACT_BASE_URL + "/.well-known/restact", {
    headers: { authorization: "Bearer " + env.RESTACT_CONFORMANCE_TOKEN },
  });
  const doc = await res.json();
  const at = Date.now();
  const wallOf = (name) => {
    const found = doc.verbs.find((e) => e.verb.name === name);
    if (!found) return "absent";
    return found.verb.capabilities.maxDurationSeconds ?? null;
  };
  const walls = Array.from({ length: 9 }, (_, i) => wallOf("c" + i));
  const fan = wallOf("fan");
  const args = process.argv.slice(2);
  const only = env.RESTACT_CONFORMANCE_ONLY || "";
  const require_ = env.RESTACT_CONFORMANCE_REQUIRE_FEATURES;
  fs.appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ args, only, require: require_, walls, fan, at }) + "\\n");
  const name = args[0] === "--profile" ? "core" : only.startsWith("OPT/HTTPV-") ? "http" : "accessors";
  ${during}
  const table = fs.readFileSync(${JSON.stringify(root)} + "/" + name, "utf8");
  process.stdout.write(table, () => process.exit(/^  FAIL /m.test(table) ? 1 : 0));
})();
`,
  );
  chmodSync(bin, 0o755);
  return {
    env: { RESTACTD_DIR: root, RESTACT_CONFORMANCE_FIXTURES: join(root, "fixtures") },
    runs: () => jsonLines<Run>(runs),
  };
}

// POSIX launches the fixture by its shebang. Only Windows needs an interpreter.
export const standInArgs =
  process.platform === "win32"
    ? ["--import", new URL("./fixtures/conformance/spawn-standin.ts", import.meta.url).href]
    : [];

// JavaScript for a stand-in that prints one table per invocation.
export const printTable = (files: string[], runs?: string) => `
const fs = require("node:fs");
const args = process.argv.slice(2);
const only = process.env.RESTACT_CONFORMANCE_ONLY || "";
const runs = ${JSON.stringify(runs)};
if (runs) fs.appendFileSync(runs, "ONLY=" + only + " ARGS=" + args.join(" ") + "\\n");
const files = ${JSON.stringify(files)};
const file = files[args[0] === "--profile" ? 0 : only.startsWith("OPT/HTTPV-") ? 1 : 2];
const table = fs.readFileSync(file, "utf8");
process.stdout.write(table);
process.exitCode = /^  FAIL /m.test(table) ? 1 : 0;
`;
