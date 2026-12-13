// #578: the limit shell reads /proc/sys/kernel/overflowuid with a plain `read`. dash and busybox read one byte at a time,
// and an integer sysctl answers EOF to any read past offset 0, so they get "6" and not "65534". A limit shell that
// legitimately runs as the overflow uid (bubblewrap --uid 65534, where /dev/null reads as owned by that uid) is then refused
// dev-null-owner. bash reads in chunks and is not affected, so it runs here as the control.
//
// 6a.L27 W1: one bubblewrap sandbox per shell (at most 3 in all, one after another), each holding the limit shell and at
// most one short-lived utility, under 16 MiB; timeout 10 s each, in a process group that is killed at the end. Files only in
// a directory this file makes under the OS temp directory.
//
// Gate: RESTACT_BWRAP=1 (CI's ci job sets it), as the other tests that start the real bubblewrap. With it set, a missing
// bubblewrap, dash or busybox FAILS rather than skips (a missing tool is a broken image, not a reason to pass), and so
// does a refused user namespace. 6b.L08 on the bubblewrap preset's branch checks the same branch through the whole preset
// under /bin/sh only; this one names the shells.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { join } from "node:path";
import { after, test } from "node:test";
import { BWRAP } from "../src/process/bubblewrap.ts";
import { type ShellInput, shellArgs } from "../src/process/shell.ts";
import { observed, shellLines } from "./process-reach-helpers.ts";

const WSKIP =
  process.platform !== "linux"
    ? "the limit shell runs on Linux only"
    : process.env.RESTACT_BWRAP === "1"
      ? false
      : "set RESTACT_BWRAP=1: this test starts the real bubblewrap; it runs in CI's ci job";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "restact-overflow-")));
after(() => rmSync(scratch, { recursive: true, force: true }));

const SHELLS = [
  { label: "dash", cmd: ["/usr/bin/dash"] },
  { label: "busybox sh", cmd: ["/usr/bin/busybox", "sh"] },
  { label: "bash --posix", cmd: ["/usr/bin/bash", "--posix"] },
];

function runBwrap(
  argv: readonly string[],
): Promise<{ code: number | null; stderr: string; timedOut: boolean }> {
  const [cmd, ...args] = argv;
  assert.ok(cmd);
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { env: {}, detached: true, stdio: ["ignore", "pipe", "pipe"] });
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

for (const sh of SHELLS) {
  test("6a.L27 W1: reach mode under " +
    sh.label +
    " as the overflow uid does not refuse dev-null-owner", {
    skip: WSKIP,
    timeout: 10_000,
  }, async () => {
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
    // The host's tree read-only, a fresh /proc and /dev, and the one uid the sandbox maps: the test's own, as 65534. /dev/null is
    // the host's, so it is owned by an unmapped uid, which the kernel shows as the overflow uid, the shell's own.
    const argv = [
      BWRAP,
      "--ro-bind",
      "/",
      "/",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--unshare-user",
      "--uid",
      "65534",
      "--gid",
      "65534",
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
    const r = await runBwrap(argv);
    assert.equal(r.timedOut, false, r.stderr);
    const lines = shellLines(r.stderr);
    // The sandbox was made and the shell ran its attempts to the end; a refused namespace would show here, not as a pass.
    assert.ok(
      lines.some((l) => l.startsWith("restact-limit/1 end ")),
      "the limit shell ran to its end line: " + JSON.stringify(r.stderr.slice(0, 2000)),
    );
    assert.deepEqual(
      observed(r.stderr).filter(([id]) => id === "dev-null-owner"),
      [],
      "the shell runs as the overflow uid, so /dev/null being owned by it is no breach: " +
        r.stderr.slice(0, 2000),
    );
  });
}
