// The scripts hosted-only CI steps go through (ADR 0024 slice 8, task 0b): the guard G, the limits check L and the
// wrapper B; and the workflow that calls them (task 4). This file starts /bin/sh on G, L and B and on scratch copies of
// them, and nothing else. It changes nothing outside its own temp directories.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  addedLauncher,
  type Launch,
  podmanLauncher,
  scopeLauncher,
  serviceLauncher,
} from "./process-operator-launchers.ts";

const script = (name: string): string =>
  fileURLToPath(new URL(`../../../scripts/${name}`, import.meta.url));
const source = (name: string): string => readFileSync(script(name), "utf8");

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "restact-ci-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The environment is given whole, so nothing the test run inherited can decide a case.
function sh(file: string, args: string[], env: Record<string, string>) {
  const r = spawnSync("/bin/sh", [file, ...args], { env, encoding: "utf8", timeout: 10_000 });
  assert.equal(r.error, undefined);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

// A renamed path in the script must fail here, not leave the copy reading the real machine.
function replace(text: string, from: string, to: string): string {
  assert.ok(text.includes(from), `the script no longer names ${from}`);
  return text.replaceAll(from, to);
}

function program(file: string, body: string): void {
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

const lines = (file: string): string[] =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];

const VIRT = "/usr/bin/systemd-detect-virt";
const IMAGE_FILE = "/imagegeneration/imagedata.json";
const IMAGE = "ubuntu-26.04";
// The file is JSON, so the line breaks inside "detail" are the two characters backslash and n.
const imageData = (image: string): string =>
  JSON.stringify([
    { group: "VM Image", detail: `OS: Linux (x64)\nImage: ${image}\nVersion: 20261201.1\n` },
  ]);

interface Facts {
  variable?: string | undefined;
  args: string[];
  container: boolean;
  vm: boolean;
  virtMissing: boolean;
  image: string | undefined;
}
const right: Facts = {
  variable: "github-hosted",
  args: [IMAGE],
  container: false,
  vm: true,
  virtMissing: false,
  image: IMAGE,
};

const POSIX = process.platform === "win32" && "requires POSIX shell utilities or file modes";

test("8.C03 the guard passes only on a GitHub-hosted runner of the image named", {
  skip: POSIX,
}, (t) => {
  const text = source("ci-hosted-only.sh");

  const run = (over: Partial<Facts>) => {
    const facts = { ...right, ...over };
    const dir = scratch(t);
    const virt = join(dir, "detect-virt");
    const log = join(dir, "virt.log");
    const data = join(dir, "imagedata.json");
    program(
      virt,
      [
        `printf '%s %s\\n' "$*" "\${RESTACT_CI_MARK:-unset}" >> ${log}`,
        'case "$2" in',
        `  --container) exit ${facts.container ? 0 : 1} ;;`,
        `  --vm) exit ${facts.vm ? 0 : 1} ;;`,
        "esac",
        "exit 2",
      ].join("\n"),
    );
    if (facts.image !== undefined) writeFileSync(data, imageData(facts.image));
    const copy = join(dir, "guard.sh");
    writeFileSync(
      copy,
      replace(
        replace(text, VIRT, facts.virtMissing ? join(dir, "absent") : virt),
        IMAGE_FILE,
        data,
      ),
    );
    const env: Record<string, string> = { RESTACT_CI_MARK: "leaked" };
    if (facts.variable !== undefined) env.RUNNER_ENVIRONMENT = facts.variable;
    return { ...sh(copy, facts.args, env), asked: lines(log) };
  };

  const ok = run({});
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /passed for ubuntu-26\.04/);
  // Both questions reached the scratch program, and the caller's variables did not.
  assert.deepEqual(ok.asked, ["--quiet --container unset", "--quiet --vm unset"]);

  const wrong: [string, Partial<Facts>, RegExp][] = [
    ["no variable", { variable: undefined }, /RUNNER_ENVIRONMENT is not github-hosted/],
    [
      "a self-hosted runner",
      { variable: "self-hosted" },
      /RUNNER_ENVIRONMENT is not github-hosted/,
    ],
    ["a container", { container: true }, /this is a container/],
    ["no virtual machine", { vm: false }, /not a virtual machine/],
    ["no such program", { virtMissing: true }, /not a virtual machine/],
    ["no image file", { image: undefined }, /image's own file does not name/],
    ["the other image", { image: "ubuntu-24.04" }, /image's own file does not name/],
    ["the -arm image", { image: `${IMAGE}-arm` }, /image's own file does not name/],
    ["no argument", { args: [] }, /takes one argument/],
    ["two arguments", { args: [IMAGE, IMAGE] }, /takes one argument/],
    ["an image the slice does not use", { args: ["ubuntu-22.04"] }, /not an image this slice uses/],
  ];
  for (const [name, facts, why] of wrong) {
    const r = run(facts);
    assert.equal(r.status, 1, `${name}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, why, name);
    assert.match(r.stderr, /nothing was run/, name);
    assert.doesNotMatch(r.stdout, /passed/, name);
  }

  // Each image has its own pass, so a guard that knows or reads only one of them is caught.
  const older = run({ args: ["ubuntu-24.04"], image: "ubuntu-24.04" });
  assert.equal(older.status, 0, older.stderr);
  assert.match(older.stdout, /passed for ubuntu-24\.04/);

  // The unchanged script, with everything a shell can export. Whether this machine is a hosted runner is read from
  // two facts that must agree: the image build's own file, and what the runner told this test process. If they do
  // not (a runner that lost the file, or lost the variables), the test fails instead of expecting a refusal.
  const hosted = existsSync(IMAGE_FILE);
  assert.equal(
    process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted",
    hosted,
    `${IMAGE_FILE} and the runner's variables disagree about whether this is a hosted runner`,
  );
  const exported = { RUNNER_ENVIRONMENT: "github-hosted", GITHUB_ACTIONS: "true" };
  const real = (image: string) => sh(script("ci-hosted-only.sh"), [image], exported);
  // ci and test-node24, the jobs that run this file on a hosted runner, are both ubuntu-26.04.
  const here = real(IMAGE);
  assert.equal(here.status, hosted ? 0 : 1, here.stdout + here.stderr);
  assert.match(hosted ? here.stdout : here.stderr, hosted ? /passed for/ : /nothing was run/);
  const other = real("ubuntu-24.04");
  assert.equal(other.status, 1, other.stdout + other.stderr);
  assert.match(other.stderr, /nothing was run/);
});

const TASKS = "512";
const BYTES = "8589934592";
const FIGURES = { "pids.max": TASKS, "memory.max": BYTES, "memory.swap.max": "0" } as const;
type Figure = keyof typeof FIGURES;

interface Group {
  // What /proc/self/cgroup says; undefined is no such file.
  self?: string | undefined;
  // A string is the file's content, null a file that cannot be read (a directory, so root cannot read it either).
  figures: Partial<Record<Figure, string | null>>;
  args?: string[];
}

// The check calls /usr/bin/sed and /usr/bin/cat, where Linux has them.
const LINUX = process.platform === "linux" ? false : "the limits check runs on Linux only";

test("8.C04 the limits check runs the command only under exactly the limits given", {
  skip: LINUX,
}, (t) => {
  const text = source("ci-own-limits.sh");

  const run = (group: Group) => {
    const dir = scratch(t);
    const self = join(dir, "self");
    const root = join(dir, "cgroup");
    const own = join(root, "restact.slice", "t.scope");
    mkdirSync(own, { recursive: true });
    if (group.self !== undefined) writeFileSync(self, group.self);
    for (const [name, value] of Object.entries(group.figures)) {
      if (value === null) mkdirSync(join(own, name));
      else writeFileSync(join(own, name), `${value}\n`);
    }
    const copy = join(dir, "limits.sh");
    writeFileSync(copy, replace(replace(text, "/proc/self/cgroup", self), "/sys/fs/cgroup", root));
    return sh(copy, group.args ?? [TASKS, BYTES, "echo", "ran"], { PATH: "/usr/bin:/bin" });
  };

  const unified = "0::/restact.slice/t.scope\n";
  const good: Group = { self: unified, figures: { ...FIGURES } };
  const ok = run(good);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^ran$/m);

  const refused = (name: string, group: Group, why: RegExp) => {
    const r = run(group);
    assert.equal(r.status, 1, `${name}: ${r.stdout}${r.stderr}`);
    assert.doesNotMatch(r.stdout, /ran$/m, `${name}: the command ran`);
    assert.match(r.stderr, why, name);
    assert.match(r.stderr, /nothing was run/, name);
  };

  // Swap's figure is 0, so it has no lower value to try.
  const wrong: Record<Figure, string[]> = {
    "pids.max": ["max", "513", "511", ""],
    "memory.max": ["max", "8589934593", "8589934591", ""],
    "memory.swap.max": ["max", "1", ""],
  };
  for (const figure of Object.keys(FIGURES) as Figure[]) {
    const where = new RegExp(`/${figure.replaceAll(".", "\\.")} `);
    for (const value of wrong[figure])
      refused(
        `${figure} is "${value}"`,
        { ...good, figures: { ...FIGURES, [figure]: value } },
        where,
      );
    const without: Group["figures"] = { ...FIGURES };
    delete without[figure];
    refused(`${figure} is missing`, { ...good, figures: without }, where);
    refused(`${figure} is unreadable`, { ...good, figures: { ...FIGURES, [figure]: null } }, where);
  }
  refused(
    "a cgroup v1 file, with no 0:: line",
    { ...good, self: "1:name=systemd:/restact.slice/t.scope\n" },
    /no cgroup v2 path/,
  );
  refused("no cgroup file", { ...good, self: undefined }, /cannot be read/);
  refused("no command", { ...good, args: [TASKS, BYTES] }, /takes the tasks/);
});

test("8.C05 the wrapper starts nothing past a guard that refuses, and sets every limit", {
  skip: POSIX,
}, (t) => {
  const text = source("ci-bounded.sh");
  const dir = scratch(t);
  const log = join(dir, "calls");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // PATH holds these and dirname alone, so a sudo or id that the copy calls by name is the recording one. A call by
  // full path, or through a PATH the copy sets itself, would reach this machine's.
  for (const name of ["sudo", "id"]) program(join(bin, name), `echo "${name} $*" >> ${log}`);
  symlinkSync("/usr/bin/dirname", join(bin, "dirname"));
  const copy = join(dir, "ci-bounded.sh");
  writeFileSync(copy, text);
  // The guard refuses, after one call of its own that shows the recording sudo is the one PATH finds.
  const guardLog = join(dir, "guard");
  writeFileSync(
    join(dirname(copy), "ci-hosted-only.sh"),
    `echo "$*" >> ${guardLog}\nsudo from-the-guard\nexit 1\n`,
  );

  // Both images, so the guard is asked about the one named and not about one the wrapper holds.
  const images = [IMAGE, "ubuntu-24.04"];
  for (const image of images)
    for (const who of ["user", "root"]) {
      const r = sh(copy, [image, who, TASKS, "8192", "60", "echo", "ran"], {
        PATH: bin,
        HOME: dir,
      });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.equal(r.stdout, "");
    }
  const asked = images.flatMap((image) => [image, image]);
  assert.deepEqual(lines(guardLog), asked);
  assert.deepEqual(
    lines(log),
    asked.map(() => "sudo from-the-guard"),
  );

  // What the guard keeps from running here is read from the text, comments left out.
  const code = text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n")
    .replaceAll("\\\n", " ")
    .replace(/ +/g, " ");
  for (const part of [
    "bytes=$((mib * 1048576))",
    'ci-own-limits.sh" "$tasks" "$bytes" /usr/bin/timeout -k 10 "$seconds" "$@"',
    'sudo systemd-run --scope -q --unit="$unit"',
    '-p TasksMax="$tasks"',
    '-p MemoryMax="$bytes"',
    "-p MemorySwapMax=0",
    '-p RuntimeMaxSec="$((seconds + 30))"',
    "-p TimeoutStopSec=5",
    '/usr/bin/prlimit --fsize=67108864:67108864 "$@"',
  ])
    assert.ok(code.includes(part), `the wrapper does not hold: ${part}`);
  // A call that is not root's drops to the runner user, with that user's groups, before anything of the command runs.
  assert.match(
    code,
    /^ *user\)\n(?:(?! *;;).*\n)* *set -- \/usr\/bin\/setpriv --reuid="\$uid" --regid="\$gid" --init-groups /m,
  );
  // The run is the last command and not an exec, so the shell is still there to clean up. A signal ends the shell
  // through exit, so the one cleanup on EXIT runs for all three, and each trap is set before the run starts.
  const commands = code.split("\n").filter((line) => line.trim() !== "");
  const last = commands.at(-1) ?? "";
  assert.ok(last.startsWith("sudo systemd-run "), `the last command is: ${last}`);
  for (const trap of [
    /^trap 'sudo systemctl stop "\$unit" [^']*' EXIT$/,
    /^trap 'exit 130' INT$/,
    /^trap 'exit 143' TERM$/,
  ]) {
    const at = commands.findIndex((line) => trap.test(line));
    assert.ok(at >= 0 && at < commands.length - 1, `not set before the run: ${trap.source}`);
  }
});

// ---- the workflow (task 4) ------------------------------------------------------------------------------------------
// The YAML is read as text, as 6b.C10 reads it. No script named in it is run here.

const workflow = (): string =>
  readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");

function jobOf(yml: string, name: string): string {
  const found = new RegExp(`^  ${name}:\n(?:(?: {4}.*)?\n)+`, "m").exec(yml);
  assert.ok(found, `ci.yml has no job ${name}`);
  return found[0];
}

interface Step {
  text: string;
  run: string;
}

function stepsOf(job: string): Step[] {
  const at = job.indexOf("\n    steps:\n");
  assert.ok(at >= 0, "the job has steps");
  return job
    .slice(at)
    .split(/\n {6}- /)
    .slice(1)
    .map((text) => {
      // A comment above the next step is not this step's.
      const own = text.replace(/(\n {6}#.*|\n)+$/, "");
      const body = /(?:^|\n {8})run: \|\n((?:(?: {10}.*)?(?:\n|$))+)/.exec(own)?.[1];
      const line = /(?:^|\n {8})run: (?!\|)(.*)/.exec(own)?.[1];
      return { text: own, run: body?.replace(/^ {10}/gm, "").trimEnd() ?? line ?? "" };
    });
}

// The test files whose tests are gated on the variable: those that read it, and those that import a name from a helper
// whose declaration reads it or uses another such name. Comments are left out, so a mention is not a gate.
function gatedOn(variable: string): string[] {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const code = (name: string): string =>
    readFileSync(join(dir, name), "utf8").replace(/^\s*\/\/.*$/gm, "");
  const reads = new RegExp(`env(\\.${variable}\\b|\\[["']${variable}["']\\])`);
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
  // A name is a gate only in its own file and in the files that import it from there: short names repeat.
  const gates = new Map<string, Set<string>>(files.map((f) => [f, new Set<string>()]));
  const visible = (f: string, text: string): string[] => [
    ...(gates.get(f) ?? []),
    ...[...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']\.\/([^"']+)["']/g)].flatMap((m) =>
      (m[1] ?? "")
        .split(",")
        .map((n) =>
          n
            .trim()
            .replace(/^type\s+/, "")
            .split(/\s+as\s+/),
        )
        .filter(([from]) => gates.get(m[2] ?? "")?.has(from ?? ""))
        .map(([from, as]) => as ?? from ?? ""),
    ),
  ];
  const helpers = files.filter((f) => !f.endsWith(".test.ts"));
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of helpers) {
      const text = code(f);
      for (const part of text.split(/^(?=(?:export )?(?:async )?(?:const|let|function)\b)/m)) {
        const name = /^(?:export )?(?:async )?(?:const|let|function)\s+(\w+)/.exec(part)?.[1];
        if (name === undefined || gates.get(f)?.has(name)) continue;
        const uses = visible(f, text).some((g) => new RegExp(`\\b${g}\\b`).test(part));
        if (!reads.test(part) && !uses) continue;
        gates.get(f)?.add(name);
        grew = true;
      }
    }
  }
  // process-destructive.test.ts is left out: it runs only in slow.yml's job destructive, which 8.C06 covers.
  const elsewhere = ["process-ci.test.ts", "process-destructive.test.ts"];
  return files
    .filter((f) => f.endsWith(".test.ts") && !elsewhere.includes(f))
    .filter((f) => reads.test(code(f)) || visible(f, code(f)).length > 0)
    .sort();
}

test("8.C01 each preset's gated test files are named by the jobs that set its gate", () => {
  const bwrap = gatedOn("RESTACT_BWRAP");
  const uid = gatedOn("RESTACT_UID");
  // The discovery itself: files that gate through a helper, and one that only mentions the variable.
  assert.ok(bwrap.includes("process-bwrap-end.test.ts"), bwrap.join(" "));
  for (const f of ["process-uid-run.test.ts", "process-host-refusal.test.ts"])
    assert.ok(uid.includes(f), `${f} not found in ${uid.join(" ")}`);
  assert.ok(!uid.includes("process-uid-host.test.ts"), "a comment is not a gate");

  const yml = workflow();
  const job = jobOf(yml, "presets-2404");
  const uidJob = jobOf(yml, "uid");
  const named = (j: string): string =>
    stepsOf(j)
      .map((s) => s.run)
      .join("\n");
  const missing = (j: string, files: string[]) =>
    files.filter((f) => !new RegExp(`test/${f.replaceAll(".", "\\.")}(?![\\w.-])`).test(named(j)));
  assert.deepEqual(missing(job, bwrap), [], "bubblewrap files presets-2404 does not name");
  assert.deepEqual(missing(job, uid), [], "uid files presets-2404 does not name");
  assert.deepEqual(missing(uidJob, uid), [], "uid files the uid job does not name");

  const condition = /^ {4}if: .*$/m.exec(uidJob)?.[0];
  assert.ok(condition);
  assert.ok(job.includes(condition), "presets-2404 skips as the uid job does");
  assert.match(job, /^ {4}runs-on: ubuntu-24\.04$/m);
  assert.match(job, /^ {4}needs: classify$/m);
  assert.match(job, /^ {4}timeout-minutes: 90$/m);
  assert.match(uidJob, /^ {4}timeout-minutes: 140$/m);
  assert.match(job, /node-version-file: mise\.toml/);
  assert.match(job, /persist-credentials: false/);
  assert.doesNotMatch(job, /secrets\.|permissions:|continue-on-error/);
  const uses = (text: string) => [...text.matchAll(/uses: (\S+)/g)].map((m) => m[1] ?? "");
  const elsewhere = new Set(uses(yml.replace(job, "")));
  assert.ok(uses(job).length > 0);
  for (const action of uses(job))
    assert.ok(elsewhere.has(action), `${action} is not a pin ci.yml already uses`);
});

// The approved lines of docs/superpowers/plans/2026-12-22-247-slice-8-checks-and-guide.md, "Commands for Nathan's
// approval". User, tasks, memory, seconds, image and flags are all in the text. A difference needs a new approval.
const A1 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-24.04 || exit 1
set -eu
sudo apt-get update
sudo apt-get install -y --no-install-recommends busybox bubblewrap apparmor-profiles
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-24.04 user 512 4096 60 \
  env $W RESTACT_EXPECT_REFUSAL=bwrap-apparmor \
  "$N" $T --test-name-pattern='^8\.H01 ' test/process-host-refusal.test.ts
)`;
const A2 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-24.04 || exit 1
set -eu
P=/etc/apparmor.d/bwrap-userns-restrict
trap 'sudo apparmor_parser -R "$P" || true; sudo rm -f "$P"' EXIT
sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict "$P"
sudo apparmor_parser -r "$P"
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-24.04 user 512 4096 1200 \
  env $W \
  "$N" $T --test-name-pattern='^(#608|6a\.W|6a\.L28|6b\.|7d\.L|7f\.L|7h\.L|7j\.L|8\.[WL]|X4b6\.L)' \
  test/process-bwrap-start.test.ts test/process-bwrap-end.test.ts test/process-bwrap-run.test.ts \
  test/process-reach-bwrap.test.ts test/process-reach-oracle.test.ts test/process-proof-live.test.ts \
  test/process-limit-shell.test.ts test/process-limit-overflowuid.test.ts test/process-bubblewrap-host.test.ts \
  test/process-child-job.test.ts test/process-pool.test.ts test/process-contract.test.ts test/process-preset-view.test.ts \
  test/server-pool.test.ts
)`;
const A3 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-24.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-24.04 root 512 4096 900 \
  env $K "$N" $T test/process-uid-helper.test.ts test/process-uid-start.test.ts \
  test/process-uid-end.test.ts test/process-reach-uid.test.ts test/process-uid-proof.test.ts
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-24.04 root 512 4096 360 \
  env $K RESTACT_PROOF_LIVE=1 "$N" $T --test-name-pattern='^6c\.R1[5-7] ' test/process-uid-proof.test.ts
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-24.04 root 512 4096 900 \
  env $K RESTACT_PROOF_LIVE=1 "$N" $T test/process-contract-uid.test.ts
)`;
const A4_2404 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-24.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-24.04 root 512 4096 360 \
  env $K RESTACT_PROOF_LIVE=1 "$N" $T --test-name-pattern='^(7g\.K|7h\.K|8\.K)' \
  test/process-uid-run.test.ts test/process-pool.test.ts test/process-preset-view.test.ts test/process-host-refusal.test.ts
)`;
const A4_2604 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 root 512 4096 360 \
  env $K $W "$N" $T --test-name-pattern='^(7g\.K|7h\.K|8\.K|8\.H02)' \
  test/process-uid-run.test.ts test/process-pool.test.ts test/process-preset-view.test.ts test/process-host-refusal.test.ts
)`;
const A5 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
sudo chmod -R a+rX /restact-ci
install -d -m 0700 "$RUNNER_TEMP/xdg"
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 512 4096 360 \
  env USER="$(id -un)" XDG_RUNTIME_DIR="$RUNNER_TEMP/xdg" \
  podman --cgroup-manager=cgroupfs run --rm --name restact-8 --init --cgroups=disabled --network=none --read-only \
  --cap-drop=all --cap-add=SETUID,SETGID,KILL,SETPCAP --tmpfs /run/restact-tmp:rw,mode=0700,size=16m \
  -v /restact-ci/node:/opt/node:ro -v /restact-ci/work:/work:ro -w /work/packages/runner \
  -e RESTACT_UID=1 -e RESTACT_UID_BASE=2000 -e RESTACT_PROOF_LIVE=1 -e TMPDIR=/run/restact-tmp --timeout=330 \
  "$IMG" /bin/sh /work/scripts/ci-own-limits.sh 512 4294967296 \
  /opt/node/bin/node $T --test-name-pattern='^(6c\.R17|7h\.K01) ' test/process-uid-proof.test.ts test/process-pool.test.ts
)`;
const A6 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
trap 'sudo docker rm -f restact-8d >/dev/null 2>&1 || true' EXIT
sudo timeout -k 10 360 docker run --rm --name restact-8d --init --network=none --read-only \
  --cap-drop=ALL --cap-add=SETUID --cap-add=SETGID --cap-add=KILL --cap-add=SETPCAP \
  --pids-limit=512 --memory=4g --memory-swap=4g --tmpfs /run/restact-tmp:rw,mode=0700,size=16m \
  -v /restact-ci/node:/opt/node:ro -v /restact-ci/work:/work:ro -w /work/packages/runner \
  -e GITHUB_ACTIONS=true -e RESTACT_UID=1 -e RESTACT_UID_BASE=2000 -e RESTACT_PROOF_LIVE=1 -e TMPDIR=/run/restact-tmp \
  "$IMG" /bin/sh /work/scripts/ci-own-limits.sh 512 4294967296 timeout -k 10 330 \
  /opt/node/bin/node $T --test-name-pattern='^(6c\.R17|7h\.K01) ' test/process-uid-proof.test.ts test/process-pool.test.ts
)`;
const A8 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
trap 'sudo docker rm -f restact-8a >/dev/null 2>&1 || true' EXIT
sudo timeout -k 10 300 docker build -t restact-alpine - <<'EOF'
FROM docker.io/library/node@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202
RUN apk add --no-cache setpriv dash-binsh && apk info -v && ln -s /bin/busybox /usr/bin/cat && ln -s /bin/busybox /usr/bin/sed
EOF
sudo timeout -k 10 360 docker run --rm --name restact-8a --init --network=none --read-only \
  --cap-drop=ALL --cap-add=SETUID --cap-add=SETGID --cap-add=KILL --cap-add=SETPCAP \
  --pids-limit=512 --memory=4g --memory-swap=4g --tmpfs /run/restact-tmp:rw,mode=0700,size=16m \
  -v /restact-ci/work:/work:ro -w /work/packages/runner \
  -e GITHUB_ACTIONS=true -e RESTACT_UID=1 -e RESTACT_UID_BASE=2000 -e RESTACT_PROOF_LIVE=1 -e TMPDIR=/run/restact-tmp \
  --entrypoint /bin/sh restact-alpine /work/scripts/ci-own-limits.sh 512 4294967296 timeout -k 10 330 \
  /usr/local/bin/node $T --test-name-pattern='^(7h\.K01|8\.K02) ' test/process-pool.test.ts test/process-preset-view.test.ts
)`;
// Official Node 22.23.4 on Debian bookworm-slim.
const A8b = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
trap 'sudo docker rm -f restact-8b >/dev/null 2>&1 || true' EXIT
sudo timeout -k 10 360 docker run --rm --name restact-8b --init --network=none --read-only \
  --cap-drop=ALL --cap-add=SETUID --cap-add=SETGID --cap-add=KILL --cap-add=SETPCAP \
  --pids-limit=512 --memory=4g --memory-swap=4g --tmpfs /run/restact-tmp:rw,mode=0700,size=16m \
  -v /restact-ci/work:/work:ro -w /work/packages/runner \
  -e GITHUB_ACTIONS=true -e RESTACT_UID=1 -e RESTACT_UID_BASE=2000 -e RESTACT_PROOF_LIVE=1 -e TMPDIR=/run/restact-tmp \
  --entrypoint /bin/sh docker.io/library/node@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d /work/scripts/ci-own-limits.sh 512 4294967296 timeout -k 10 330 \
  /usr/local/bin/node $T --test-name-pattern='^(7h\.K01|8\.K02) ' test/process-pool.test.ts test/process-preset-view.test.ts
)`;
const A7 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
old=$(cat /proc/sys/user/max_user_namespaces)
trap 'sudo sysctl -w user.max_user_namespaces="$old"' EXIT
sudo sysctl -w user.max_user_namespaces=0
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 512 4096 60 \
  env $W RESTACT_EXPECT_REFUSAL=bwrap-userns \
  "$N" $T --test-name-pattern='^8\.H01 ' test/process-host-refusal.test.ts
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 root 512 4096 360 \
  env $K RESTACT_PROOF_LIVE=1 "$N" $T --test-name-pattern='^(6c\.R17|7h\.K01) ' \
  test/process-uid-proof.test.ts test/process-pool.test.ts
)`;
// The lines of docs/superpowers/plans/2026-12-24-247-slice-6d-operator-launcher.md, "Commands for Nathan's approval".
const O1 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
sudo chmod -R a+rX /restact-ci
install -d -m 0700 "$RUNNER_TEMP/xdg"
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 512 4096 120 \
  env USER="$(id -un)" XDG_RUNTIME_DIR="$RUNNER_TEMP/xdg" podman --cgroup-manager=cgroupfs pull -q "$IMG"
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 512 4096 420 \
  env USER="$(id -un)" XDG_RUNTIME_DIR="$RUNNER_TEMP/xdg" RESTACT_OPERATOR=podman RESTACT_OPERATOR_IMAGE="$IMG" \
  "$N" $T --test-name-pattern='^6d\.P0[1-3] ' test/process-operator-hosted.test.ts
)`;
const O2 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
u=$(id -u)
was=$(systemctl is-active "user@$u.service" || true)
trap '[ "$was" = active ] || sudo systemctl stop "user@$u.service"' EXIT
[ "$was" = active ] || sudo systemctl start "user@$u.service"
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 512 4096 300 \
  env XDG_RUNTIME_DIR="/run/user/$u" RESTACT_OPERATOR=systemd \
  "$N" $T --test-name-pattern='^6d\.P0[4-7] ' test/process-operator-hosted.test.ts
)`;
// What the names in those lines stand for.
const NAMES: Record<string, string> = {
  T: "--test --test-concurrency=1 --test-reporter=tap",
  IMG: "docker.io/library/debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0",
  K: "RESTACT_UID=1 RESTACT_UID_BASE=300000 TMPDIR=/run/restact-tmp",
  W: "RESTACT_BWRAP=1 RESTACT_PROOF_LIVE=1",
};
// The uid job's setup, as its first step held it inline.
const COPIES = `/usr/bin/setpriv --version || { echo "::error::/usr/bin/setpriv is absent on this image"; exit 1; }
cat /etc/subuid /etc/subgid 2>/dev/null || true
for f in /etc/subuid /etc/subgid; do
  if [ -r "$f" ] && awk -F: '$2 + 0 <= 300016 && $2 + $3 - 1 >= 300000 { found = 1 } END { exit !found }' "$f"; then
    echo "::error::ids 300000 to 300016 fall in a subordinate span of $f"
    exit 1
  fi
done
sudo install -d -m 0700 /run/restact-tmp
sudo install -d -m 0755 /restact-ci
sudo cp -a "$GITHUB_WORKSPACE" /restact-ci/work
sudo cp -a "$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")" /restact-ci/node
sudo chown -R root:root /restact-ci
sudo chmod -R go-w /restact-ci`;

const copies = (image: string): string =>
  `/bin/sh "$GITHUB_WORKSPACE/scripts/ci-uid-copies.sh" ${image}`;
const guard = (image: string): string =>
  `/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ${image} || exit 1`;

// The lines under a key of the given indent, comments left out: each "name: value" at that indent, with any deeper line
// kept in its value, so a folded scalar or a nested map cannot hide from a comparison. A run block is left to Step.run.
function keysAt(text: string, indent: number): [string, string][] {
  const found: [string, string][] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const key = new RegExp(`^ {${indent}}([^ ][^:]*):(.*)$`).exec(line);
    const last = found.at(-1);
    if (key) found.push([key[1] ?? "", (key[2] ?? "").trim()]);
    else {
      assert.ok(last && line.startsWith(" ".repeat(indent + 1)), `not a key: ${line}`);
      if (last[1] !== "|") last[1] = `${last[1]}\n${line.trim()}`.trim();
    }
  }
  return found;
}

// A step's keys and values, apart from the name: a key that is not listed, such as env or continue-on-error, fails.
function stepIs(step: Step | undefined, want: Record<string, string>): void {
  assert.ok(step);
  const got = keysAt(`        ${step.text}`, 8);
  assert.equal(got[0]?.[0], "name", step.text);
  assert.deepEqual(got.slice(1).sort(), Object.entries(want).sort(), step.text);
}

// The names an env at this indent defines; an env written any other way, or twice, fails.
function envNames(text: string, indent: number): string[] {
  const at = " ".repeat(indent);
  const all = [...text.matchAll(new RegExp(`^${at}["']?env["']? *:.*$`, "gm"))];
  assert.deepEqual(
    all.map((m) => m[0]),
    [`${at}env:`],
  );
  const rest = text.slice((all[0]?.index ?? 0) + indent + "env:\n".length);
  const end = new RegExp(`^ {0,${indent}}[^ #\n]`, "m").exec(rest)?.index;
  return keysAt(rest.slice(0, end), indent + 2).map(([name]) => name);
}

// The step holds the approved line, word for word, then the check of that line's own output and nothing else, under its
// own limit, and runs whatever an earlier line did. The whole text is compared: anything added before or after the block,
// or another status or line name in the check, would let a failed line pass.
function approved(
  step: Step | undefined,
  line: string,
  id: string,
  minutes: number,
  job: string,
): void {
  assert.ok(step, `no step for: ${line.split("\n").at(-2)}`);
  const tap = `"$RUNNER_TEMP/${id.split("-")[0]?.toLowerCase()}.tap"`;
  assert.equal(
    step.run,
    `${line} > ${tap}\nnode "$GITHUB_WORKSPACE/scripts/tap-check.mts" $? ${tap} ${id} '# fail 0'`,
  );
  assert.match(step.text, new RegExp(`timeout-minutes: ${minutes}$`, "m"));
  assert.ok(
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the workflow's own expression
    step.text.includes("if: ${{ !cancelled() && steps.copies.outcome == 'success' }}"),
    step.text,
  );
  assert.doesNotMatch(step.text, /continue-on-error/);
  for (const [name, value] of Object.entries(NAMES)) {
    if (!new RegExp(`\\$${name}\\b`).test(line)) continue;
    const given = [...job.matchAll(new RegExp(`^ +${name}: (.*)$`, "gm"))].map((m) =>
      (m[1] ?? "").replace(/^(["'])(.*)\1$/, "$2"),
    );
    assert.ok(given.length > 0, `the job does not define ${name}`);
    for (const g of given) assert.equal(g, value, `${name} differs`);
  }
}

function setup(step: Step | undefined, image: string): void {
  assert.ok(step);
  assert.match(step.text, /(^| {8})id: copies$/m);
  assert.match(step.text, /timeout-minutes: 5$/m);
  assert.equal(step.run, copies(image));
}

// Every step that can change the machine or start a container begins with the guard, or is the setup script's call.
function guarded(steps: Step[], image: string): void {
  for (const { run } of steps) {
    if (/\bci-bounded\.sh\b/.test(run))
      assert.equal(
        run.split(`/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ${image} `).length,
        run.split("ci-bounded.sh").length,
        `a call of the wrapper that is not the literal one for ${image}:\n${run}`,
      );
    if (!/\b(sudo|podman|docker)\b|ci-bounded\.sh/.test(run) || run === copies(image)) continue;
    assert.ok(
      run.startsWith(`(\n${guard(image)}\nset -eu\n`),
      `not behind the guard of ${image}:\n${run}`,
    );
    const change =
      /\bsysctl -w\b|\bapparmor_parser\b|(install|cp|mv|tee)\b.*\/usr\/bin\/bwrap\b/.exec(run);
    if (!change) continue;
    const trap = /^trap '[^\n]*' EXIT$/m.exec(run);
    // The trap's own text names the command that undoes the change, so the search starts after it.
    const after = trap ? run.slice(trap.index + trap[0].length) : "";
    assert.ok(
      trap && /\bsysctl -w\b|\bapparmor_parser\b|\/usr\/bin\/bwrap\b|\$P\b/.test(after),
      `the change is made before the trap that puts it back:\n${run}`,
    );
    assert.doesNotMatch(run.slice(0, trap.index), /\bsudo (sysctl -w|apparmor_parser|install)\b/);
  }
}

test("8.C02 every new step is an approved line behind the guard, in order", () => {
  const yml = workflow();

  const job = jobOf(yml, "presets-2404");
  const steps = stepsOf(job);
  guarded(steps, "ubuntu-24.04");
  const first = steps.findIndex((s) => s.run === copies("ubuntu-24.04"));
  assert.ok(first >= 0, "presets-2404 has no setup step");
  // The copies hold gen/ only if it was transpiled before them.
  assert.ok(steps.slice(0, first).some((s) => s.run === "node scripts/ensure-gen.ts"));
  const [s1, a1, a2, a3, a4, ...more] = steps.slice(first);
  assert.deepEqual(more, [], "a step that is no approved line");
  setup(s1, "ubuntu-24.04");
  approved(a1, A1, "A1", 8, job);
  approved(a2, A2, "A2", 22, job);
  approved(a3, A3, "A3", 40, job);
  approved(a4, A4_2404, "A4-24.04", 8, job);
  assert.match(job, /N=\$\(command -v node\).*GITHUB_ENV/, "the user lines' Node");

  const uidJob = jobOf(yml, "uid");
  const uidSteps = stepsOf(uidJob);
  const uidCopies = uidSteps.filter((s) => s.run === copies("ubuntu-26.04"));
  assert.equal(uidCopies.length, 1, "the uid job calls the setup script once");
  setup(uidCopies[0], "ubuntu-26.04");
  assert.doesNotMatch(uidJob, /sudo cp -a|ids 300000 to 300016 fall/, "the setup is also inline");
  const old = uidSteps.findIndex((s) =>
    s.text.startsWith("name: Run the uid proof's whole proof as a non-root host"),
  );
  assert.ok(old >= 0, "the uid job's last earlier step");
  const [u4, u5, u6, u8b, u8, o1, o2, u7, ...rest] = uidSteps.slice(old + 1);
  assert.deepEqual(rest, [], "a step that is no approved line");
  guarded(uidSteps.slice(old + 1), "ubuntu-26.04");
  approved(u4, A4_2604, "A4-26.04", 8, uidJob);
  approved(u5, A5, "A5", 8, uidJob);
  approved(u6, A6, "A6", 8, uidJob);
  approved(u8b, A8b, "A8b", 13, uidJob);
  approved(u8, A8, "A8", 13, uidJob);
  approved(o1, O1, "O1", 12, uidJob);
  approved(o2, O2, "O2", 8, uidJob);
  approved(u7, A7, "A7", 10, uidJob);

  // The shell, env and other keys of each step decide how its line runs, so they are compared whole. A root line runs
  // from the root-owned copies, with their Node.
  const root = {
    "working-directory": "/restact-ci/work/packages/runner",
    env: "N: /restact-ci/node/bin/node",
  };
  const runner = { "working-directory": "packages/runner" };
  const line = (minutes: number, more: Record<string, string> = {}) => ({
    "timeout-minutes": String(minutes),
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the workflow's own expression
    if: "${{ !cancelled() && steps.copies.outcome == 'success' }}",
    shell: "bash {0}",
    run: "|",
    ...more,
  });
  // The setup step keeps the default shell, so nothing may change the default.
  const copy = (image: string) => ({ id: "copies", "timeout-minutes": "5", run: copies(image) });
  stepIs(s1, copy("ubuntu-24.04"));
  stepIs(a1, line(8, runner));
  stepIs(a2, line(22, runner));
  stepIs(a3, line(40, root));
  stepIs(a4, line(8, root));
  stepIs(uidCopies[0], copy("ubuntu-26.04"));
  stepIs(u4, line(8, root));
  stepIs(u5, line(8, runner));
  stepIs(u6, line(8));
  stepIs(u8b, line(13));
  stepIs(u8, line(13));
  stepIs(o1, line(12, root));
  stepIs(o2, line(8, root));
  stepIs(u7, line(10, root));
  assert.doesNotMatch(yml, /^(?: {4})?["']?defaults["']? *:/m);
  assert.deepEqual(envNames(yml, 0), [
    "RESTACT_CONFORMANCE_TAG",
    "RESTACT_CONFORMANCE_ASSET",
    "RESTACT_CONFORMANCE_SHA256",
    "SHELLCHECK_VERSION",
    "SHELLCHECK_SHA256",
  ]);
  assert.deepEqual(envNames(job, 4), ["T", "K", "W"]);
  assert.deepEqual(envNames(uidJob, 4), ["T", "IMG", "K", "W"]);

  // The setup script: the guard first, then what the uid job did, and nothing more.
  const script = source("ci-uid-copies.sh")
    .split("\n")
    .filter((l) => l.trim() !== "" && !l.startsWith("#"));
  assert.deepEqual(script, [
    '/bin/sh "$(dirname "$0")/ci-hosted-only.sh" "$1" || exit 1',
    "set -eu",
    ...COPIES.split("\n"),
  ]);
});

// ---- an operator's launcher (ADR 0024 slice 6d, task 6) -------------------------------------------------------------

test("6d.D06 the lines O1 and O2 run each hosted test once, with the approved launchers, inside the uid job's limit", () => {
  const image = NAMES.IMG ?? "";
  const nodeDir = "/restact-ci/node";
  const packageDir = "/restact-ci/work/packages/runner";
  // The plan's launchers, with the image, the directories and the ids put in.
  const words = (l: Launch) => {
    for (const w of [...l.argv, ...(l.end ?? [])]) assert.doesNotMatch(w, /\s/, "one word");
    const { argv, end, ...rest } = l;
    return { argv: argv.join(" "), ...(end ? { end: end.join(" ") } : {}), ...rest };
  };
  const input = { image, nodeDir, packageDir, home: "/home/r", user: "r", runtimeDir: "/tmp/x" };
  assert.deepEqual(words(podmanLauncher(input)), {
    argv:
      "/usr/bin/podman --cgroup-manager=cgroupfs run --rm -i --name=restact-{id} --cgroups=disabled --pull=never " +
      "--log-driver=none --network=none --read-only --cap-drop=all --security-opt=no-new-privileges " +
      `--volume=/restact-ci/node:/opt/node:ro --volume=/restact-ci/work/packages/runner:/opt/restact:ro ${image}`,
    end: "/usr/bin/podman --cgroup-manager=cgroupfs rm -f -i -t 0 restact-{id}",
    node: "/opt/node/bin/node",
    root: "/opt/restact",
    env: { PATH: "/usr/bin:/bin", HOME: "/home/r", USER: "r", XDG_RUNTIME_DIR: "/tmp/x" },
  });
  assert.deepEqual(words(serviceLauncher()), {
    argv:
      "/usr/bin/sudo -n /usr/bin/systemd-run --pipe --wait --collect -q --expand-environment=no " +
      "--unit=restact-{id} -p TasksMax=64 -p MemoryMax=512M -p MemorySwapMax=0 -p RuntimeMaxSec=30 --",
    end: "/usr/bin/sudo -n /usr/bin/systemctl stop restact-{id}*.service",
  });
  assert.deepEqual(words(addedLauncher({ uid: 1001, gid: 1002, packageDir })), {
    argv: "/usr/bin/sudo -n /usr/bin/setpriv --reuid=1001 --regid=1002 --init-groups --inh-caps=+net_raw --ambient-caps=+net_raw --",
    end: "/usr/bin/sudo -n /bin/sh /restact-ci/work/packages/runner/test/fixtures/process/launchers/end-by-id.sh {id}",
  });
  assert.deepEqual(words(scopeLauncher({ runtimeDir: "/run/user/1001" })), {
    argv:
      "/usr/bin/systemd-run --user --scope -q --collect --expand-environment=no --unit=restact-{id} " +
      "-p TasksMax=64 -p MemoryMax=2G -p MemorySwapMax=0 -p RuntimeMaxSec=240 --",
    env: { XDG_RUNTIME_DIR: "/run/user/1001" },
  });

  // The one gated file is the one the lines name, and each of its tests is one line's.
  const file = "process-operator-hosted.test.ts";
  assert.deepEqual(gatedOn("RESTACT_OPERATOR"), [file]);
  const tests = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
  // Indented and skip, only or todo calls too: none may sit outside the lines' patterns unseen.
  const call = String.raw`^[ \t]*test(?:\.(?:skip|only|todo))?\(`;
  const named = new RegExp(call + String.raw`\s*(["'\x60])(6d\.P(?:(?!\1).)+)\1`, "gm");
  const names = [...tests.matchAll(named)].map((m) => m[2] ?? "");
  assert.equal(names.length, [...tests.matchAll(new RegExp(call, "gm"))].length);
  const patterns = [O1, O2].map((line) => {
    assert.ok(line.includes(` test/${file}\n`), "the line names the file");
    const found = /--test-name-pattern='([^']+)'/.exec(line)?.[1];
    assert.ok(found);
    return new RegExp(found);
  });
  for (const name of names)
    assert.equal(patterns.filter((p) => p.test(name)).length, 1, `lines that run: ${name}`);
  assert.equal(names.length, 7, names.join("; "));

  // The workflow: both steps behind the guard, after the Alpine step and before the one that turns user namespaces off.
  const job = jobOf(workflow(), "uid");
  const steps = stepsOf(job);
  const at = (line: string) => steps.findIndex((s) => s.run.startsWith(`${line} > `));
  const order = [A8, O1, O2, A7].map(at);
  assert.ok(
    order.every((n) => n >= 0),
    `a step is missing: A8, O1, O2, A7 are at ${order}`,
  );
  const first = order[0] ?? 0;
  assert.deepEqual(order, [first, first + 1, first + 2, first + 3]);
  assert.equal(first + 3, steps.length - 1, "the namespaces step is last");
  guarded(steps.slice(first + 1, first + 3), "ubuntu-26.04");
  approved(steps[first + 1], O1, "O1", 12, job);
  approved(steps[first + 2], O2, "O2", 8, job);

  // The job's limit and the comment's account of the steps' own.
  const limits = steps.flatMap((s) =>
    [...s.text.matchAll(/^ {8}timeout-minutes: (\d+)$/gm)].map((m) => Number(m[1])),
  );
  assert.deepEqual(limits, [5, 18, 8, 18, 18, 8, 8, 8, 8, 13, 13, 12, 8, 10]);
  assert.match(job, /^ {4}timeout-minutes: 140$/m);
  const comment = [...job.matchAll(/^ {4}# (.*)$/gm)].map((m) => m[1]).join(" ");
  assert.match(comment, /thirteen test steps/);
  const told = /\((\d+), then ([\d, and]+?) minutes, (\d+) in all\)/.exec(comment);
  assert.ok(told, comment);
  assert.deepEqual([told[1], ...(told[2]?.match(/\d+/g) ?? [])].map(Number), limits);
  assert.equal(
    Number(told[3]),
    limits.reduce((a, b) => a + b, 0),
  );
});

// ---- the destructive job (task 5a) ----------------------------------------------------------------------------------

const slow = (): string =>
  readFileSync(new URL("../../../.github/workflows/slow.yml", import.meta.url), "utf8");

const D1 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
old=$(cat /proc/sys/kernel/yama/ptrace_scope)
trap 'sudo sysctl -w kernel.yama.ptrace_scope="$old"' EXIT
sudo sysctl -w kernel.yama.ptrace_scope=0
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 64 1024 45 \
  env $X $W "$N" $T --test-name-pattern='^8\.X01 ' $F
)`;
const D2 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 256 4096 480 \
  env $X $W "$N" $T --test-name-pattern='^8\.X0[267] bubblewrap' $F
)`;
const D3 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 root 256 2048 200 \
  env $X $K "$N" $T --test-name-pattern='^8\.X0[234] uid' $F
)`;
const D4 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 root 96 1024 150 \
  env $X $K "$N" $T --test-name-pattern='^8\.X0[58] uid' $F
)`;
const D5 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 root 256 4096 440 \
  env $X $K RESTACT_PROOF_LIVE=1 "$N" $T --test-name-pattern='^8\.X0[67] uid' $F
)`;
const D6 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
D=$(mktemp -d "$RUNNER_TEMP/b080.XXXXXX")
curl -fsSL --max-time 60 --max-filesize 1000000 -o "$D/b.deb" \
  "https://deb.debian.org/debian/pool/main/b/bubblewrap/bubblewrap_0.8.0-2+deb12u1_amd64.deb"
echo "3cc9134a3286ad01a323dcd924ba123eb634cefaeec82d774257e06308aeaadb  $D/b.deb" | sha256sum -c -
dpkg-deb -x "$D/b.deb" "$D/x"
cp /usr/bin/bwrap "$D/image-bwrap"
trap 'sudo install -m 0755 -o root -g root "$D/image-bwrap" /usr/bin/bwrap; bwrap --version' EXIT
sudo install -m 0755 -o root -g root "$D/x/usr/bin/bwrap" /usr/bin/bwrap
bwrap --version
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 256 4096 150 \
  env $W "$N" $T --test-name-pattern='^6b\.(C03|C04|E03|R17) ' \
  test/process-bwrap-start.test.ts test/process-bwrap-end.test.ts test/process-proof-live.test.ts
)`;
NAMES.X = "RESTACT_DESTRUCTIVE=1";
NAMES.F = "test/process-destructive.test.ts";

function destructiveJob(): string {
  const found = /^ {2}destructive:\n(?:(?: {4}.*)?\n)+/m.exec(`${slow()}\n`);
  assert.ok(found, "slow.yml has no job destructive");
  return found[0];
}

test("8.C02 the destructive job's steps are the approved lines behind the guard, in order", () => {
  const yml = slow();
  const job = destructiveJob();
  assert.match(job, /^ {4}runs-on: ubuntu-26\.04$/m);
  assert.match(job, /^ {4}timeout-minutes: 45$/m);
  assert.match(job, /node-version-file: mise\.toml/);
  assert.match(job, /persist-credentials: false/);
  assert.doesNotMatch(job, /secrets\.|permissions:|continue-on-error/);
  const uses = (text: string) => [...text.matchAll(/uses: (\S+)/g)].map((m) => m[1] ?? "");
  const elsewhere = new Set(uses(yml.replace(job.trimEnd(), "")));
  assert.ok(uses(job).length > 0);
  for (const action of uses(job))
    assert.ok(elsewhere.has(action), `${action} is not a pin slow.yml already uses`);

  const steps = stepsOf(job);
  guarded(steps, "ubuntu-26.04");
  const first = steps.findIndex((s) => s.run === copies("ubuntu-26.04"));
  assert.ok(first >= 0, "the job has no setup step");
  // The copies hold gen/ only if it was transpiled before them.
  assert.ok(steps.slice(0, first).some((s) => s.run === "node scripts/ensure-gen.ts"));
  const [s1, d1, d2, d3, d4, d5, d6, ...more] = steps.slice(first);
  assert.deepEqual(more, [], "a step that is no approved line");
  setup(s1, "ubuntu-26.04");
  approved(d1, D1, "D1", 3, job);
  approved(d2, D2, "D2", 10, job);
  approved(d3, D3, "D3", 5, job);
  approved(d4, D4, "D4", 4, job);
  approved(d5, D5, "D5", 9, job);
  approved(d6, D6, "D6", 5, job);
  assert.match(job, /N=\$\(command -v node\).*GITHUB_ENV/, "the user line's Node");

  const line = (minutes: number, more: Record<string, string>) => ({
    "timeout-minutes": String(minutes),
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the workflow's own expression
    if: "${{ !cancelled() && steps.copies.outcome == 'success' }}",
    shell: "bash {0}",
    run: "|",
    ...more,
  });
  const root = {
    "working-directory": "/restact-ci/work/packages/runner",
    env: "N: /restact-ci/node/bin/node",
  };
  stepIs(s1, { id: "copies", "timeout-minutes": "5", run: copies("ubuntu-26.04") });
  stepIs(d1, line(3, { "working-directory": "packages/runner" }));
  stepIs(d2, line(10, { "working-directory": "packages/runner" }));
  stepIs(d3, line(5, root));
  stepIs(d4, line(4, root));
  stepIs(d5, line(9, root));
  stepIs(d6, line(5, { "working-directory": "packages/runner" }));
  // A workflow-wide env or a default shell would change how a line runs.
  assert.doesNotMatch(yml, /^["']?env["']? *:/m);
  assert.doesNotMatch(yml, /^(?: {4})?["']?defaults["']? *:/m);
  assert.deepEqual(envNames(job, 4).sort(), ["F", "K", "T", "W", "X"]);
});

test("8.C06 the destructive job never runs for a push or a pull request, and each 8.X test is one line's", () => {
  const yml = slow();
  const triggers = /^on:\n(?:(?: .*)?\n)+/m.exec(yml)?.[0];
  assert.ok(triggers, "slow.yml has an on block");
  assert.doesNotMatch(triggers, /pull_request|workflow_run|workflow_call|merge_group/);
  assert.match(triggers, /^ {2}workflow_dispatch:/m);
  const job = destructiveJob();
  assert.deepEqual(
    [...job.matchAll(/^ {4}if: (.*)$/gm)].map((m) => m[1]),
    ["github.repository == 'restact/restact-js' && github.event_name != 'push'"],
  );

  const tests = readFileSync(new URL("./process-destructive.test.ts", import.meta.url), "utf8");
  const names = [...tests.matchAll(/^test\(\s*"(8\.X[^"]+)"/gm)].map((m) => m[1] ?? "");
  // The discovery itself: a test written another way must not slip past the check.
  assert.equal(names.length, [...tests.matchAll(/^test\(/gm)].length);
  assert.ok(names.length >= 6, names.join("; "));
  const named = stepsOf(job).flatMap((s) =>
    [...s.run.matchAll(/--test-name-pattern='([^']+)'/g)].map((m) => ({
      p: new RegExp(m[1] ?? ""),
      run: s.run,
    })),
  );
  const patterns = named.map((n) => n.p);
  for (const name of names)
    assert.equal(patterns.filter((p) => p.test(name)).length, 1, `lines that run: ${name}`);
  // A line runs this file's tests, or names tests of other files, each of which must exist there.
  for (const { p, run } of named) {
    if (/ \$F\b/.test(run)) {
      assert.ok(
        names.some((n) => p.test(n)),
        `no test for ${p.source}`,
      );
      continue;
    }
    const found = [...run.matchAll(/test\/[\w.-]+\.test\.ts/g)].flatMap((f) =>
      [
        ...readFileSync(new URL(`../${f[0]}`, import.meta.url), "utf8").matchAll(
          /^test\(\s*"([^"]+)"/gm,
        ),
      ].map((m) => m[1] ?? ""),
    );
    assert.deepEqual(
      found
        .filter((n) => p.test(n))
        .map((n) => n.split(" ")[0])
        .sort(),
      ["6b.C03", "6b.C04", "6b.E03", "6b.R17"],
      `the tests ${p.source} selects`,
    );
  }
});

// ---- the external executor on arm64 (ADR 0042 X6) -------------------------------------------------------------------

// The job's approved text, held here because the lines run sudo on a hosted runner: a changed word needs a new
// approval.
const E2 = String.raw`  # ADR 0042 X6: the external executor on arm64. It is recorded and gates nothing. The server runs uncontained here: the
  # first step only records whether bubblewrap could start.
  external-arm64:
    if: github.repository == 'restact/restact-js' && github.event_name != 'push'
    runs-on: ubuntu-24.04-arm
    continue-on-error: true
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version-file: mise.toml
          package-manager-cache: false
      - run: pnpm install --frozen-lockfile
      - run: node scripts/ensure-gen.ts
        working-directory: packages/runner
      - name: Record whether bubblewrap starts on this image
        timeout-minutes: 5
        run: |
          sudo apt-get update
          sudo apt-get install -y --no-install-recommends bubblewrap
          bwrap --version
          echo "apparmor_restrict_unprivileged_userns: $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo absent)"
          if timeout 10 bwrap --unshare-user --ro-bind / / /usr/bin/true; then echo "bubblewrap: starts"; else echo "bubblewrap: does not start"; fi
      - name: Run the workerd smoke, the external front and the server
        timeout-minutes: 18
        working-directory: packages/runner
        run: |
          XDG_RUNTIME_DIR="$(mktemp -d -p "$RUNNER_TEMP")"
          chmod 700 "$XDG_RUNTIME_DIR"
          sudo systemd-run --scope -q -p TasksMax=1024 -p MemoryMax=8G -p MemorySwapMax=0 -p RuntimeMaxSec=960 \
            /usr/bin/setpriv --reuid="$(id -u)" --regid="$(id -g)" --init-groups \
            /usr/bin/env "HOME=$HOME" "PATH=$PATH" "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" GITHUB_ACTIONS=true \
            /bin/sh -c 'timeout -k 10 240 node --disable-warning=ExperimentalWarning test/smoke/workerd.ts &&
              timeout -k 10 660 node --test --test-concurrency=1 --test-reporter=spec test/external-workerd.test.ts test/external-e2e.test.ts test/server-pool.test.ts'`;

test("X6l.01 slow.yml holds the approved arm64 job word for word, after wrangler-xw", () => {
  const yml = slow();
  const jobs = [...yml.slice(yml.indexOf("\njobs:\n")).matchAll(/^ {2}([\w-]+):$/gm)].map(
    (m) => m[1],
  );
  assert.equal(jobs[jobs.indexOf("wrangler-xw") + 1], "external-arm64", jobs.join(" "));
  const at = yml.indexOf(`\n\n${E2}\n`);
  assert.ok(at >= 0, "the job differs from the approved text");
  // A comment does not end a YAML job, so every line up to the next job's key must be blank or a comment.
  const rest = yml.slice(at + E2.length + 3).split("\n");
  const next = rest.findIndex((l) => /^ {2}[\w-]+:$/.test(l));
  for (const l of rest.slice(0, next < 0 ? rest.length : next)) assert.match(l, /^(?: {2}#.*)?$/);
  assert.doesNotMatch(E2, /RESTACT_/);
});

// ---- the live rows of the pool over HTTP (ADR 0024 slice 9, task 5) --------------------------------------------------

test("9d.C01 the two test steps turn the live rows on, and smoke:pack does not", () => {
  const yml = workflow();
  const runs = (job: string, command: string): Step => {
    const found = stepsOf(jobOf(yml, job)).filter((s) => s.run === command);
    assert.equal(found.length, 1, `${job} has one step that runs ${command}`);
    return found[0] as Step;
  };
  for (const [job, command] of [
    ["ci", "pnpm test:coverage"],
    ["test-node24", "pnpm test"],
  ] as const) {
    const step = runs(job, command).text;
    for (const name of ["RESTACT_PROOF_LIVE", "RESTACT_BWRAP"]) {
      assert.match(step, new RegExp(`^ {10}${name}: "1"$`, "m"), `${job}, ${command}: ${name}`);
    }
  }
  assert.doesNotMatch(runs("ci", "pnpm smoke:pack").text, /RESTACT_(PROOF_LIVE|BWRAP)/);
  // Nor does it inherit them: the workflow and the job set neither above the steps.
  const job = jobOf(yml, "ci");
  for (const above of [
    yml.slice(0, yml.indexOf("\njobs:\n")),
    job.slice(0, job.indexOf("steps:")),
  ]) {
    assert.doesNotMatch(above, /RESTACT_(PROOF_LIVE|BWRAP)/);
  }
  // Nor does a step hand them on: a step that writes GITHUB_ENV names neither, on the same line or in its block.
  for (const step of stepsOf(job)) {
    if (step.text.includes("GITHUB_ENV")) {
      assert.doesNotMatch(step.text, /RESTACT_(PROOF_LIVE|BWRAP)/);
    }
  }
});

// ---- the process pool example, installed from the tarball (ADR 0024 slice 9, task 7) --------------------------------

// The line approved in https://github.com/restact/restact-js/issues/247#issuecomment-8165599146: a changed word needs a
// new approval.
const C2 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 1024 8192 240 \
  env "PATH=$PATH" RESTACT_PROOF_LIVE=1 RESTACT_BWRAP=1 \
  "$(command -v node)" --test --test-concurrency=1 --test-reporter=tap \
  --test-name-pattern='^9f\.L01 ' scripts/smoke-pack.test.mts
) > "$RUNNER_TEMP/c2.tap"
node "$GITHUB_WORKSPACE/scripts/tap-check.mts" $? "$RUNNER_TEMP/c2.tap" C2 '# fail 0'`;

test("9f.C01 ci.yml runs line C2 word for word in the job ci, right after pnpm smoke:pack", () => {
  const job = jobOf(workflow(), "ci");
  assert.match(job, /^ {4}runs-on: ubuntu-26\.04$/m);
  const steps = stepsOf(job);
  const smoke = steps.findIndex((s) => s.run === "pnpm smoke:pack");
  assert.ok(smoke >= 0, "the job ci runs pnpm smoke:pack");
  const step = steps[smoke + 1];
  assert.ok(step);
  assert.equal(step.run, C2);
  // A key such as env, if or continue-on-error would change how the line runs.
  assert.deepEqual(
    keysAt(`        ${step.text}`, 8)
      .filter(([key]) => key !== "name" && key !== "run")
      .sort(),
    [
      ["shell", "bash {0}"],
      ["timeout-minutes", "6"],
    ],
  );
});

// The line of docs/superpowers/plans/2026-12-27-247-slice-9-export.md, "Commands for Nathan's approval".
const C1 = String.raw`(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/usr/bin/bwrap --version
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 1024 12288 1080 \
  env "RESTACT_CONFORMANCE_BIN=$RESTACT_CONFORMANCE_BIN" \
  "RESTACT_CONFORMANCE_FIXTURES=$RESTACT_CONFORMANCE_FIXTURES" \
  "$(command -v node)" test/conformance/main.ts --driver process
)`;

// The approved external step differs from C1 only in the driver (ADR 0042, X6b).
for (const [id, driver, fromEnd] of [
  ["9e.C01", "process", 2],
  ["X6b.C01", "external", 1],
] as const) {
  test(`${id} conformance runs the exact ${driver} command in order under its own limit`, () => {
    const job = jobOf(workflow(), "conformance");
    assert.match(job, /^ {4}runs-on: ubuntu-26\.04$/m);
    const steps = stepsOf(job);
    const flag = `--driver ${driver}`;
    const matches = steps.filter((s) => s.run.includes(flag));
    assert.equal(matches.length, 1, `expected one step with ${flag}`);
    const step = matches[0];
    assert.ok(step);
    assert.equal(step, steps.at(-fromEnd));
    assert.equal(step.run, C1.replace("--driver process", flag));
    const pool = steps.findIndex((s) => s.run === "pnpm conformance");
    assert.ok(pool >= 0 && pool < steps.length - fromEnd);
    // No if, continue-on-error or shell. Only a display name may vary.
    const keys = keysAt(`        ${step.text}`, 8).filter(([key]) => key !== "name");
    const env = keysAt(`        ${steps[pool]?.text}`, 8).find(([key]) => key === "env")?.[1];
    assert.ok(env);
    assert.deepEqual(
      env.split("\n").map((line) => line.split(":")[0]),
      ["RESTACT_CONFORMANCE_BIN", "RESTACT_CONFORMANCE_FIXTURES"],
    );
    assert.deepEqual(keys, [
      ["run", "|"],
      ["working-directory", "packages/hono"],
      ["timeout-minutes", "20"],
      ["env", env],
    ]);
    assert.match(job, /^ {4}timeout-minutes: 80$/m);
  });
}
