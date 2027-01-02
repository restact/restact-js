// Tests for w8.sh, the phase script of the one-time hosted run (#318, part of #314).
// Every command the script could reach (curl, wrangler, node, npm, npx, pnpm, systemd-run, timeout) is a stub that records its
// arguments and does nothing else, and PATH holds only those stubs and a short list of coreutils, so no phase can touch the
// network or run Node. HOME is a temporary directory. The env file of the stubbed run holds canary values, never real ones.
//
// CONTRACT (test/hosted/w8.sh, bash, run as "bash w8.sh <phase>"):
//   Phases: build, dry-run, secrets-gen, deploy, run, burst, teardown. No phase, or another word: usage on stderr that names all
//   seven, exit 2, nothing run.
//   Scratch: $W8_SCRATCH is the scratch directory build.ts fills; dry-run, deploy and teardown find wrangler.executor.jsonc,
//   wrangler.probe.jsonc and wrangler.front.jsonc there and need nothing else from it.
//   Files (all 0600, under $HOME/.config): restact-w8.env is the operator's token file, CLOUDFLARE_API_TOKEN and
//   CLOUDFLARE_ACCOUNT_ID as NAME=VALUE or export NAME=VALUE lines; the kit never writes it. restact-w8-secrets.env holds
//   W8_GATE and W8_TENANT_ROOT; restact-w8-run.env holds W8_GATE and W8_FRONT_URL and no other secret (secrets-gen writes the
//   gate to both files and the root to the first, the front URL is added after the deploy). deploy reads the token file and the
//   secrets file; teardown reads the token file only.
//   Wrapping. Every node, npm, npx and wrangler command runs as
//   "systemd-run --user --scope -q -p MemoryMax=2G -p MemorySwapMax=0 -p TasksMax=256 timeout <seconds> <command>".
//   build: node build.ts --out $W8_SCRATCH. dry-run: wrangler deploy --dry-run for each of the three configs, no network.
//   deploy: first lists the account's Workers through curl (header read from stdin with -H @-) and refuses, non-zero and with no
//   wrangler call, when any name starts with restact-w8-; then wrangler deploy for the probe, the executor and the front config,
//   in that order; then "wrangler secret bulk" for the front. The token reaches the commands only through the environment.
//   teardown: wrangler delete for the front, the executor, then the probe config, then two curl listings (scripts, Durable
//   Object namespaces). It prints only the names that start with restact-w8-.
//   run and burst: node run.ts --phase run|burst --out <dir> --env-file $HOME/.config/restact-w8-run.env, and nothing else
//   from the files: the API token is never in their environment and restact-w8.env is not read.
//   restact-w8.env is read by deploy and teardown only, in a subshell that runs "set -a" first; the script never turns on xtrace.
//   scripts/lint-sh.mts lists the script (or the hosted directory), so ShellCheck sees it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, it } from "node:test";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const SCRIPT = join(import.meta.dirname, "hosted", "w8.sh");
const FS = "\x1f";

const TOKEN = "cfut_CANARYtoken0123456789abcdefghijkl";
const ACCOUNT = "9f8e7d6c5b4a39281706f5e4d3c2b1a0";
const GATE = "gate-CANARY-" + "ab12cd34".repeat(6);
const ROOTKEY = "root-CANARY-" + "ef56ab78".repeat(6);
const FRONT_URL = "https://restact-w8-front.w8test.workers.dev";
const PHASES = ["build", "dry-run", "secrets-gen", "deploy", "run", "burst", "teardown"];

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "w8-sh-"));
  dirs.push(d);
  return d;
};
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const STUB = [
  "#!/bin/sh",
  'name=$(basename "$0")',
  'tok=0; [ -n "${CLOUDFLARE_API_TOKEN:-}" ] && tok=1',
  'gate=0; [ -n "${W8_GATE:-}" ] && gate=1',
  "line=\"$name$(printf '\\037')tok:$tok$(printf '\\037')gate:$gate\"",
  'for a in "$@"; do line="$line$(printf \'\\037\')$a"; done',
  'printf \'%s\\n\' "$line" >> "$W8_STUB_LOG"',
  'if [ -n "${W8_STUB_FAIL:-}" ]; then case " $* " in *"$W8_STUB_FAIL"*) exit 1 ;; esac; fi',
  'case "$name" in',
  "  curl)",
  '    case " $* " in *" @- "*) { cat; printf \'\\n\'; } >> "$W8_STUB_LOG.stdin" ;; esac',
  '    if [ -n "${W8_STUB_CURL_BODY:-}" ]; then printf \'%s\' "$W8_STUB_CURL_BODY"; else printf \'{"success":true,"result":[],"result_info":{"page":1,"total_pages":1}}\'; fi',
  // The call answered, then failed: a body that parses does not make a failed call a good one.
  '    case " $* " in *"${W8_STUB_LATE:-@@none@@}"*) exit 1 ;; esac',
  "    ;;",
  "  systemd-run)",
  // A JSON parse the script asks node for runs for real; every other wrapped command only answers.
  '    case " $* " in *" node -e "*)',
  '      while [ "$1" != node ]; do shift; done; shift',
  '      exec "$W8_REAL_NODE" "$@" ;;',
  "    esac",
  "    printf 'Deployed restact-w8 at %s\\n' \"$W8_STUB_URL\" ;;",
  "esac",
  "exit 0",
  "",
].join("\n");

// The only real programs a phase may reach: no curl, wrangler, node, npm, npx, pnpm, systemd-run or timeout among them.
const COREUTILS = [
  "sh",
  "bash",
  "cat",
  "mkdir",
  "chmod",
  "head",
  "tr",
  "od",
  "xxd",
  "date",
  "dirname",
  "basename",
  "rm",
  "grep",
  "sed",
  "awk",
  "cut",
  "sort",
  "uniq",
  "mktemp",
  "id",
  "env",
  "ls",
  "stat",
  "base64",
  "sha256sum",
  "wc",
  "tee",
  "true",
  "false",
  "test",
  "printf",
  "echo",
  "readlink",
  "realpath",
  "touch",
  "cp",
  "mv",
  "tail",
  "xargs",
  "openssl",
  "cmp",
  "dd",
  "umask",
];
const STUBBED = ["curl", "wrangler", "node", "npm", "npx", "pnpm", "systemd-run", "timeout"];

function rig(
  o: {
    curlBody?: string;
    envFile?: boolean;
    secretsFile?: boolean;
    runFile?: boolean;
    secretsText?: string;
    envText?: string;
    fail?: string;
    callerEnv?: Record<string, string>;
  } = {},
) {
  const base = tmp();
  const bin = join(base, "bin");
  const home = join(base, "home");
  const scratch = join(base, "scratch");
  mkdirSync(bin);
  mkdirSync(join(home, ".config"), { recursive: true });
  mkdirSync(scratch);
  for (const c of COREUTILS) {
    const r = spawnSync("sh", ["-c", "command -v " + c], { encoding: "utf8" }).stdout.trim();
    if (r.startsWith("/") && !existsSync(join(bin, c))) symlinkSync(r, join(bin, c));
  }
  for (const s of STUBBED) {
    writeFileSync(join(bin, s), STUB);
    chmodSync(join(bin, s), 0o755);
  }
  for (const n of ["executor", "probe", "front"])
    writeFileSync(join(scratch, "wrangler." + n + ".jsonc"), "{}");
  const envPath = join(home, ".config", "restact-w8.env");
  const runPath = join(home, ".config", "restact-w8-run.env");
  const secretsPath = join(home, ".config", "restact-w8-secrets.env");
  // The operator's file, as made by hand: two export lines and nothing of the run's own secrets.
  if (o.envFile !== false) {
    writeFileSync(
      envPath,
      o.envText ??
        [
          "export CLOUDFLARE_API_TOKEN=" + TOKEN,
          "export CLOUDFLARE_ACCOUNT_ID=" + ACCOUNT,
          "",
        ].join("\n"),
      { mode: 0o600 },
    );
  }
  if (o.secretsFile !== false) {
    writeFileSync(
      secretsPath,
      o.secretsText ?? ["W8_GATE=" + GATE, "W8_TENANT_ROOT=" + ROOTKEY, ""].join("\n"),
      { mode: 0o600 },
    );
  }
  if (o.runFile !== false)
    writeFileSync(runPath, ["W8_GATE=" + GATE, "W8_FRONT_URL=" + FRONT_URL, ""].join("\n"), {
      mode: 0o600,
    });
  const log = join(base, "stub.log");
  writeFileSync(log, "");
  const env: Record<string, string> = {
    PATH: bin,
    HOME: home,
    W8_SCRATCH: scratch,
    W8_STUB_LOG: log,
    W8_STUB_URL: FRONT_URL,
    W8_REAL_NODE: process.execPath,
    ...(o.curlBody ? { W8_STUB_CURL_BODY: o.curlBody } : {}),
    ...(o.fail ? { W8_STUB_FAIL: o.fail } : {}),
    ...o.callerEnv,
  };
  const sh = (...args: string[]) => {
    const r = spawnSync("bash", [SCRIPT, ...args], { env, encoding: "utf8", timeout: 30_000 });
    const calls = readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [name, tok, gate, ...argv] = l.split(FS);
        return {
          name: name as string,
          tok: tok === "tok:1",
          gate: gate === "gate:1",
          argv,
          text: argv.join(" "),
        };
      });
    const stdin = existsSync(log + ".stdin") ? readFileSync(log + ".stdin", "utf8") : "";
    return {
      code: r.status,
      out: (r.stdout ?? "") + (r.stderr ?? ""),
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      calls,
      stdin,
    };
  };
  return { sh, home, scratch, envPath, secretsPath, runPath, bin };
}
type Run = ReturnType<ReturnType<typeof rig>["sh"]>;
const SAFETY = /--user --scope -q -p MemoryMax=2G -p MemorySwapMax=0 -p TasksMax=256 timeout \d+ /;
const wrapped = (r: Run) => r.calls.filter((c) => c.name === "systemd-run");
const noSecretIn = (text: string, what: string) => {
  for (const s of [TOKEN, GATE, ROOTKEY])
    assert.ok(!text.includes(s), what + " carries " + s.slice(0, 12));
};

// ---- the script, read ----

it("the script exists, never turns on xtrace, and stops on errors and unset variables", () => {
  assert.ok(existsSync(SCRIPT), "test/hosted/w8.sh is missing");
  const t = readFileSync(SCRIPT, "utf8");
  assert.match(t, /^#!.*\bbash\b/);
  assert.match(t, /\bset -[a-z]*e/);
  assert.match(t, /\bset -[a-z]*u|-o nounset/);
  assert.ok(
    !/\bset\s+-[a-z]*x|\bset\s+-o\s+xtrace|\bbash\s+-[a-z]*x|\bsh\s+-[a-z]*x/.test(t),
    "xtrace would print the secrets",
  );
});

it("the token file and the secrets file are sourced only inside a subshell that starts with set -a", () => {
  const t = readFileSync(SCRIPT, "utf8");
  const sourcing = t
    .split("\n")
    .filter(
      (l) =>
        /^\s*[^#]*(\bsource\b|(^|[;&(]\s*)\.\s)\s*\S*restact-w8\.env/.test(l) ||
        (/restact-w8\.env/.test(l) && /\.\s+["']?[$~]/.test(l)),
    );
  assert.ok(sourcing.length >= 1, "nothing sources the env file");
  assert.match(
    t,
    /\(\s*set -a\b[^)]*restact-w8\.env|set -a\s*[;\n]\s*(\.|source)\s+\S*restact-w8\.env/,
  );
  assert.match(
    t,
    /\(\s*set -a\b[^)]*restact-w8-secrets\.env|set -a\s*[;\n]\s*(\.|source)\s+\S*restact-w8-secrets\.env/,
  );
});

it("every curl call reads its auth header from stdin", () => {
  const curls = readFileSync(SCRIPT, "utf8")
    .split("\n")
    .filter((l) => /^\s*[^#]*\bcurl\b/.test(l));
  assert.ok(curls.length >= 1);
  for (const l of curls) assert.ok(/-H\s+@-/.test(l), "curl line without -H @-: " + l.trim());
});

it("scripts/lint-sh.mts lists w8.sh, so ShellCheck sees it", () => {
  const t = readFileSync(join(ROOT, "scripts", "lint-sh.mts"), "utf8");
  assert.match(t, /w8\.sh|["']hosted["']/);
});

// Only the phase harness needs Bash, POSIX permissions and symlinks to Unix utilities.
const test = (name: string, run: () => void | Promise<void>) =>
  it(name, { skip: process.platform === "win32" && "requires a POSIX shell and file modes" }, run);

// ---- argument parsing ----

test("no phase and an unknown phase are refused with a usage that names the seven phases, and run nothing", () => {
  const r = rig();
  for (const args of [[], ["bogus"], ["Deploy"], ["deploy", "extra"]]) {
    const out = r.sh(...args);
    assert.equal(out.code, 2, JSON.stringify(args));
    for (const p of PHASES) assert.ok(out.stderr.includes(p), "usage lacks " + p);
    assert.deepEqual(out.calls, [], "a command ran for " + JSON.stringify(args));
  }
});

// ---- phases that must never see the token ----

test("build wraps node in the systemd-run line and builds into the scratch", () => {
  const r = rig();
  const out = r.sh("build");
  const w = wrapped(out);
  assert.ok(w.length >= 1, "no systemd-run call: the intercept did not fire");
  assert.ok(
    w.some(
      (c) =>
        SAFETY.test(c.text) &&
        /build\.ts/.test(c.text) &&
        c.text.includes("--out") &&
        c.text.includes(r.scratch),
    ),
    out.calls.map((c) => c.text).join("\n"),
  );
  assert.deepEqual(
    out.calls.filter((c) => c.name !== "systemd-run"),
    [],
    "a command ran outside systemd-run",
  );
});

test("dry-run deploys each of the three configs with --dry-run, never reads the token and makes no network call", () => {
  const r = rig();
  const out = r.sh("dry-run");
  const w = wrapped(out);
  assert.ok(w.length >= 3, "expected one wrangler call per config");
  for (const n of ["executor", "probe", "front"]) {
    assert.ok(
      w.some(
        (c) =>
          SAFETY.test(c.text) &&
          c.text.includes("--dry-run") &&
          c.text.includes("wrangler." + n + ".jsonc"),
      ),
      "no dry-run of " + n,
    );
  }
  assert.ok(
    out.calls.every((c) => c.name === "systemd-run" && !c.tok && !c.gate),
    "a call saw a secret or ran outside systemd-run",
  );
  assert.ok(!out.calls.some((c) => c.name === "curl"));
});

test("secrets-gen writes the secrets file and the run file at 0600, leaves the token file alone, and prints no secret", () => {
  const r = rig({ envFile: true, secretsFile: false, runFile: false });
  const before = readFileSync(r.envPath);
  const out = r.sh("secrets-gen");
  assert.equal(out.code, 0, out.out);
  const kv = (p: string) =>
    Object.fromEntries(
      readFileSync(p, "utf8")
        .split("\n")
        .filter((l) => l.includes("="))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
  for (const p of [r.secretsPath, r.runPath]) assert.equal(statSync(p).mode & 0o777, 0o600, p);
  assert.ok(readFileSync(r.envPath).equals(before), "the token file was written");
  const env = kv(r.secretsPath);
  const run = kv(r.runPath);
  for (const k of ["W8_GATE", "W8_TENANT_ROOT"])
    assert.match(env[k] ?? "", /^[A-Za-z0-9+/=_-]{43,}$/, k);
  assert.notEqual(env.W8_GATE, env.W8_TENANT_ROOT);
  assert.equal(run.W8_GATE, env.W8_GATE);
  assert.ok(
    !("W8_TENANT_ROOT" in run) && !("CLOUDFLARE_API_TOKEN" in run),
    "the run file holds more than the gate",
  );
  assert.ok(
    !out.out.includes(env.W8_GATE as string) && !out.out.includes(env.W8_TENANT_ROOT as string),
    "a secret was printed",
  );
  assert.deepEqual(out.calls, [], "secrets-gen needs no outside command");
});

test("secrets-gen does not need the token file, and never creates it", () => {
  const r = rig({ envFile: false, secretsFile: false, runFile: false });
  assert.equal(r.sh("secrets-gen").code, 0);
  assert.ok(!existsSync(r.envPath), "secrets-gen created the token file");
});

for (const [what, opts] of [
  ["the secrets file", { secretsFile: true, runFile: false }],
  ["the run file", { secretsFile: false, runFile: true }],
] as const) {
  test("secrets-gen refuses when " + what + " exists, and writes nothing", () => {
    const r = rig(opts);
    const snap = [r.envPath, r.secretsPath, r.runPath].map((p) =>
      existsSync(p) ? readFileSync(p, "utf8") : null,
    );
    const out = r.sh("secrets-gen");
    assert.notEqual(out.code, 0, out.out);
    const after = [r.envPath, r.secretsPath, r.runPath].map((p) =>
      existsSync(p) ? readFileSync(p, "utf8") : null,
    );
    assert.deepEqual(after, snap);
  });
}

for (const phase of ["run", "burst"] as const) {
  test(
    phase +
      " runs run.ts under systemd-run, with no API token, no env-file read and no secret in argv",
    () => {
      const r = rig();
      const out = r.sh(phase);
      const w = wrapped(out);
      assert.ok(w.length >= 1, "no systemd-run call: the intercept did not fire");
      const c = w.find((x) => /run\.ts/.test(x.text)) as (typeof w)[number];
      assert.ok(c, "run.ts was not started");
      assert.match(c.text, SAFETY);
      assert.ok(
        c.text.includes("--phase " + phase) &&
          c.text.includes("--env-file") &&
          c.text.includes(r.runPath),
      );
      assert.ok(
        out.calls.every((x) => !x.tok),
        "the API token reached " + phase,
      );
      noSecretIn(out.calls.map((x) => x.text).join("\n"), "argv");
      // An absence check: split() finds the URL anywhere in argv without a substring test on a URL.
      assert.ok(
        out.calls.every((x) => x.text.split(FRONT_URL).length === 1),
        "the front URL is in argv",
      );
      noSecretIn(out.out, "output");
    },
  );
}

// ---- deploy ----

test("deploy refuses when a restact-w8-* script already exists, before any wrangler call", () => {
  const r = rig({
    curlBody: JSON.stringify({
      success: true,
      result: [{ id: "restact-w8-front" }, { id: "other" }],
    }),
  });
  const out = r.sh("deploy");
  assert.notEqual(out.code, 0);
  assert.ok(
    out.calls.some((c) => c.name === "curl"),
    "the preflight list never ran: the intercept did not fire",
  );
  assert.deepEqual(
    out.calls.filter((c) => c.name !== "curl" && !/build\.ts/.test(c.text)),
    [],
    "something ran after the refusal",
  );
  noSecretIn(out.out, "output");
});

test("deploy lists with the token on stdin, then deploys probe, executor, front, and sets the secrets last", () => {
  const r = rig();
  const out = r.sh("deploy");
  assert.equal(out.code, 0, out.out);
  const curls = out.calls.filter((c) => c.name === "curl");
  assert.ok(curls.length >= 1);
  assert.ok(out.stdin.includes(TOKEN), "the auth header did not arrive on stdin");
  noSecretIn(curls.map((c) => c.text).join("\n"), "curl argv");
  const w = wrapped(out);
  for (const c of w) assert.match(c.text, SAFETY);
  const at = (re: RegExp) => w.findIndex((c) => re.test(c.text));
  const probe = at(/wrangler\.probe\.jsonc/);
  const executor = at(/wrangler\.executor\.jsonc/);
  const front = at(/wrangler\.front\.jsonc/);
  const bulk = at(/secret\s+bulk/);
  assert.ok(
    probe >= 0 && executor >= 0 && front >= 0 && bulk >= 0,
    w.map((c) => c.text).join("\n"),
  );
  assert.ok(
    probe < executor && executor < front && front < bulk,
    "deploy order is " + [probe, executor, front, bulk].join(","),
  );
  assert.ok(
    out.calls.indexOf(curls[0] as never) < out.calls.indexOf(w[probe] as never),
    "the preflight list must come first",
  );
  assert.ok(
    w.filter((c) => /wrangler/.test(c.text)).every((c) => c.tok),
    "wrangler did not get the token through the environment",
  );
  noSecretIn(w.map((c) => c.text).join("\n"), "wrangler argv");
  noSecretIn(out.out, "output");
});

// ---- teardown ----

test("teardown deletes front, executor, probe, then lists, and prints only restact-w8-* names", () => {
  const body = JSON.stringify({
    success: true,
    result: [
      { id: "restact-w8-leftover", script: "restact-w8-leftover", name: "restact-w8-ns" },
      { id: "unrelated-worker", script: "unrelated-worker", name: "unrelated-ns" },
    ],
    result_info: { page: 1, total_pages: 1 },
  });
  const r = rig({ curlBody: body });
  const out = r.sh("teardown");
  assert.equal(out.code, 0, out.out);
  const w = wrapped(out);
  for (const c of w) assert.match(c.text, SAFETY);
  const at = (re: RegExp) =>
    out.calls.findIndex((c) => c.name === "systemd-run" && re.test(c.text));
  const [front, executor, probe] = [
    at(/wrangler\.front\.jsonc/),
    at(/wrangler\.executor\.jsonc/),
    at(/wrangler\.probe\.jsonc/),
  ];
  assert.ok(
    front >= 0 && front < executor && executor < probe,
    "delete order is " + [front, executor, probe].join(","),
  );
  assert.ok(w.filter((c) => /wrangler/.test(c.text)).every((c) => /\bdelete\b/.test(c.text)));
  const lists = out.calls.map((c, i) => [c, i] as const).filter(([c]) => c.name === "curl");
  assert.ok(lists.length >= 2, "expected two listings");
  assert.ok(
    lists.every(([, i]) => i > probe),
    "a list ran before the last delete",
  );
  assert.ok(out.stdin.includes(TOKEN) && lists.every(([c]) => !c.text.includes(TOKEN)));
  assert.ok(out.out.includes("restact-w8-leftover"), "a leftover name was not shown");
  for (const s of ["unrelated-worker", "unrelated-ns", ACCOUNT])
    assert.ok(!out.out.includes(s), "printed " + s);
  noSecretIn(out.out, "output");
});

// ---- what the phases that never need a credential must not inherit ----

for (const phase of ["run", "burst"] as const) {
  test(
    phase +
      " drops a token and a tenant root the caller has exported, and never reads restact-w8.env",
    () => {
      const r = rig({
        callerEnv: {
          CLOUDFLARE_API_TOKEN: TOKEN,
          CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
          W8_TENANT_ROOT: ROOTKEY,
        },
      });
      const out = r.sh(phase);
      assert.ok(
        wrapped(out).some((c) => /run\.ts/.test(c.text)),
        "run.ts was not started",
      );
      for (const c of out.calls)
        assert.ok(
          !c.tok && !c.gate,
          c.name + " saw a credential: tok " + c.tok + " gate " + c.gate,
        );
    },
  );
}

test("the run phases wait out the plan's worst case: every request at its limit and every retry", async () => {
  const run = await import("./hosted/run.ts");
  // Each first attempt can be followed by one retry, so at most half the requests wait the retry pause.
  const worst =
    (run.MAX_REQUESTS * run.REQUEST_MS + Math.floor(run.MAX_REQUESTS / 2) * run.RETRY_WAIT_MS) /
    1000;
  for (const phase of ["run", "burst"]) {
    const out = rig().sh(phase);
    const c = wrapped(out).find((x) => /run\.ts/.test(x.text)) as { text: string };
    const secs = Number(/timeout (\d+) /.exec(c.text)?.[1]);
    assert.ok(secs >= worst, phase + " is cut off at " + secs + " s, the plan can take " + worst);
  }
});

// ---- the env file is checked before it is sourced ----

for (const [what, line] of [
  ["an unbalanced parenthesis", "CLOUDFLARE_API_TOKEN=" + TOKEN + "("],
  ["a command substitution", "CLOUDFLARE_API_TOKEN=$(echo " + TOKEN + ")"],
  ["a quote that never closes", "CLOUDFLARE_API_TOKEN='" + TOKEN],
  ["a stray space, which bash reads as a command", "CLOUDFLARE_API_TOKEN=x " + TOKEN],
] as const) {
  for (const phase of ["deploy", "teardown"]) {
    test(phase + " refuses an env file with " + what + " and prints none of its values", () => {
      const r = rig({
        envText: ["CLOUDFLARE_ACCOUNT_ID=" + ACCOUNT, "W8_GATE=" + GATE, line, ""].join("\n"),
      });
      const out = r.sh(phase);
      assert.notEqual(out.code, 0);
      assert.deepEqual(out.calls, [], "a command ran after the refusal");
      noSecretIn(out.out, "output");
      assert.ok(!out.out.includes(ACCOUNT), "the output carries the account id");
      assert.match(out.out, /restact-w8\.env/);
    });
  }
}

test("an env file of plain KEY=VALUE lines, comments and blanks is accepted", () => {
  const r = rig({
    envText: [
      "# the run's credentials",
      "",
      "CLOUDFLARE_API_TOKEN=" + TOKEN,
      "CLOUDFLARE_ACCOUNT_ID=" + ACCOUNT,
      "W8_GATE=" + GATE,
      "W8_TENANT_ROOT=" + ROOTKEY,
      "",
    ].join("\n"),
  });
  assert.equal(r.sh("teardown").code, 0);
});

test("an env file of export lines, as the operator made it, is accepted", () => {
  const r = rig({
    envText: [
      "export CLOUDFLARE_API_TOKEN=" + TOKEN,
      "export CLOUDFLARE_ACCOUNT_ID=" + ACCOUNT,
      "",
    ].join("\n"),
  });
  const out = r.sh("teardown");
  assert.equal(out.code, 0, out.out);
  assert.ok(
    wrapped(out).some((c) => c.tok),
    "the token did not reach wrangler",
  );
});

for (const [what, line] of [
  ["export with no assignment", "export CLOUDFLARE_API_TOKEN"],
  ["export of a quoted value", 'export CLOUDFLARE_API_TOKEN="' + TOKEN + '"'],
  ["export with a semicolon", "export CLOUDFLARE_API_TOKEN=" + TOKEN + ";id"],
  ["export with a backtick", "export CLOUDFLARE_API_TOKEN=`id`"],
  ["export with a dollar sign", "export CLOUDFLARE_API_TOKEN=$HOME"],
  ["export with a backslash", "export CLOUDFLARE_API_TOKEN=a\\b"],
  ["export with a space in the value", "export CLOUDFLARE_API_TOKEN=x y"],
  ["a second command after export", "export CLOUDFLARE_API_TOKEN=x export A=b"],
  ["a lower-case name", "cloudflare_api_token=" + TOKEN],
  ["a declare line", "declare -x CLOUDFLARE_API_TOKEN=" + TOKEN],
] as const) {
  for (const phase of ["deploy", "teardown"]) {
    test(phase + " refuses " + what, () => {
      const r = rig({ envText: ["export CLOUDFLARE_ACCOUNT_ID=" + ACCOUNT, line, ""].join("\n") });
      const out = r.sh(phase);
      assert.notEqual(out.code, 0, out.out);
      assert.deepEqual(out.calls, [], "a command ran after the refusal");
      assert.match(out.out, /\b2\b/, "the line number was not named");
      noSecretIn(out.out, "output");
    });
  }
}

for (const phase of ["deploy", "teardown"]) {
  test(
    phase + " refuses a token file with special bits even when its low permissions are 0600",
    () => {
      const r = rig();
      chmodSync(r.envPath, 0o4600);
      assert.equal(statSync(r.envPath).mode & 0o7777, 0o4600);
      const out = r.sh(phase);
      assert.notEqual(out.code, 0, out.out);
      assert.deepEqual(out.calls, [], "a command ran after the refusal");
    },
  );

  test(phase + " refuses a token file that others can read", () => {
    const r = rig();
    chmodSync(r.envPath, 0o644);
    const out = r.sh(phase);
    assert.notEqual(out.code, 0, out.out);
    assert.deepEqual(out.calls, [], "a command ran after the refusal");
  });
}

test("deploy refuses a secrets file with a bad line, or at a loose mode, before any command", () => {
  const bad = rig({ secretsText: "W8_GATE=" + GATE + "\nW8_TENANT_ROOT=$(id)\n" });
  const o1 = bad.sh("deploy");
  assert.notEqual(o1.code, 0, o1.out);
  assert.deepEqual(o1.calls, []);
  const loose = rig();
  chmodSync(loose.secretsPath, 0o640);
  const o2 = loose.sh("deploy");
  assert.notEqual(o2.code, 0, o2.out);
  assert.deepEqual(o2.calls, []);
});

test("deploy refuses when the secrets file is missing, before any command", () => {
  const r = rig({ secretsFile: false });
  const out = r.sh("deploy");
  assert.notEqual(out.code, 0, out.out);
  assert.deepEqual(out.calls, []);
});

test("deploy sets the gate and the tenant root from the secrets file, not from the token file", () => {
  const r = rig();
  const out = r.sh("deploy");
  assert.equal(out.code, 0, out.out);
  assert.ok(
    wrapped(out).some((c) => /secret\s+bulk/.test(c.text) && c.gate),
    "secret bulk did not see the gate",
  );
});

test("teardown reads the token file only: the secrets file may be gone or bad", () => {
  const gone = rig({ secretsFile: false });
  assert.equal(gone.sh("teardown").code, 0);
  const bad = rig({ secretsText: "W8_GATE=$(id)\n" });
  const out = bad.sh("teardown");
  assert.equal(out.code, 0, out.out);
  assert.ok(
    out.calls.every((c) => !c.gate),
    "teardown exported the gate",
  );
});

test("teardown reminds the operator to remove the secrets file and the run file, never the token file", () => {
  const out = rig().sh("teardown");
  assert.equal(out.code, 0, out.out);
  assert.ok(out.out.includes("restact-w8-secrets.env"), out.out);
  assert.ok(out.out.includes("restact-w8-run.env"), out.out);
  assert.ok(!/restact-w8\.env/.test(out.out), "the reminder names the token file");
});

// ---- deploy: the run date, the preflight and the run file ----

test("deploy stamps the run date before the preflight: W8_RUN_DATE when set, else today (UTC)", () => {
  for (const [env, want] of [
    [{ W8_RUN_DATE: "2026-12-20" }, "2026-12-20"],
    [{}, new Date().toISOString().slice(0, 10)],
  ] as const) {
    const r = rig({ callerEnv: env });
    const out = r.sh("deploy");
    assert.equal(out.code, 0, out.out);
    const at = out.calls.findIndex(
      (c) => c.name === "systemd-run" && /build\.ts/.test(c.text) && c.text.includes("--stamp"),
    );
    assert.ok(at >= 0, "no stamp call: " + out.calls.map((c) => c.text).join("\n"));
    const call = out.calls[at] as { text: string };
    assert.match(call.text, SAFETY);
    assert.ok(call.text.includes("--run-date " + want), call.text);
    assert.ok(call.text.includes(r.scratch));
    assert.ok(
      out.calls.slice(0, at).every((c) => c.name !== "curl"),
      "the stamp must come before the preflight",
    );
    assert.ok(!out.calls[at]?.tok, "the stamp saw the API token");
  }
});

for (const name of ["front", "executor", "probe"]) {
  test(
    "deploy refuses when restact-w8-" + name + " is the leftover, before any wrangler call",
    () => {
      const r = rig({
        curlBody: JSON.stringify({ success: true, result: [{ id: "restact-w8-" + name }] }),
      });
      const out = r.sh("deploy");
      assert.notEqual(out.code, 0);
      assert.ok(
        !wrapped(out).some((c) => /wrangler/.test(c.text) && /deploy --config/.test(c.text)),
        "a wrangler deploy ran",
      );
    },
  );
}

test("deploy leaves the run file at mode 0600 with the front URL added and the gate kept", () => {
  const r = rig();
  const out = r.sh("deploy");
  assert.equal(out.code, 0, out.out);
  assert.equal(statSync(r.runPath).mode & 0o777, 0o600);
  const text = readFileSync(r.runPath, "utf8");
  assert.ok(text.includes("W8_FRONT_URL=" + FRONT_URL + "\n"), "the front URL is missing");
  assert.ok(text.includes("W8_GATE=" + GATE), "the gate was lost");
  assert.ok(!text.includes(TOKEN) && !text.includes(ROOTKEY));
});

// ---- teardown keeps going and shows everything ----

test("teardown tries every delete even when the first fails, lists anyway and exits non-zero", () => {
  const r = rig({ fail: "wrangler.front.jsonc" });
  const out = r.sh("teardown");
  assert.notEqual(out.code, 0);
  const text = wrapped(out).map((c) => c.text);
  for (const n of ["front", "executor", "probe"])
    assert.ok(
      text.some((t) => t.includes("wrangler." + n + ".jsonc")),
      "no delete of " + n,
    );
  assert.ok(out.calls.filter((c) => c.name === "curl").length >= 2, "the listings did not run");
});

test("teardown still lists the namespaces when the scripts listing fails, and exits non-zero", () => {
  const r = rig({ fail: "workers/scripts" });
  const out = r.sh("teardown");
  assert.notEqual(out.code, 0);
  assert.ok(
    out.calls.some((c) => c.name === "curl" && c.text.includes("durable_objects/namespaces")),
    "the namespace listing never ran",
  );
});

const nsPage = (n: number, resultInfo?: string) =>
  '{"success":true,"result":[{"name":"restact-w8-ns' +
  n +
  '"},{"name":"other' +
  n +
  '"}]' +
  (resultInfo === undefined ? "" : ',"result_info":' + resultInfo) +
  "}";

test("teardown reads every page of the namespace listing and prints each leftover once", () => {
  const page = (n: number) =>
    nsPage(n, '{"page":' + n + ',"per_page":2,"total_pages":3,"count":2,"total_count":6}');
  const r = rig({ curlBody: page(1) });
  const out = r.sh("teardown");
  assert.equal(out.code, 0, out.out);
  const lists = out.calls.filter(
    (c) => c.name === "curl" && c.text.includes("durable_objects/namespaces"),
  );
  assert.deepEqual(
    lists.map((c) => /page=(\d+)/.exec(c.text)?.[1]),
    ["1", "2", "3"],
  );
  for (const c of lists) assert.match(c.text, /per_page=\d+/);
  const namespaces = out.out.split("Durable Object namespaces left:")[1] ?? "";
  assert.equal(
    namespaces.split("restact-w8-ns1").length - 1,
    1,
    "a name was printed more than once",
  );
});

// The page count is read with a JSON parser: spacing, key order and nesting in the answer do not matter.
test("teardown reads total_pages from the parsed answer, whatever its spacing", () => {
  const r = rig({ curlBody: nsPage(1, '{ "total_count" : 6, "total_pages" : 2 , "page":1}') });
  const out = r.sh("teardown");
  assert.equal(out.code, 0, out.out);
  const pages = out.calls
    .filter((c) => c.name === "curl" && c.text.includes("durable_objects/namespaces"))
    .map((c) => /page=(\d+)/.exec(c.text)?.[1]);
  assert.deepEqual(pages, ["1", "2"]);
});

for (const [what, body] of [
  ["no result_info", nsPage(1)],
  ["no total_pages", nsPage(1, '{"page":1,"per_page":2}')],
  ["a total_pages that is not a number", nsPage(1, '{"total_pages":"3"}')],
  ["a body that is not JSON", "<html>bad gateway</html>"],
] as const) {
  test(
    "teardown fails when the namespace listing has " + what + ", and never reads one page as all",
    () => {
      const r = rig({ curlBody: body });
      const out = r.sh("teardown");
      assert.notEqual(out.code, 0, out.out);
      const lists = out.calls.filter(
        (c) => c.name === "curl" && c.text.includes("durable_objects/namespaces"),
      );
      assert.equal(lists.length, 1, "a page count that was never read must not lead to a guess");
    },
  );
}

test("teardown fails when a page call fails after it answered with a good body", () => {
  const r = rig({
    curlBody: nsPage(1, '{"page":1,"total_pages":2}'),
    callerEnv: { W8_STUB_LATE: "durable_objects/namespaces?page=2" },
  });
  const out = r.sh("teardown");
  assert.notEqual(out.code, 0, out.out);
});

test("teardown fails when a later page of the namespace listing fails", () => {
  const r = rig({
    curlBody: nsPage(1, '{"page":1,"total_pages":3}'),
    fail: "durable_objects/namespaces?page=2",
  });
  const out = r.sh("teardown");
  assert.notEqual(out.code, 0, out.out);
});

// ---- the checks fail closed ----

for (const phase of ["deploy", "teardown"]) {
  test(phase + " refuses a failed stat even if it prints 600", () => {
    const r = rig();
    const stat = join(r.bin, "stat");
    rmSync(stat);
    writeFileSync(stat, "#!/bin/sh\necho 600\nexit 1\n", { mode: 0o755 });
    const out = r.sh(phase);
    assert.notEqual(out.code, 0, out.out);
    assert.deepEqual(out.calls, []);
    noSecretIn(out.out, "output");
  });

  test(phase + " refuses to go on when the env file check itself cannot run", () => {
    const r = rig();
    // A broken awk prints nothing and exits non-zero: an empty list of bad lines must not read as a clean file.
    rmSync(join(r.bin, "awk"));
    writeFileSync(join(r.bin, "awk"), "#!/bin/sh\nexit 2\n");
    chmodSync(join(r.bin, "awk"), 0o755);
    const out = r.sh(phase);
    assert.notEqual(out.code, 0, out.out);
    assert.deepEqual(out.calls, [], "a command ran although the env file was never checked");
    noSecretIn(out.out, "output");
  });
}

// ---- the build steps never see the account credential ----

test("deploy's stamp and migration steps run without the token, even when the caller has exported it", () => {
  const r = rig({
    callerEnv: {
      CLOUDFLARE_API_TOKEN: TOKEN,
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      W8_TENANT_ROOT: ROOTKEY,
      W8_MIGRATIONS: "1",
    },
  });
  const out = r.sh("deploy");
  assert.equal(out.code, 0, out.out);
  const builds = out.calls.filter((c) => c.name === "systemd-run" && /build\.ts/.test(c.text));
  assert.ok(
    builds.some((c) => c.text.includes("--stamp")) &&
      builds.some((c) => c.text.includes("--migrations")),
    "the stamp and the migration step did not both run",
  );
  for (const c of builds) assert.ok(!c.tok, "build.ts saw the token: " + c.text);
});
