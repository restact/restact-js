// An operator's launcher at the spawn (ADR 0024 sections 3 and 7, slice 6d, task 2). The names are the plan's 6d.C01 to
// 6d.C05. 6d.C01 is pure; the others are B2: one stand-in launcher each, a /bin/sh or bash script that ends before any
// Node child starts, so nothing grows and at most 3 processes are alive at once. 6d.C05 starts none. Every spawn has
// its own process group and a finally that kills it.
import assert from "node:assert/strict";
import cp, { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  accessSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, mock, test } from "node:test";
import { readBinaryKind } from "../src/node/process/bubblewrap.ts";
import type { HostFacts } from "../src/node/process/host.ts";
import type { Launcher } from "../src/node/process/launchers.ts";
import type { Spawned, SpawnSpec } from "../src/node/process/spawn.ts";
import { insidePath } from "../src/process/bubblewrap.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import { ProcessPoolRefusedError, refusalText } from "../src/process/refusals.ts";
import { childArgv, type ShellInput, shellArgs, spawnArgv } from "../src/process/shell.ts";
import { pollutedAsync, polluted as pollutedName } from "./pollute.ts";
import {
  limitShell,
  loadLaunchers,
  loadProof,
  loadSpawn,
  spyKills,
} from "./process-bwrap-helpers.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import { hostFacts, LINUX, plain, show, sleep } from "./process-proof-helpers.ts";
import {
  driveProve,
  healthyReadings,
  ok,
  SETPRIV_CHAIN_OK,
  stubSpawn,
} from "./process-uid-proof-helpers.ts";

const UNGATED = { skip: LINUX, timeout: 30_000 };
const scratch = mkdtempSync(join(realpathSync(tmpdir()), "restact-operator-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function script(name: string, body: string, shell = "/bin/sh"): string {
  const path = join(scratch, name);
  writeFileSync(path, "#!" + shell + "\n" + body);
  chmodSync(path, 0o755);
  return path;
}

async function operator(
  o: { argv: string[]; end?: string[]; env?: Record<string, string>; node?: string; root?: string },
  host: HostFacts,
): Promise<Launcher> {
  const checked = checkProcessOptions({ launcher: o, trustedLauncher: true });
  return (await loadLaunchers()).launcherFor(checked, host, []);
}

const specOf = (launcher: Launcher, host: HostFacts): SpawnSpec => ({
  launcher,
  host,
  mode: "skip",
  dataBytes: CANARY_DATA,
  extraDescriptor: false,
});

// Spawns once, waits for the launcher to end, and leaves nothing of its group behind.
async function ran(spec: SpawnSpec, during: () => () => void = () => () => {}): Promise<Spawned> {
  const { spawnChild } = await loadSpawn();
  const undo = during();
  let sp: Spawned;
  try {
    sp = spawnChild(spec);
  } finally {
    undo();
  }
  try {
    const x = await Promise.race([sp.exited, sleep(10_000)]);
    assert.ok(x, "the stand-in launcher ended");
    assert.equal((x as { code: number }).code, 0, "it ran to its end: " + sp.stderrHead());
  } finally {
    sp.killGroup();
  }
  return sp;
}

// ---- 6d.C01 -------------------------------------------------------------------------------------------------------

const FAKE_HOST: HostFacts = {
  pid: 4242,
  pidNamespace: "pid:[4026531836]",
  pin: "a".repeat(64),
  integrity: "b".repeat(64),
  node: "/opt/hostnode/bin/node",
  root: "/srv/pkg",
  entry: "/srv/pkg/src/node/process/child.ts",
  code: "src",
  packageFiles: ["/srv/pkg/gen/integrity.js", "/srv/pkg/package.json", "/srv/pkg/src/a.ts"],
  userNamespace: false,
};

type Call = { file: string; args: readonly string[]; options?: { env?: object; stdio?: unknown } };

// Above Linux's largest pid_max, so a signal to it finds nothing.
function interceptSpawn(): { calls: Call[]; restore(): void } {
  const calls: Call[] = [];
  const m = mock.method(cp, "spawn", (file: string, args: string[], options: Call["options"]) => {
    calls.push({ file, args, ...(options === undefined ? {} : { options }) });
    return Object.assign(new EventEmitter(), {
      pid: 4_194_305,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdio: [],
    });
  });
  syncBuiltinESMExports();
  return {
    calls,
    restore() {
      m.mock.restore();
      syncBuiltinESMExports();
    },
  };
}

test(
  "6d.C01 pure: an operator's prefix ends in env -i, the paths stand under root, and shellInputOf agrees with the child's argv",
  UNGATED,
  async () => {
    const { spawnChild, shellInputOf } = await loadSpawn();
    for (const paths of [{ node: "/in/node", root: "/in/runner" }, {}]) {
      const node = paths.node ?? FAKE_HOST.node;
      const root = paths.root ?? FAKE_HOST.root;
      const launcher = await operator(
        { argv: ["/opt/in/wrap", "--as={id}", "{id}"], ...paths },
        FAKE_HOST,
      );
      assert.equal(launcher.node, node);
      assert.equal(launcher.root, root);
      const spec = specOf(launcher, FAKE_HOST);
      const input: ShellInput = {
        mode: "skip",
        dataBytes: CANARY_DATA,
        hostPid: FAKE_HOST.pid,
        hostPidNamespace: FAKE_HOST.pidNamespace,
        node,
        root,
        packageFiles: FAKE_HOST.packageFiles.map((f) => insidePath(f, FAKE_HOST.root, root)),
      };
      assert.deepEqual(plain(shellInputOf(spec)), plain(input));
      const i = interceptSpawn();
      try {
        const sp = spawnChild(spec);
        assert.equal(i.calls.length, 1, "the intercept fired");
        const child = childArgv({
          node,
          root,
          entry: insidePath(FAKE_HOST.entry, FAKE_HOST.root, root),
          id: sp.id,
        });
        assert.deepEqual(sp.argv, child);
        const c = i.calls[0] as Call;
        const prefix = ["/opt/in/wrap", "--as=" + sp.id, sp.id, "/usr/bin/env", "-i"];
        assert.deepEqual(
          [c.file, ...c.args],
          [...spawnArgv(prefix, limitShell(), shellArgs(input), child)],
        );
      } finally {
        i.restore();
      }
    }
  },
);

// ---- 6d.C02 -------------------------------------------------------------------------------------------------------

test(
  "6d.C02 B2, 1 process: {id} is replaced in every argv word it stands in, by the child's --restact-id",
  UNGATED,
  async () => {
    const host = await hostFacts();
    const dump = join(scratch, "argv");
    const wrap = script("dump.sh", 'out=$1\nshift\nprintf \'%s\\0\' "$@" >"$out"\n');
    const words = ["{id}-first", "mid-{id}-dle", "twice-{id}{id}", "{ID} {id }", "last={id}"];
    const sp = await ran(specOf(await operator({ argv: [wrap, dump, ...words] }, host), host));
    const got = readFileSync(dump, "utf8").split("\0").slice(0, -1);
    const id = sp.id;
    assert.deepEqual(got.slice(0, words.length), [
      id + "-first",
      "mid-" + id + "-dle",
      "twice-" + id + id,
      "{ID} {id }",
      "last=" + id,
    ]);
    assert.ok(got.includes("--restact-id=" + id), "the child's own id is the one replaced");
  },
);

// ---- 6d.C03 -------------------------------------------------------------------------------------------------------

// The fixture is not executable in the tree, and an operator's first word has to be.
const PRINT_ENV = script(
  "print-env.sh",
  readFileSync(new URL("./fixtures/process/launchers/print-env.sh", import.meta.url), "utf8")
    .split("\n")
    .slice(1)
    .join("\n"),
);
const POLLUTED = "RESTACT_OPERATOR_POLLUTED";

// The names the stand-in's own shell adds to an empty environment.
function shellOwnNames(): Set<string> {
  // Under coverage Node adds NODE_V8_COVERAGE to an empty env by itself; the undefined key keeps it out of the baseline.
  const env = { NODE_V8_COVERAGE: undefined };
  const r = spawnSync(PRINT_ENV, [], { env, encoding: "utf8", timeout: 10_000 });
  assert.equal(r.status, 0, r.stderr);
  return new Set(r.stderr.split("\n").filter((n) => n !== ""));
}

// A name on Object.prototype and a coverage directory in the host, taken off again right after the spawn.
function polluted(): () => void {
  const before = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = mkdtempSync(join(scratch, "cov-"));
  (Object.prototype as unknown as Record<string, unknown>)[POLLUTED] = "1";
  return () => {
    delete (Object.prototype as unknown as Record<string, unknown>)[POLLUTED];
    if (before === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = before;
  };
}

const namesSeen = (sp: Spawned): string[] =>
  sp
    .stderrHead()
    .split("\n")
    .filter((n) => n !== "");

test(
  "6d.C03 B2: the launcher sees the names of env and no other, whatever Object.prototype and the host hold",
  UNGATED,
  async () => {
    const host = await hostFacts();
    const own = shellOwnNames();
    const cases: Record<string, string>[] = [
      { WRAP_A: "1", WRAP_B: "" },
      { NODE_V8_COVERAGE: scratch },
      {},
    ];
    for (const env of cases) {
      const launcher = await operator({ argv: [PRINT_ENV], env }, host);
      const sp = await ran(specOf(launcher, host), polluted);
      const seen = namesSeen(sp).filter((n) => !own.has(n));
      assert.deepEqual(seen.sort(), Object.keys(env).sort(), show(env));
    }
  },
);

test(
  "6d.C03 B2: with no launcher too, a name on Object.prototype does not reach the spawned process",
  UNGATED,
  async () => {
    const host = await hostFacts();
    const real = (await loadLaunchers()).launcherFor(
      checkProcessOptions({ uncontained: true }),
      host,
      [],
    );
    const sp = await ran(specOf({ ...real, prefix: [PRINT_ENV] }, host), polluted);
    assert.equal(namesSeen(sp).includes(POLLUTED), false, namesSeen(sp).join(","));
  },
);

// ---- 6d.C04 -------------------------------------------------------------------------------------------------------

// The stand-in keeps the words the host put before the shell, swaps the shell and its script for a probe of its own
// starting environment, and adds what a wrapper or its image could export: shell settings and an exported function.
const HOSTILE = [
  "out=$1",
  "shell=$2",
  "shift 2",
  "pre=",
  'if [ "$1" = /usr/bin/env ]; then pre=env; fi',
  'probe=\'cat "/proc/$$/environ" >"$0"; : >"$0.ran"\'',
  'if [ -n "$pre" ]; then set -- "$1" "$2" "$shell" -c "$probe" "$out"; else set -- "$shell" -c "$probe" "$out"; fi',
  "exec /usr/bin/env FUNCNEST=1 BASHOPTS=failglob 'BASH_FUNC_test%%=() { :; }' \"$@\"",
  "",
].join("\n");

for (const shell of ["/bin/sh", "/bin/bash"]) {
  test(
    "6d.C04 B2, 1 process: the shell's starting environment is empty whatever the launcher exports, under " +
      shell,
    UNGATED,
    async () => {
      const host = await hostFacts();
      const out = join(scratch, "environ-" + shell.split("/").at(-1));
      const wrap = script("hostile-" + shell.split("/").at(-1) + ".sh", HOSTILE);
      await ran(specOf(await operator({ argv: [wrap, out, shell] }, host), host));
      readFileSync(out + ".ran");
      assert.deepEqual(readFileSync(out, "utf8").split("\0").slice(0, -1), []);
    },
  );
}

// ---- 6d.C05 -------------------------------------------------------------------------------------------------------

test(
  "6d.C05 B2, no child: a first word of argv or end that is absent or cannot be run is launcher-absent, and nothing is spawned",
  UNGATED,
  async () => {
    const host = await hostFacts();
    const { prove } = await loadProof();
    const dir = join(scratch, "a-directory");
    mkdirSync(dir);
    const plainFile = join(scratch, "not-executable");
    writeFileSync(plainFile, "#!/bin/sh\n", { mode: 0o644 });
    const rows: [string, string][] = [
      ["/dev/null", "not a regular file"],
      [dir, "not a regular file"],
      [join(scratch, "absent"), "absent"],
      [plainFile, "not executable"],
    ];
    const i = interceptSpawn();
    try {
      // The control: the intercept sees a spawn of spawn.ts, so a count that stays at 1 means the proof made none.
      const good = await operator({ argv: ["/bin/true"] }, host);
      (await loadSpawn()).spawnChild(specOf(good, host));
      assert.equal(i.calls.length, 1, "the intercept fired");
      for (const member of ["argv", "end"] as const) {
        for (const [path, found] of rows) {
          const what = "launcher." + member + " " + path;
          const launcher = await operator(
            member === "argv" ? { argv: [path] } : { argv: ["/bin/true"], end: [path, "{id}"] },
            host,
          );
          const err = await prove({
            memoryLimitBytes: 1024 * 1024 * 1024,
            size: 2,
            maxProcesses: 9,
            maxQueuedBytes: 256 * 1024 * 1024,
            reach: "test",
            launcher,
          }).then(
            () => assert.fail(what + ": the proof passed"),
            (e: unknown) => e,
          );
          assert.ok(err instanceof ProcessPoolRefusedError, what + ": " + String(err));
          const hit = err.refusals.filter((r) => r.code === "launcher-absent");
          assert.equal(hit.length, 1, what + ": " + err.message);
          const cause = refusalText(hit[0] as (typeof hit)[number]).split("\n")[1];
          assert.equal(
            cause,
            "Cause: `launcher." + member + '` starts with "' + path + '", which is ' + found + ".",
          );
          assert.equal(i.calls.length, 1, what + ": nothing is spawned");
        }
      }
    } finally {
      i.restore();
    }
  },
);

test("6d.C05 B2, no child: a program the host cannot read is host-file-unreadable", {
  ...UNGATED,
  skip: LINUX || (process.getuid?.() === 0 ? "root reads every directory" : false),
}, async () => {
  const host = await hostFacts();
  const { prove } = await loadProof();
  const closed = join(scratch, "closed");
  mkdirSync(closed);
  const path = join(closed, "wrap");
  writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
  const launcher = await operator({ argv: [path] }, host);
  chmodSync(closed, 0o000);
  const i = interceptSpawn();
  try {
    const err = await prove({
      memoryLimitBytes: 1024 * 1024 * 1024,
      size: 2,
      maxProcesses: 9,
      maxQueuedBytes: 256 * 1024 * 1024,
      reach: "test",
      launcher,
    }).then(
      () => assert.fail("the proof passed"),
      (e: unknown) => e,
    );
    assert.ok(err instanceof ProcessPoolRefusedError, String(err));
    const hit = err.refusals.find((r) => r.code === "host-file-unreadable");
    assert.ok(hit, err.message);
    assert.ok(refusalText(hit).includes(path), refusalText(hit));
    assert.deepEqual(i.calls, []);
  } finally {
    i.restore();
    chmodSync(closed, 0o755);
  }
});

// ---- 6d.C07 -------------------------------------------------------------------------------------------------------

test(
  "6d.C07 pure: launcherFor takes no member of an operator's launcher from Object.prototype",
  UNGATED,
  async () => {
    const { launcherFor } = await loadLaunchers();
    // Built and read while polluted: an inherited member is gone again once the name is taken off.
    const build = (): unknown => {
      const checked = checkProcessOptions({
        launcher: { argv: ["/usr/bin/wrap"] },
        trustedLauncher: true,
      });
      const l = launcherFor(checked, FAKE_HOST, []);
      assert.equal(l.preset?.k, "operator");
      const p = l.preset as { end?: unknown; env: object };
      return { node: l.node, root: l.root, end: p.end, env: Object.keys(p.env) };
    };
    const seen = pollutedName("node", "/polluted/node", () =>
      pollutedName("root", "/polluted/root", () =>
        pollutedName("end", ["/polluted/end", "{id}"], () =>
          pollutedName("env", { POLLUTED: "1" }, build),
        ),
      ),
    );
    assert.deepEqual(seen, { node: FAKE_HOST.node, root: FAKE_HOST.root, end: undefined, env: [] });
  },
);

// The proof of a launcher whose programs are refused before anything is spawned.
const PROOF = {
  memoryLimitBytes: 1024 * 1024 * 1024,
  size: 2,
  maxProcesses: 9,
  maxQueuedBytes: 256 * 1024 * 1024,
  reach: "test",
} as const;

test(
  "6d.C07 B2, no child: with no end of its own, the proof reads no end from Object.prototype",
  UNGATED,
  async () => {
    const host = await hostFacts();
    const { prove } = await loadProof();
    const path = join(scratch, "absent-argv");
    const launcher = await operator({ argv: [path] }, host);
    const reads: string[] = [];
    const io = {
      readProgram: (p: string) => {
        reads.push(p);
        return readBinaryKind({ path: p, stat: statSync, access: accessSync });
      },
    };
    const i = interceptSpawn();
    try {
      await pollutedAsync("end", ["/polluted/end", "{id}"], () =>
        assert.rejects(prove({ ...PROOF, launcher, io }), ProcessPoolRefusedError),
      );
      assert.deepEqual(reads, [path], "the reader fired, for argv alone");
      assert.deepEqual(i.calls, []);
    } finally {
      i.restore();
    }
  },
);

// ---- 6d.C08 -------------------------------------------------------------------------------------------------------

test("6d.C08 B2, no child: one unreadable program named by argv and end is refused once", {
  ...UNGATED,
  skip: LINUX || (process.getuid?.() === 0 ? "root reads every directory" : false),
}, async () => {
  const host = await hostFacts();
  const { prove } = await loadProof();
  const closed = join(scratch, "closed-twice");
  mkdirSync(closed);
  const path = join(closed, "wrap");
  writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
  const launcher = await operator({ argv: [path], end: [path, "{id}"] }, host);
  chmodSync(closed, 0o000);
  const i = interceptSpawn();
  try {
    const err = await prove({ ...PROOF, launcher }).then(
      () => assert.fail("the proof passed"),
      (e: unknown) => e,
    );
    assert.ok(err instanceof ProcessPoolRefusedError, String(err));
    const hit = err.refusals.filter((r) => r.code === "host-file-unreadable");
    assert.equal(hit.length, 1, err.message);
    assert.ok(refusalText(hit[0] as (typeof hit)[number]).includes(path), err.message);
    assert.deepEqual(i.calls, []);
  } finally {
    i.restore();
    chmodSync(closed, 0o755);
  }
});

// ---- 6d.C09, C10: a preset's static checks read no kind from a prototype -------------------------------------------

// What would turn a preset's statics into an operator's: the kind, and a program that passes.
const asOperator = <T>(f: () => Promise<T>): Promise<T> =>
  pollutedAsync("k", "operator", () =>
    pollutedAsync("argv", { path: "/usr/bin/wrap", binary: ok("executable") }, f),
  );

const refusedCodes = (err: unknown): string[] =>
  err instanceof ProcessPoolRefusedError ? err.refusals.map((r) => r.code) : [String(err)];

const LAYOUT = [
  { path: "/usr/bin", kind: "dir" },
  { path: "/usr/lib", kind: "dir" },
  { path: "/usr/lib64", kind: { link: "lib" } },
  { path: "/bin", kind: { link: "usr/bin" } },
  { path: "/lib", kind: { link: "usr/lib" } },
  { path: "/lib64", kind: { link: "usr/lib" } },
] as const;

test(
  "6d.C09 B2, no child: a set-uid bwrap is bwrap-setuid and nothing is spawned, with k and argv on Object.prototype as without",
  UNGATED,
  async () => {
    const host = await hostFacts();
    const { prove } = await loadProof();
    const launcher = (await loadLaunchers()).launcherFor(checkProcessOptions({}), host, LAYOUT);
    let binaryReads = 0;
    const io = {
      readStatic: () => healthyReadings(),
      readBwrapBinary: () => {
        binaryReads += 1;
        return { k: "ok", v: "set-uid", mode: 0o4755 } as const;
      },
      probeBubblewrap: () => assert.fail("a set-uid bwrap was probed"),
    };
    const stub = stubSpawn({ log: [] });
    const kills = spyKills(() => false);
    const run = async () => {
      const err = await prove({ ...PROOF, launcher, io }).then(
        () => undefined,
        (e: unknown) => e,
      );
      // The control spawn below is the first; a proof adds none.
      return { codes: refusedCodes(err), spawned: stub.calls.length - 1 };
    };
    try {
      const good = await operator({ argv: ["/bin/true"] }, host);
      (await loadSpawn()).spawnChild(specOf(good, host));
      assert.equal(stub.calls.length, 1, "the intercept fired");
      const want = { codes: ["bwrap-setuid"], spawned: 0 };
      assert.deepEqual(await run(), want, "the control: a clean Object.prototype");
      assert.deepEqual(await asOperator(run), want);
      assert.equal(binaryReads, 2, "the stubbed reading of bwrap fired");
    } finally {
      kills.restore();
      stub.restore();
    }
  },
);

test(
  "6d.C10 pure: a setpriv that is not executable is setpriv-absent and nothing starts, whatever names Object.prototype holds",
  UNGATED,
  async () => {
    const reads: [string, string | undefined][] = [];
    const run = async () => {
      const d = await driveProve({ binary: ok("not-executable"), setprivReads: reads });
      return {
        codes: refusedCodes(d.err),
        spawned: d.calls.length,
        started: d.startOptions.length,
      };
    };
    const real = await driveProve();
    assert.ok(real.calls.length > 0, "the intercept fired: a good setpriv reaches a spawn");
    const want = { codes: ["setpriv-absent"], spawned: 0, started: 0 };
    assert.deepEqual(await run(), want, "the control: a clean Object.prototype");
    assert.deepEqual(
      {
        "k and argv": await asOperator(run),
        chain: await pollutedAsync("chain", ok(SETPRIV_CHAIN_OK), run),
        probe: await pollutedAsync("probe", { ok: true, version: "polluted" }, run),
      },
      { "k and argv": want, chain: want, probe: want },
    );
    assert.equal(reads.length, 4, "the stubbed reading of setpriv fired in every run");
  },
);

// ---- 6d.C11 to C13: guards -----------------------------------------------------------------------------------------

test("6d.C11 B2, no child: argv and end that name different unreadable programs are refused once each", {
  ...UNGATED,
  skip: LINUX || (process.getuid?.() === 0 ? "root reads every directory" : false),
}, async () => {
  const host = await hostFacts();
  const { prove } = await loadProof();
  const dirs = ["closed-argv", "closed-end"].map((n) => join(scratch, n));
  const paths = dirs.map((dir) => {
    mkdirSync(dir);
    const path = join(dir, "wrap");
    writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
    return path;
  });
  const [argv, end] = paths as [string, string];
  const launcher = await operator({ argv: [argv], end: [end, "{id}"] }, host);
  for (const dir of dirs) chmodSync(dir, 0o000);
  const i = interceptSpawn();
  try {
    const err = await prove({ ...PROOF, launcher }).then(
      () => assert.fail("the proof passed"),
      (e: unknown) => e,
    );
    assert.ok(err instanceof ProcessPoolRefusedError, String(err));
    const hit = err.refusals.filter((r) => r.code === "host-file-unreadable");
    assert.equal(hit.length, 2, err.message);
    const texts = hit.map((r) => refusalText(r)).join("\n");
    for (const path of paths) assert.ok(texts.includes(path), texts);
    assert.deepEqual(i.calls, []);
  } finally {
    i.restore();
    for (const dir of dirs) chmodSync(dir, 0o755);
  }
});

test(
  "6d.C12 pure: with no launcher, a preset on Object.prototype changes nothing of the spawn",
  UNGATED,
  async () => {
    const { launcherFor } = await loadLaunchers();
    const { spawnChild } = await loadSpawn();
    const i = interceptSpawn();
    try {
      const spawned = (): unknown => {
        const l = launcherFor(checkProcessOptions({ uncontained: true }), FAKE_HOST, []);
        const sp = spawnChild(specOf(l, FAKE_HOST));
        const c = i.calls.at(-1) as Call;
        return plain({
          argv: [c.file, ...c.args].map((w) => w.replaceAll(sp.id, "ID")),
          env: Object.keys(c.options?.env ?? {}),
          stdio: c.options?.stdio,
        });
      };
      const want = spawned();
      for (const preset of [
        { k: "operator", env: { POLLUTED: "1" } },
        { k: "bubblewrap", statusFd: 4, layout: [] },
      ]) {
        assert.deepEqual(pollutedName("preset", preset, spawned), want, preset.k);
      }
      assert.equal(i.calls.length, 3, "the intercept fired");
    } finally {
      i.restore();
    }
  },
);

test("6d.C13 pure: the checked options take no member from Object.prototype", () => {
  const members: [string, unknown][] = [
    ["end", ["/polluted/end", "{id}"]],
    ["env", { POLLUTED: "1" }],
    ["node", "/polluted/node"],
    ["root", "/polluted/root"],
    ["uidBase", 4242],
    ["taskLimit", 7],
    ["maxTicks", 7],
    ["launcher", { argv: ["/polluted/wrap"] }],
  ];
  const names = members.map(([n]) => n);
  // Every member above that the object does not have of its own.
  const inherited = (o: object): string[] =>
    names.filter((n) => !Object.hasOwn(o, n) && (o as Record<string, unknown>)[n] !== undefined);
  const read = (): unknown => {
    const op = checkProcessOptions({
      launcher: { argv: ["/usr/bin/wrap"] },
      trustedLauncher: true,
    });
    const bare = checkProcessOptions({ uncontained: true });
    const w = op.wrapper as { k: string; launcher: object };
    assert.equal(w.k, "operator");
    return {
      operator: inherited(op),
      wrapper: inherited(bare.wrapper),
      launcher: inherited(w.launcher),
      bare: bare.wrapper.k,
    };
  };
  let run = read;
  for (const [name, value] of members.slice(0, -1)) {
    const inner = run;
    run = () => pollutedName(name, value, inner);
  }
  assert.deepEqual(run(), { operator: [], wrapper: [], launcher: [], bare: "none" });
});
