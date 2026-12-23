// The three scripts hosted-only CI steps go through (ADR 0024 slice 8, task 0b): the guard G, the limits check L and the
// wrapper B. This file starts /bin/sh on the scripts and on scratch copies of them, and nothing else. It changes nothing
// outside its own temp directories.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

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

test("8.C03 the guard passes only on a GitHub-hosted runner of the image named", (t) => {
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

test("8.C05 the wrapper starts nothing past a guard that refuses, and sets every limit", (t) => {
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
