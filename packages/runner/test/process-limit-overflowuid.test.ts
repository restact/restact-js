// #578: an integer sysctl such as /proc/sys/kernel/overflowuid answers EOF to any read past offset 0, and dash and busybox
// `read` take one byte per read(2), so the limit shell must read it whole (with cat). A limit shell that legitimately runs as
// the overflow uid (bubblewrap --uid 65534, where /dev/null reads as owned by that uid) is then not refused dev-null-owner,
// and one that does not run as it still is. The rule these tests guard: the shell's uid is compared with the whole overflow
// uid, and a comparison that cannot be made refuses.
//
// 6a.L28 W1: one bubblewrap sandbox per case (8 in all, one after another), each holding the limit shell and at
// most one short-lived utility (cat or readlink), under 16 MiB; timeout 10 s each, in a process group that is killed at the
// end. Two more processes run outside a sandbox: `bash --posix -c cat` once, and a python3 helper that holds a pty open for
// the file's life (its slave, under /dev/pts, is bound over /dev/null in the owner cases). Files only in a directory this file
// makes under the OS temp directory.
//
// Gate: RESTACT_BWRAP=1 (the ci and test-node24 jobs of CI set it), as the other tests that start the real bubblewrap. With
// it set, a missing bubblewrap, dash, busybox or python3 FAILS rather than skips (a missing tool is a broken image, not a reason to
// pass), and so does a refused user namespace. The busybox case only checks that the refusal list is accurate: reach mode
// always refuses busybox (limit-shell). The shells are named, so a missing one is
// seen.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { BWRAP } from "../src/process/bubblewrap.ts";
import { type ShellInput, shellArgs } from "../src/process/shell.ts";
import { observed, shellLines } from "./process-reach-helpers.ts";

const WSKIP =
  process.platform !== "linux"
    ? "the limit shell runs on Linux only"
    : process.env.RESTACT_BWRAP === "1"
      ? false
      : "set RESTACT_BWRAP=1: this test starts the real bubblewrap; it runs in CI's ci and test-node24 jobs";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "restact-overflow-")));
after(() => rmSync(scratch, { recursive: true, force: true }));

const SHELLS = [
  { label: "dash", cmd: ["/usr/bin/dash"] },
  { label: "busybox sh", cmd: ["/usr/bin/busybox", "sh"] },
  { label: "bash --posix", cmd: ["/usr/bin/bash", "--posix"] },
];

function runBwrap(
  argv: readonly string[],
  env: Record<string, string> = {},
): Promise<{ code: number | null; stderr: string; timedOut: boolean }> {
  const [cmd, ...args] = argv;
  assert.ok(cmd);
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const err: Buffer[] = [];
    let timedOut = false;
    c.stdout.resume();
    c.stderr.on("data", (d: Buffer) => err.push(d));
    const kill = () => {
      if (c.pid && c.pid > 1) {
        try {
          process.kill(-c.pid, "SIGKILL");
        } catch {
          // The group is already gone.
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, 8_000);
    c.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    c.on("close", (code) => {
      clearTimeout(timer);
      kill();
      resolve({ code, stderr: Buffer.concat(err).toString("utf8"), timedOut });
    });
  });
}

interface Case {
  uid: string;
  // Extra bwrap arguments, placed after --dev so that they can replace /dev/null or a utility.
  extra?: string[];
  env?: Record<string, string>;
}

// The limit shell in reach mode under bwrap, as one mapped uid. The host's tree is read-only, so /dev/null is the host's
// unless a case binds another over it.
async function reach(sh: { cmd: string[] }, c: Case) {
  assert.ok(existsSync(BWRAP), BWRAP + " is absent and RESTACT_BWRAP=1: install bubblewrap");
  const bin = sh.cmd[0] as string;
  assert.ok(existsSync(bin), bin + " is absent and RESTACT_BWRAP=1: install it");
  assert.equal(
    readFileSync("/proc/sys/kernel/overflowuid", "utf8").trim(),
    "65534",
    "this test needs overflowuid 65534",
  );
  const root = join(scratch, "pkg");
  const file = join(root, "package.json");
  mkdirSync(root, { recursive: true });
  writeFileSync(file, "// fake\n");
  const input: ShellInput = {
    mode: "test",
    dataBytes: 939_524_096,
    hostPid: process.pid,
    hostPidNamespace: readlinkSync("/proc/self/ns/pid"),
    node: join(scratch, "node"),
    root,
    packageFiles: [file],
  };
  const script = readFileSync(new URL("../src/node/process/limit.sh", import.meta.url), "utf8");
  const argv = [
    BWRAP,
    "--ro-bind",
    "/",
    "/",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    ...(c.extra ?? []),
    "--unshare-user",
    "--uid",
    c.uid,
    "--gid",
    c.uid,
    "--die-with-parent",
    "--new-session",
    ...sh.cmd,
    "-c",
    script,
    ...shellArgs(input),
    "/bin/sh",
    "-c",
    "exit 0",
  ];
  const r = await runBwrap(argv, c.env);
  assert.equal(r.timedOut, false, r.stderr);
  return r;
}

// The shell ends in one of its two outcomes: no refusal, so it starts the child (exit 0), or refusals, so it prints its
// end line and exits 3. A sandbox that never started has neither (bwrap exits 1), so this is no pass for it. The outcome
// does not depend on --unshare-pid: without it host-signal also refuses, and with it nothing does.
function assertShellRan(r: { code: number | null; stderr: string }): void {
  const lines = shellLines(r.stderr);
  if (r.code === 0) {
    assert.deepEqual(observed(r.stderr), [], r.stderr.slice(0, 2000));
    return;
  }
  assert.equal(
    r.code,
    3,
    "exit 3 with refusals, not a sandbox that failed: " + r.stderr.slice(0, 2000),
  );
  assert.ok(
    lines.some((l) => /^restact-limit\/1 end [1-9]/.test(l)),
    "an end line follows the refusals: " + r.stderr.slice(0, 2000),
  );
}

const ids = (stderr: string): string[] => observed(stderr).map(([id]) => id);

for (const sh of SHELLS) {
  test("6a.L28 W1: reach mode under " +
    sh.label +
    " as the overflow uid does not refuse dev-null-owner", {
    skip: WSKIP,
    timeout: 10_000,
  }, async () => {
    // /dev/null is the host's, so it is owned by an unmapped uid, which the kernel shows as the overflow uid, the shell's own.
    const r = await reach(sh, { uid: "65534" });
    assertShellRan(r);
    assert.deepEqual(
      ids(r.stderr).filter((id) => id === "dev-null-owner"),
      [],
      "the shell runs as the overflow uid, so /dev/null being owned by it is no breach: " +
        r.stderr.slice(0, 2000),
    );
    // The refusal list is accurate: reach mode refuses busybox as the limit shell, and only busybox.
    assert.equal(
      ids(r.stderr).includes("limit-shell"),
      sh.label === "busybox sh",
      r.stderr.slice(0, 2000),
    );
  });
}

// A /dev/null that the shell owns and can write, so that neither dev-null-write nor the character-device check ends the
// shell first: a pty slave is a character device owned by the opening uid, which the sandbox maps to the shell's. A helper
// process holds the master open and drains it, so writes to the slave never block, and exits when its stdin closes, so a
// killed test run leaves none behind. It is bound with --dev-bind, because
// a plain --bind is nodev.
let pty: ChildProcess | undefined;
let ptyPath: Promise<string> | undefined;
after(() => pty?.kill("SIGKILL"));
function ownedNull(): Promise<string> {
  ptyPath ??= startPty();
  return ptyPath;
}
async function startPty(): Promise<string> {
  pty = spawn(
    "python3",
    [
      "-I",
      "-c",
      "import os,pty,select\nm,s=pty.openpty()\nprint(os.ttyname(s),flush=True)\nwhile 1:\n r=select.select([m,0],[],[])[0]\n if 0 in r and not os.read(0,1):break\n if m in r:os.read(m,4096)",
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const out = pty.stdout;
  assert.ok(out, "the pty helper has a stdout");
  const first = await new Promise<string>((resolve, reject) => {
    let buf = "";
    out.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      if (buf.includes("\n")) resolve(buf.split("\n")[0] as string);
    });
    pty?.on("error", () =>
      reject(new Error("python3 is needed for the pty helper and could not start")),
    );
    out.on("end", () =>
      reject(new Error("the pty helper ended without a path: python3 is needed")),
    );
  });
  assert.match(first, /^\/dev\/pts\/\d+$/, "a pty slave path");
  return first;
}

for (const sh of SHELLS.filter((s) => s.label !== "busybox sh")) {
  test("6a.L28 W1 negative: " +
    sh.label +
    " as a uid that is not the overflow uid, owning /dev/null, is refused dev-null-owner", {
    skip: WSKIP,
    timeout: 10_000,
  }, async () => {
    const r = await reach(sh, {
      uid: "1000",
      extra: ["--dev-bind", await ownedNull(), "/dev/null"],
    });
    assertShellRan(r);
    assert.ok(
      shellLines(r.stderr).some(
        (l) => l === "restact-limit/1 refuse dev-null-owner uid=1000 path=/dev/null",
      ),
      "an attacker-reachable owner of the device nodes must be refused: " + r.stderr.slice(0, 2000),
    );
  });

  test("6a.L28 W1 negative: " +
    sh.label +
    " with a cat that fails refuses dev-null-owner, even as the overflow uid", {
    skip: WSKIP,
    timeout: 10_000,
  }, async () => {
    // An unreadable overflow uid must not read as a match. A file that is not executable stands in for cat: exec fails and
    // the substitution is empty. The overflow uid is the shell's own here, so only the failed read can cause the refusal.
    const dud = join(scratch, "cat-dud");
    writeFileSync(dud, "", { mode: 0o644 });
    const cat = realpathSync("/usr/bin/cat");
    assert.equal(basename(cat), "cat", "the test needs a cat that is a file of its own");
    const r = await reach(sh, { uid: "65534", extra: ["--bind", dud, cat] });
    assertShellRan(r);
    assert.ok(
      shellLines(r.stderr).some((l) =>
        /^restact-limit\/1 refuse dev-null-owner uid=65534 path=\/dev\/null$/.test(l),
      ),
      "a failed read refuses: " + r.stderr.slice(0, 2000),
    );
  });
}

// B1: a function exported by a bash parent stands in for a utility of its name, so the script unsets the ones it calls.
// cat is one of them: a cat that prints the shell's own uid would make the shell look like the overflow uid.
test("6a.L28 W1 B1: an exported function named cat does not stand in for cat (bash)", {
  skip: WSKIP,
  timeout: 10_000,
}, async () => {
  const env = { "BASH_FUNC_cat%%": "() { echo 1000; }" };
  // The intercept works: this bash takes the function over /usr/bin/cat. A bash that did not would pass the test for nothing.
  const probe = spawnSync("/usr/bin/bash", ["--posix", "-c", "cat"], {
    env,
    encoding: "utf8",
    timeout: 5_000,
  });
  assert.equal(probe.stdout.trim(), "1000", "the exported cat took effect: " + probe.stderr);
  const bash = { cmd: ["/usr/bin/bash", "--posix"] };
  const r = await reach(bash, {
    uid: "1000",
    extra: ["--dev-bind", await ownedNull(), "/dev/null"],
    env,
  });
  assertShellRan(r);
  assert.ok(
    shellLines(r.stderr).some(
      (l) => l === "restact-limit/1 refuse dev-null-owner uid=1000 path=/dev/null",
    ),
    "the function did not make uid 1000 the overflow uid: " + r.stderr.slice(0, 2000),
  );
});
