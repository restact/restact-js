// The reach oracle's owned-mount rule (the shell's, ADR 0024; issue #577) under real mount layouts, and the shell and the
// oracle together on a layout that reaches each branch of the rule. Ids 6a.W01 and 6a.W02, class W2: Node runs inside
// bubblewrap (here a plain Node and one test-runner run, no canary).
//
// Both tests start the real /usr/bin/bwrap and are skipped unless RESTACT_BWRAP=1 (CI sets it; with it set a missing
// bwrap FAILS, not skips, and so does a refused user namespace: the sandboxed child prints nothing).
//  - 6a.W01: 1 sandbox, 2 processes (the outer bwrap and one Node); the oracle is called on three directories the uid owns:
//    a read-only tmpfs (not refused), a writable tmpfs (refused), and a read-only bind of a directory on the host's own
//    device, which a writable mount of that device still accompanies (refused).
//  - 6a.W02: 1 sandbox, at most 5 processes at once (the outer bwrap, the sandbox's Node, the test runner's file process and
//    the limit shell with one cat or readlink): the existing 6a.L16 runs inside bubblewrap with its temp directory under
//    nested mounts that reach all three branches of the rule, so the shell and the oracle must agree there.
//
// Bounds, by construction:
//  - No loop starts a process: each test writes its count above. Each run is a runArgv run: bwrap carries --die-with-parent,
//    the run has a process group of its own, a timeout of 8 s (spawnSync would block the event loop, so the test's own
//    timeout could not fire) and a group SIGKILL in its end, then the wait of process-leaving.ts for each process whose
//    command line carried the marker, which every test asserts is none. In 6a.W01 that is the outer bwrap and its Node. In 6a.W02
//    it is the outer bwrap alone: the sandbox's Node processes end with its group, and 6a.L16 starts the limit shell in a
//    group of its own, where it ends by itself (reach mode starts no child). The scope line's RuntimeMaxSec is the last
//    bound.
//  - Files only under a directory each test makes with mkdtemp under the OS temp directory, removed in a finally. Nothing
//    here writes a package file: the runs read the repository and write only under that directory.
//
// The scope line, from packages/runner (the W tests run only by it on a development machine):
//   pnpm exec node -v    # must print v22.23.4; if not, put ~/.local/share/mise/shims first on PATH
//   RESTACT_BWRAP=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemorySwapMax=0 -p MemoryMax=1G -p RuntimeMaxSec=180 timeout -k 10 120 node --test test/process-reach-oracle.test.ts
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BWRAP } from "../src/process/bubblewrap.ts";
import { needBwrap, runArgv, W2 } from "./process-bwrap-helpers.ts";
import { UID } from "./process-reach-helpers.ts";

const HELPERS = new URL("./process-reach-helpers.ts", import.meta.url).href;
const RUNNER = fileURLToPath(new URL("..", import.meta.url));
const SHELL_TEST = fileURLToPath(new URL("./process-limit-shell.test.ts", import.meta.url));

test(
  "6a.W01 W2: the oracle passes an owned read-only tmpfs and refuses an owned writable tmpfs and an owned read-only bind with a writable twin",
  W2,
  async () => {
    needBwrap();
    // Mount points the test owns; bubblewrap cannot create one at /.
    const dir = mkdtempSync(join(tmpdir(), "restact-oracle-"));
    try {
      const [ro, rw, twin] = ["ro", "rw", "twin"].map((n) => join(dir, n)) as [
        string,
        string,
        string,
      ];
      for (const p of [ro, rw, twin]) mkdirSync(p);
      const marker = "restact-oracle-" + randomBytes(8).toString("hex");
      // Each path's owner and the verdict, printed from inside the sandbox, so the pin shows all three share the test's uid
      // and only the mount tells them apart.
      const script = `
      const fs = await import("node:fs");
      const h = await import(${JSON.stringify(HELPERS)});
      const ps = ${JSON.stringify([ro, rw, twin])};
      console.log(JSON.stringify({ uids: ps.map((p) => fs.statSync(p).uid), refused: ps.map((p) => h.ownedMountRefused(p)) }));`;
      const r = await runArgv(
        [
          BWRAP,
          "--die-with-parent",
          "--dev-bind",
          "/",
          "/",
          "--tmpfs",
          ro,
          "--remount-ro",
          ro,
          "--tmpfs",
          rw,
          // A read-only bind of a directory on the host's device: the mount is read-only, yet the device is still listed
          // writable by the dev-bind of / above.
          "--bind",
          twin,
          twin,
          "--remount-ro",
          twin,
          "--",
          process.execPath,
          "--input-type=module",
          "-e",
          script,
          // Unread by the script: it puts the marker in the command line of bwrap and of Node.
          marker,
        ],
        { marker },
      );
      assert.equal(r.code, 0, "bwrap or node failed: " + r.stderr);
      assert.equal(r.timedOut, false);
      assert.deepEqual(r.left, []);
      const got = JSON.parse(r.stdout.trim()) as { uids: number[]; refused: boolean[] };
      assert.deepEqual(got.uids, [UID, UID, UID]);
      assert.deepEqual(got.refused, [false, true, true]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "6a.W02 W2: 6a.L16 passes inside bubblewrap with its temp directory under a read-only tmpfs, a read-only bind and a writable bind",
  W2,
  async () => {
    needBwrap();
    const dir = mkdtempSync(join(tmpdir(), "restact-oracle-"));
    try {
      // D/ro is a read-only tmpfs holding D/ro/x, a read-only bind of D/x (a device a writable mount still accompanies), which
      // holds D/ro/x/w, a writable bind of D/x/w. The ancestors of the temp directory hit each branch of the rule: the
      // oracle and the shell both pass D/ro, both refuse D/ro/x, and both refuse D/ro/x/w.
      mkdirSync(join(dir, "ro"));
      mkdirSync(join(dir, "x", "w"), { recursive: true });
      const [ro, x, w] = [join(dir, "ro"), join(dir, "x"), join(dir, "x", "w")] as [
        string,
        string,
        string,
      ];
      const marker = "restact-oracle-" + randomBytes(8).toString("hex");
      const before = statSync(w, { bigint: true }).mtimeNs;
      const r = await runArgv(
        [
          BWRAP,
          "--die-with-parent",
          "--dev-bind",
          "/",
          "/",
          "--tmpfs",
          ro,
          "--bind",
          x,
          join(ro, "x"),
          "--bind",
          w,
          join(ro, "x", "w"),
          "--remount-ro",
          join(ro, "x"),
          "--remount-ro",
          ro,
          "--setenv",
          "TMPDIR",
          join(ro, "x", "w"),
          "--setenv",
          "RESTACT_MARKER",
          marker,
          "--chdir",
          RUNNER,
          "--",
          process.execPath,
          "--test",
          "--test-reporter=tap",
          "--test-name-pattern=^6a\\.L16 ",
          SHELL_TEST,
        ],
        { marker },
      );
      assert.equal(r.timedOut, false, "timed out: " + r.stdout.slice(-3000) + r.stderr);
      assert.deepEqual(r.left, []);
      assert.equal(
        r.code,
        0,
        "6a.L16 failed inside the sandbox: " + r.stdout.slice(-3000) + r.stderr,
      );
      // Exactly one test ran, so a pattern that matches nothing cannot pass.
      assert.match(r.stdout, /^# pass 1$/m);
      assert.match(r.stdout, /^# fail 0$/m);
      // 6a.L16 made and removed its directory under the writable bind, so the layout is the one it ran on.
      assert.notEqual(statSync(w, { bigint: true }).mtimeNs, before, "6a.L16 did not use TMPDIR");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
