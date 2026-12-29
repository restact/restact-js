// B2 tests of the process child's job mode (ADR 0024 sections 2 and 3, slice 7, task 4 / 7d; ADR 0002's hash check, ADR 0042 R10).
// Each test starts the real child entry through the real limit shell with no wrapper in skip mode ("uncontained", test
// code only), speaks the host side of the job protocol over createHostChannel, and ends the child in finally by a group
// SIGKILL. The names are the plan's: the 7d tests are pure or B2; 7d.L01 is the bubblewrap test.
//
// Bounds, by construction:
//  - At most 1 child alive at once (the plan allows 2): every test starts its children one after another and ends each
//    before the next. A child is the shell, then Node; the runner it builds is about 100 MiB under the shell's RLIMIT_DATA
//    (1 GiB, the default memoryLimitBytes; 1,152 MiB for 7d.22) and --max-old-space-size=128. No test grows memory beyond
//    a 12 MiB verb string, except 7d.22 (B3): its component holds up to 65 MiB, under the 96 MiB the clamp allows at
//    1,152 MiB, and the runner up to about four times that.
//  - Verbs return at once, except 7d.18's loop, which ends by itself. A call has a 20 s deadline; a test has a 60 s
//    timeout.
//  - Files only in a mkdtemp directory under the OS temp directory (7d.07's package copy), removed in after().
//  - 7d.22 is skipped unless RESTACT_PROOF_LIVE=1; CI sets it. On a development machine, from packages/runner:
//    RESTACT_PROOF_LIVE=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemoryMax=2G -p MemorySwapMax=0 -p RuntimeMaxSec=120 timeout -k 10 90 node --test --test-name-pattern='^7d\.22 ' test/process-child-job.test.ts
//  - 7d.L01 starts the real bubblewrap and is skipped unless RESTACT_BWRAP=1; it starts 1 sandbox at a time.
//
// Each test speaks the host side of the job protocol, so a child that runs no job, runs two, or answers a frame it must
// refuse fails here by its exit status or its missing done frame.
import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Reply } from "../src/dispatch.ts";
import type { HostFacts } from "../src/node/process/host.ts";
import type { Launcher } from "../src/node/process/launchers.ts";
import type { Spawned, SpawnSpec } from "../src/node/process/spawn.ts";
import { createHostChannel, type HostChannel, type NotStarted } from "../src/process/channel.ts";
import {
  type ChildMessage,
  encodeResult,
  OVER_CAP_TEXT,
  type WireJob,
} from "../src/process/frames.ts";
import { checkProcessOptions, wasmClamp } from "../src/process/options.ts";
import { childArgv, type Precompile, parseChildArgs } from "../src/process/shell.ts";
import { ensureGen, GEN, importClosure, PKG } from "./helpers.ts";
import { makePool } from "./pool-helpers.ts";
import { layoutOf, needBwrap, WSKIP } from "./process-bwrap-helpers.ts";
import { plain } from "./process-helpers.ts";
import { hostFacts, LINUX, sleep } from "./process-proof-helpers.ts";
import { fixture, type WasmRunner, wasmVerbsOf } from "./wasm-contract.ts";

const OPTS = { skip: LINUX, timeout: 60_000 };
const DATA = 1_073_741_824; // memoryLimitBytes' default
const B3_DATA = 1_207_959_552; // 1,152 MiB: the least limit here whose clamp holds 7d.22's 80 MiB
const CALL_MS = 20_000;
const HELLO_MS = 10_000;
const MiB = 1024 * 1024;
const WASM_CAP = 2 * MiB; // wasmVerbs.maxComponentBytes
const WASM_MEM = 32 * MiB;
const FUEL = 100_000_000;
const ECHO = "function invoke(input) { return input; }";
const text = (b: unknown) => new TextDecoder().decode(b as Uint8Array);
const bytes = (...xs: number[]) => new Uint8Array(xs);

type Session = {
  spawned: Spawned;
  channel: HostChannel;
  ready: boolean;
  notStarted: NotStarted | undefined;
  breach: string | undefined;
  messages: ChildMessage[];
  taken: number;
  calls: { id: number; iface: string; fn: string; args: unknown[] }[];
  stdoutBytes: number;
  exit: { code: number | null; signal: string | null } | undefined;
};

let facts: HostFacts | undefined;
async function host(): Promise<HostFacts> {
  facts ??= await hostFacts();
  return facts;
}

// Spawns one child with the given precompile and pumps its stdout through the host channel.
async function begin(
  o: {
    precompile?: Precompile;
    host?: HostFacts;
    launcher?: Launcher;
    taskLimit?: number;
    dataBytes?: number;
  } = {},
): Promise<Session> {
  const h = o.host ?? (await host());
  const { spawnChild } = await import("../src/node/process/spawn.ts");
  const spec: SpawnSpec = {
    launcher: o.launcher ?? { prefix: [], node: h.node, root: h.root },
    host: h,
    mode: "skip",
    dataBytes: o.dataBytes ?? DATA,
    ...(o.taskLimit === undefined ? {} : { taskLimit: o.taskLimit }),
    extraDescriptor: false,
    precompile: o.precompile ?? "none",
  };
  const spawned = spawnChild(spec);
  const s: Session = {
    spawned,
    channel: createHostChannel({ pin: h.pin, integrity: h.integrity }),
    ready: false,
    notStarted: undefined,
    breach: undefined,
    messages: [],
    taken: 0,
    calls: [],
    stdoutBytes: 0,
    exit: undefined,
  };
  spawned.onStdout((chunk: Uint8Array) => {
    s.stdoutBytes += chunk.length;
    s.channel.push(chunk);
    for (;;) {
      const r = s.channel.next();
      if (r.k === "more") return;
      if (r.k === "ready") s.ready = true;
      else if (r.k === "message") s.messages.push(r.m);
      else if (r.k === "not-started") {
        s.notStarted = r.why;
        return;
      } else {
        s.breach = r.why;
        return;
      }
    }
  });
  void spawned.exited.then((x: { code: number | null; signal: string | null }) => {
    s.exit = x;
  });
  return s;
}

// The test's own end: the group kill, then a wait of at most 5 s for the exit.
async function reap(s: Session | undefined): Promise<void> {
  if (!s) return;
  s.spawned.killGroup();
  await Promise.race([s.spawned.exited.catch(() => undefined), sleep(5_000)]);
}

async function until<T>(f: () => T | undefined, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v !== undefined) return v;
    if (Date.now() > deadline) assert.fail(what + " did not happen within " + String(ms) + " ms");
    await sleep(5);
  }
}

const gone = (s: Session): string =>
  "the child exited with " +
  JSON.stringify(s.exit) +
  " and stderr " +
  JSON.stringify(s.spawned.stderrHead());

async function ready(s: Session): Promise<void> {
  await until(
    () => (s.ready || s.notStarted !== undefined || s.exit !== undefined ? true : undefined),
    HELLO_MS,
    "the hello",
  );
  assert.ok(s.ready, "the child reaches ready; " + (s.notStarted ?? "") + (s.exit ? gone(s) : ""));
}

function send(s: Session, job: WireJob): void {
  const e = s.channel.job(job);
  assert.ok(e.ok, "the job encodes");
  s.spawned.write(e.bytes);
}

// Takes the child's messages in order. A call is answered by `answer` (a Reply, or raw bytes to write as they are); the
// first done message ends it. Logs stay in s.messages for the test to read.
async function serve(
  s: Session,
  answer: (m: {
    id: number;
    iface: string;
    fn: string;
    args: unknown[];
  }) => Reply | Uint8Array = () => ({ k: "host" }),
  stopAtCall = false,
): Promise<Extract<ChildMessage, { t: "done" }> | undefined> {
  const deadline = Date.now() + CALL_MS + 10_000;
  for (;;) {
    while (s.taken < s.messages.length) {
      const m = s.messages[s.taken++] as ChildMessage;
      if (m.t === "done") return m;
      if (m.t === "bridge") {
        const call = { id: m.id, iface: m.iface, fn: m.fn, args: m.args };
        s.calls.push(call);
        const r = answer(call);
        if (r instanceof Uint8Array) s.spawned.write(r);
        else {
          const out = s.channel.reply(m.id, r);
          assert.equal(out.fellBack, null, "the test's reply encodes for " + m.iface + "." + m.fn);
          s.spawned.write(out.bytes);
        }
        if (stopAtCall) return undefined;
      }
    }
    assert.equal(s.breach, undefined, "no breach in the child's frames");
    if (s.exit) assert.fail("no done frame before " + gone(s));
    if (Date.now() > deadline) assert.fail("no done frame within " + String(CALL_MS) + " ms");
    await sleep(5);
  }
}

const runJob = (source: string, input = new Uint8Array(), o: Partial<WireJob> = {}): WireJob => ({
  kind: "run",
  source,
  input,
  http: false,
  log: false,
  ms: CALL_MS,
  ...o,
});
const compileJob = (component: Uint8Array): WireJob => ({
  kind: "validate",
  source: "",
  http: false,
  log: false,
  ms: CALL_MS,
  wasm: {
    op: "compile",
    cap: WASM_CAP,
    memoryCeiling: WASM_MEM,
    bytes: component,
    recompile: false,
  },
});
const wasmRunJob = (
  artifact: Uint8Array,
  sha: string,
  input = new Uint8Array(),
  memoryBytes = WASM_MEM,
): WireJob => ({
  kind: "run",
  source: "",
  input,
  http: false,
  log: false,
  ms: CALL_MS,
  wasm: {
    op: "run",
    cap: WASM_CAP,
    memoryCeiling: memoryBytes,
    bytes: artifact,
    recompile: false,
    call: { expectedSha256: sha, fuel: FUEL, memoryBytes },
  },
});

// One child, one job, the done message. The child is ended in finally.
async function oneJob(
  job: WireJob,
  answer?: Parameters<typeof serve>[1],
  o: Parameters<typeof begin>[0] = {},
): Promise<{ s: Session; done: Extract<ChildMessage, { t: "done" }> }> {
  let s: Session | undefined;
  try {
    s = await begin(o);
    await ready(s);
    send(s, job);
    const done = await serve(s, answer);
    assert.ok(done, "a done message");
    return { s, done };
  } finally {
    await reap(s);
  }
}

// ---- 7d.01 to 7d.04: the job over the bridge -----------------------------------------------------------------------

test(
  "7d.01 B2, 1 child: a JS run of the echo verb gives one done with the input, and nothing more is written",
  OPTS,
  async () => {
    let s: Session | undefined;
    try {
      s = await begin();
      await ready(s);
      send(s, runJob(ECHO, bytes(1, 2, 3)));
      const done = await serve(s);
      assert.deepEqual(plain(done?.outcome), { ok: true, value: bytes(1, 2, 3) });
      assert.deepEqual(s.calls, [], "the echo verb makes no import call");
      const written = s.stdoutBytes;
      await sleep(300);
      assert.equal(s.stdoutBytes, written, "the child writes nothing after done");
      assert.equal(s.messages.length, 1, "done is the only message");
    } finally {
      await reap(s);
    }
  },
);

test(
  "7d.02 B2, 1 child: an import is one call frame, and its result reaches the verb",
  OPTS,
  async () => {
    const { s, done } = await oneJob(
      runJob("function invoke(input) { return [obj.get('k')].join('|'); }"),
      () => ({ k: "ok", v: { tag: "text", val: "ok" } }),
    );
    assert.equal(s.calls.length, 1);
    const c = s.calls[0];
    assert.deepEqual(plain({ iface: c?.iface, fn: c?.fn, args: c?.args }), {
      iface: "object",
      fn: "get",
      args: ["k"],
    });
    const o = plain(done.outcome) as { ok: boolean; value: Uint8Array };
    assert.equal(o.ok, true);
    assert.equal(text(o.value), "ok");
  },
);

test(
  "7d.02 B2, 1 child: a result with another id ends the child with exit 8 and writes no further byte",
  OPTS,
  async () => {
    let s: Session | undefined;
    try {
      s = await begin();
      await ready(s);
      send(s, runJob("function invoke(input) { return [obj.get('k')].join('|'); }"));
      // The answer carries the id after the call's: a desynchronised host must not be believed.
      const wrong = (m: { id: number }) =>
        encodeResult(m.id + 1, { k: "ok", v: { tag: "text", val: "x" } }, "object", "get").bytes;
      await serve(s, wrong, true);
      const afterCall = s.stdoutBytes;
      const exit = await until(() => s?.exit, 10_000, "the child's exit");
      assert.equal(exit.code, 8, "a result for another id ends the child at once");
      assert.equal(s.stdoutBytes, afterCall, "no byte is written after the call frame");
      assert.equal(
        s.messages.some((m) => m.t === "done"),
        false,
        "no done frame",
      );
    } finally {
      await reap(s);
    }
  },
);

test("7d.03 B2, 1 child: a log line is sent raw, with the byte 0x07 unescaped", OPTS, async () => {
  const { s } = await oneJob(
    runJob("function invoke(input) { log('a\\x07b'); return input; }", new Uint8Array(), {
      log: true,
    }),
  );
  const logs = s.messages.filter((m) => m.t === "log");
  assert.equal(logs.length, 1);
  const e = (logs[0] as { e: { stream: string; line: string } }).e;
  assert.equal(e.stream, "log");
  assert.equal(e.line, "a\x07b", "the host escapes a line once; the child does not");
});

test(
  "7d.04 B2, 1 child: a compose input over 12,582,912 bytes is cut to 12,582,913 before the frame is written",
  OPTS,
  async () => {
    const { s, done } = await oneJob(
      runJob("function invoke(input) { return compose('v', 'x'.repeat(12582920)); }"),
      () => ({ k: "ok", v: bytes(7) }),
    );
    assert.equal(s.calls.length, 1);
    const c = s.calls[0];
    assert.equal(c?.iface, "compose");
    assert.equal(c?.fn, "invoke");
    assert.equal(c?.args[0], "v");
    const cut = c?.args[1] as Uint8Array | undefined;
    assert.equal(cut?.length, 12_582_913);
    assert.deepEqual(plain(done.outcome), { ok: true, value: bytes(7) });
  },
);

// ---- 7d.05, 7d.06: wasm jobs ------------------------------------------------------------------------------------------

// The thread pool's verbs are the reference: the child's envelope and outcome must equal theirs.
async function reference<T>(f: (v: ReturnType<typeof wasmVerbsOf>) => Promise<T>): Promise<T> {
  const pool = (await makePool({ size: 1 })) as unknown as WasmRunner;
  try {
    return await f(wasmVerbsOf(pool));
  } finally {
    await pool.close();
  }
}

type Env = { artifactSha256: string; imports: string[]; functions: string[]; artifact: Uint8Array };
let compiled: Promise<Env> | undefined;
// 7d.05's child compiles identity.wasm once; 7d.06 reuses its artifact.
function childCompile(): Promise<Env> {
  compiled ??= (async () => {
    const { done } = await oneJob(compileJob(fixture("identity")));
    const o = plain(done.outcome) as { ok: boolean; value: Env };
    assert.equal(o.ok, true, "the compile job is ok: " + JSON.stringify(o));
    return o.value;
  })();
  return compiled;
}

test(
  "7d.05 B2, 1 child: a compile job gives the envelope the pool's compile gives",
  OPTS,
  async () => {
    const env = await childCompile();
    assert.match(env.artifactSha256, /^[0-9a-f]{64}$/);
    const ref = await reference((v) => v.compile(fixture("identity"), { recompile: false }));
    assert.ok(ref.ok, "the reference compile is ok");
    assert.deepEqual(plain(env), plain(ref.value));
  },
);

test(
  "7d.06 B2, 1 child: a run job on 7d.05's artifact gives the outcome the pool's invoke gives",
  OPTS,
  async () => {
    const env = await childCompile();
    const { s, done } = await oneJob(wasmRunJob(env.artifact, env.artifactSha256), () => ({
      k: "ok",
      v: "bob",
    }));
    assert.deepEqual(
      s.calls.map((c) => ({ iface: c.iface, fn: c.fn, args: plain(c.args) })),
      [{ iface: "identity", fn: "subject", args: [] }],
    );
    const ref = await reference((v) =>
      v.invoke(env.artifact, new Uint8Array(), {
        expectedSha256: env.artifactSha256,
        fuel: FUEL,
        memoryBytes: WASM_MEM,
        deadlineMs: CALL_MS,
        imports: { identity: { subject: () => "bob" } },
      }),
    );
    assert.ok(ref.ok, "the reference run is ok");
    assert.deepEqual(plain(done.outcome), plain(ref));
  },
);

// ---- 7d.07: the child's own hash check ---------------------------------------------------------------------------------

// A copy of the package (src, gen, package.json: all the child loads) with one byte of the runner's core module flipped.
// gen/ is read, never written: the flip is in the copy. The host facts name the copy's root, entry, pin and digest, so the
// hello matches and only the module's hash differs from gen/integrity.js.
const scratch = mkdtempSync(join(realpathSync(tmpdir()), "restact-child-job-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

async function flippedCopy(): Promise<HostFacts> {
  const real = await host();
  const root = join(scratch, "pkg");
  cpSync(join(PKG, "src"), join(root, "src"), { recursive: true });
  cpSync(ensureGen(), join(root, "gen"), { recursive: true });
  cpSync(join(PKG, "package.json"), join(root, "package.json"));
  const core = join(root, "gen", "js_runner.core.wasm");
  const b = readFileSync(core);
  const at = Math.floor(b.length / 2);
  b[at] = (b[at] as number) ^ 0x01;
  writeFileSync(core, b);
  assert.notEqual(GEN, join(root, "gen"));
  const g = (await import(pathToFileURL(join(root, "gen", "integrity.js")).href)) as {
    pin: string;
    integrityDigest: string;
  };
  return {
    ...real,
    root,
    entry: join(root, "src", "node", "process", "child.ts"),
    code: "src",
    packageFiles: [],
    pin: g.pin,
    integrity: g.integrityDigest,
  };
}

test(
  "7d.07 B2, 1 child: a flipped runner byte is an integrity failure at the job under precompile none, and no hello under js",
  OPTS,
  async () => {
    const h = await flippedCopy();
    // none: the hello arrives, and the job's outcome is the runner's integrity failure, never a result.
    let s: Session | undefined;
    try {
      s = await begin({ precompile: "none", host: h });
      await ready(s);
      send(s, runJob(ECHO, bytes(1)));
      const done = await serve(s);
      const o = plain(done?.outcome) as { ok: boolean; error?: { code: string; message: string } };
      assert.equal(o.ok, false, "a runner that failed its hash runs nothing");
      assert.equal(o.error?.code, "host-error");
      assert.match(o.error?.message ?? "", /integrity/);
    } finally {
      await reap(s);
    }
    // js: the runner is built before the hello, so the host reads the gen-hash start error and no hello.
    s = undefined;
    try {
      s = await begin({ precompile: "js", host: h });
      await until(
        () => (s?.notStarted !== undefined || s?.exit ? true : undefined),
        HELLO_MS,
        "the start error",
      );
      assert.equal(s.notStarted, "gen-hash");
      assert.equal(s.ready, false, "no hello");
    } finally {
      await reap(s);
    }
  },
);

// ---- 7d.08: precompile -----------------------------------------------------------------------------------------------

const PRECOMPILE: readonly Precompile[] = ["none", "js", "wasm-run", "compile"];
const ID = "0123456789abcdef0123456789abcdef";
// What node reports in process.argv for the arguments childArgv built, with the descriptor list the shell appends.
function processArgv(argv: readonly string[], entry: string): string[] {
  const at = argv.indexOf(entry);
  assert.ok(at > 0, "childArgv names the entry");
  return [argv[0] as string, entry, ...argv.slice(at + 1), "--restact-fds="];
}

test("7d.08 pure: parseChildArgs accepts the four precompile values", () => {
  const base = {
    node: "/usr/bin/node",
    root: "/srv/pkg",
    entry: "/srv/pkg/src/node/process/child.ts",
    id: ID,
  };
  for (const precompile of PRECOMPILE) {
    const argv = childArgv({ ...base, precompile });
    const parsed = parseChildArgs(processArgv(argv, base.entry));
    assert.equal(parsed?.precompile, precompile, "the child reads " + precompile);
  }
});

test("7d.08 pure: a hand-built list with precompile all is refused by parseChildArgs, and childArgv throws on it", () => {
  const entry = "/srv/pkg/src/node/process/child.ts";
  const list = (...mid: string[]) => [
    "/usr/bin/node",
    entry,
    "--restact-id=" + ID,
    ...mid,
    "--restact-fds=",
  ];
  assert.equal(parseChildArgs(list("--restact-precompile=all")), undefined);
  // A repeat or a swapped order is not the host's list either.
  assert.equal(
    parseChildArgs(list("--restact-precompile=js", "--restact-precompile=js")),
    undefined,
  );
  assert.equal(
    parseChildArgs([
      "/usr/bin/node",
      entry,
      "--restact-precompile=js",
      "--restact-id=" + ID,
      "--restact-fds=",
    ]),
    undefined,
  );
  assert.throws(() =>
    // @ts-expect-error "all" is not a Precompile: the host never builds a list that names it.
    childArgv({ node: "/usr/bin/node", root: "/srv/pkg", entry, id: ID, precompile: "all" }),
  );
});

test(
  "7d.08 B2, 1 child at a time: a child started with each precompile value answers a JS run",
  OPTS,
  async () => {
    for (const precompile of PRECOMPILE) {
      const { done } = await oneJob(runJob(ECHO, bytes(4, 5)), undefined, { precompile });
      assert.deepEqual(plain(done.outcome), { ok: true, value: bytes(4, 5) }, precompile);
    }
  },
);

// ---- 7d.09: one job ----------------------------------------------------------------------------------------------------

test("7d.09 B2, 1 child: after done, end of input gives exit 0", OPTS, async () => {
  let s: Session | undefined;
  try {
    s = await begin();
    await ready(s);
    send(s, runJob(ECHO, bytes(1)));
    await serve(s);
    s.spawned.closeStdin();
    const exit = await until(() => s?.exit, 10_000, "the child's exit");
    assert.equal(exit.code, 0);
    assert.equal(exit.signal, null);
  } finally {
    await reap(s);
  }
});

test(
  "7d.09 B2, 1 child: a second job frame after done ends the child with exit 8 and no byte",
  OPTS,
  async () => {
    let s: Session | undefined;
    try {
      s = await begin();
      await ready(s);
      send(s, runJob(ECHO, bytes(1)));
      await serve(s);
      const written = s.stdoutBytes;
      // A job after done: the child runs one job (ADR 0024 ruling 1), so a second frame is not a request it serves.
      send(s, runJob(ECHO, bytes(2)));
      const exit = await until(() => s?.exit, 10_000, "the child's exit");
      assert.equal(exit.code, 8);
      assert.equal(s.stdoutBytes, written, "nothing is written after done");
    } finally {
      await reap(s);
    }
  },
);

// ---- 7d.10: the closure ------------------------------------------------------------------------------------------------

test("7d.10 pure: the child's closure holds the runner and none of the refusal text, options, proof or spawn modules", () => {
  const files = importClosure("src/node/process/child.ts").files;
  // The exact list is 6a.C16's, in process-start.test.ts; this test names what must never be in it.
  for (const f of ["src/runner.ts", "src/load.ts", "src/frame.ts"]) {
    assert.ok(files.includes(f), f + " is in the child's closure");
  }
  for (const f of [
    "src/process/refusals.ts",
    "src/process/options.ts",
    "src/process/proof.ts",
    "src/node/process/spawn.ts",
    "src/node/process/proof.ts",
  ]) {
    assert.equal(files.includes(f), false, f + " is not in the child's closure");
  }
});

// ---- 7d.11: ids count up -----------------------------------------------------------------------------------------------

test("7d.11 B2, 1 child: the ids of a child's calls count up by one", OPTS, async () => {
  const { s } = await oneJob(
    runJob("function invoke(input) { return [obj.get('a'), obj.get('b')].join('|'); }"),
    () => ({ k: "ok", v: { tag: "text", val: "v" } }),
  );
  assert.equal(s.calls.length, 2);
  const first = s.calls[0]?.id as number;
  assert.ok(Number.isInteger(first) && first >= 1);
  assert.equal(s.calls[1]?.id, first + 1);
});

// ---- 7d.L01: bubblewrap ------------------------------------------------------------------------------------------------

test("7d.L01 bubblewrap, 1 sandbox at a time: a JS run and a compile of identity.wasm are ok under the preset's flags", {
  skip: WSKIP,
  timeout: 120_000,
}, async () => {
  needBwrap();
  const h = await host();
  const checked = checkProcessOptions({});
  const { launcherFor } = await import("../src/node/process/launchers.ts");
  const launcher = launcherFor(checked, h, await layoutOf());
  assert.ok(launcher.preset, "the default options give the bubblewrap preset");
  const o = { launcher, taskLimit: checked.taskLimit as number };
  const js = await oneJob(runJob(ECHO, bytes(9)), undefined, o);
  assert.deepEqual(plain(js.done.outcome), { ok: true, value: bytes(9) });
  const wasm = await oneJob(compileJob(fixture("identity")), undefined, o);
  const out = plain(wasm.done.outcome) as { ok: boolean; value: { artifactSha256: string } };
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.match(out.value.artifactSha256, /^[0-9a-f]{64}$/);
});

// ---- 7d.17 to 7d.21: stray frames, tick caps, wasm builds, end of input and threads -------------------------------------------------------------------

// Like serve, but a test that expects the child to end without a done frame reads the exit instead of failing on it.
// An answer of "close" closes the child's input.
async function drive(
  s: Session,
  answer: (m: {
    id: number;
    iface: string;
    fn: string;
    args: unknown[];
  }) => Reply | Uint8Array | "close",
): Promise<{ done?: Extract<ChildMessage, { t: "done" }>; exit?: Session["exit"] }> {
  const deadline = Date.now() + CALL_MS;
  for (;;) {
    while (s.taken < s.messages.length) {
      const m = s.messages[s.taken++] as ChildMessage;
      if (m.t === "done") return { done: m };
      if (m.t === "bridge") {
        const call = { id: m.id, iface: m.iface, fn: m.fn, args: m.args };
        s.calls.push(call);
        const r = answer(call);
        if (r === "close") s.spawned.closeStdin();
        else if (r instanceof Uint8Array) s.spawned.write(r);
        else s.spawned.write(s.channel.reply(m.id, r).bytes);
      }
    }
    if (s.exit) {
      await sleep(50); // the last chunk of stdout lands just after the exit
      if (s.taken >= s.messages.length) return { exit: s.exit };
      continue;
    }
    if (Date.now() > deadline) assert.fail("the child neither finished nor exited in time");
    await sleep(5);
  }
}

const GET = "function invoke(input) { return [obj.get('k')].join('|'); }";

test(
  "7d.17 B2, 1 child: a result and a second frame in one write end the child with exit 8 and no done",
  OPTS,
  async () => {
    let s: Session | undefined;
    try {
      s = await begin();
      await ready(s);
      send(s, runJob(GET));
      const r = await drive(s, (m) => {
        const a = encodeResult(
          m.id,
          { k: "ok", v: { tag: "text", val: "x" } },
          "object",
          "get",
        ).bytes;
        const b = encodeResult(
          m.id + 1,
          { k: "ok", v: { tag: "text", val: "y" } },
          "object",
          "get",
        ).bytes;
        const both = new Uint8Array(a.length + b.length);
        both.set(a);
        both.set(b, a.length);
        return both;
      });
      assert.equal(r.done, undefined, "a run that read bytes beyond its result gives no done");
      assert.equal(r.exit?.code, 8);
    } finally {
      await reap(s);
    }
  },
);

test(
  "7d.18 B2, 1 child at a time: maxTicks ends a loop cpu-budget under precompile none and js",
  OPTS,
  async () => {
    const loop =
      "function invoke(input) { let x = 0; for (let i = 0; i < 1000000; i++) { x += i; } return input; }";
    for (const precompile of ["none", "js"] as const) {
      // The loop is finite, so it keeps the usual call deadline: a cold runner's build counts against it. The warm runner
      // has no tick cap, so a job that sets one must not run on it.
      const capped = await oneJob(runJob(loop, new Uint8Array(), { maxTicks: 100 }), undefined, {
        precompile,
      });
      const o = plain(capped.done.outcome) as { ok: boolean; error?: { code: string } };
      assert.equal(o.error?.code, "cpu-budget", precompile + ": " + JSON.stringify(o));
      // The same verb with no cap finishes, so the cap above is what ended the first.
      const free = await oneJob(runJob(loop), undefined, {
        precompile,
      });
      const f = plain(free.done.outcome) as { ok: boolean };
      assert.equal(f.ok, true, precompile + " with no cap: " + JSON.stringify(f));
    }
  },
);

test(
  "7d.19 B2, 1 child at a time: a compile job and a run job give the same outcome under every precompile value",
  OPTS,
  async () => {
    const env = await childCompile();
    const call = (sha: string) => wasmRunJob(env.artifact, sha);
    const bob = () => ({ k: "ok", v: "bob" }) as const;
    for (const precompile of PRECOMPILE) {
      const c = await oneJob(compileJob(fixture("identity")), undefined, { precompile });
      assert.deepEqual(
        plain(c.done.outcome),
        { ok: true, value: plain(env) },
        "compile under " + precompile,
      );
      const r = await oneJob(call(env.artifactSha256), bob, { precompile });
      assert.deepEqual(
        plain(r.done.outcome),
        { ok: true, value: new TextEncoder().encode("bob") },
        "run under " + precompile,
      );
    }
  },
);

test(
  "7d.20 B2, 1 child: end of input while a call waits ends the child with exit 0 and no done",
  OPTS,
  async () => {
    let s: Session | undefined;
    try {
      s = await begin();
      await ready(s);
      send(s, runJob(GET));
      const r = await drive(s, () => "close");
      assert.equal(r.done, undefined);
      assert.equal(r.exit?.code, 0, "no one is left to answer the call");
    } finally {
      await reap(s);
    }
  },
);

// ---- 7d.21: no libuv thread ------------------------------------------------------------------------------------------

// crypto.subtle.digest starts libuv's four worker threads, and under the uid preset RLIMIT_NPROC counts threads (ADR 0042
// R10), so a child that hashes its modules before the hello must do it synchronously. Each thread's name is in /proc.
const threadNames = (pid: number): string[] =>
  readdirSync("/proc/" + String(pid) + "/task").map((t) =>
    readFileSync("/proc/" + String(pid) + "/task/" + t + "/comm", "utf8").trim(),
  );

test(
  "7d.21 B2, 1 child at a time: no libuv worker thread exists after the hello under any precompile value",
  OPTS,
  async () => {
    // The control: the reader sees libuv's workers once a digest has started them in this process.
    await crypto.subtle.digest("SHA-256", new Uint8Array(8));
    assert.ok(
      threadNames(process.pid).includes("libuv-worker"),
      "the reader finds libuv-worker threads",
    );
    for (const precompile of PRECOMPILE) {
      let s: Session | undefined;
      try {
        s = await begin({ precompile });
        await ready(s);
        const pid = s.spawned.pid;
        assert.match(
          readFileSync("/proc/" + String(pid) + "/cmdline", "utf8"),
          /child\.[tj]s/,
          "the pid is the child's",
        );
        const names = threadNames(pid);
        assert.ok(names.length > 0);
        assert.equal(names.includes("libuv-worker"), false, precompile + ": " + names.join(","));
      } finally {
        await reap(s);
      }
    }
  },
);

// ---- 7d.22: a call argument over the frame cap ---------------------------------------------------------------------------

const B3 =
  LINUX ||
  (process.env.RESTACT_PROOF_LIVE === "1"
    ? false
    : "set RESTACT_PROOF_LIVE=1 (B3: run it alone, by the scope line above)");

// Only a component can hold an argument this long: a script's heap is 24 MiB, and compose inputs and log lines are cut.
// Passing the memory cap is memory-limit too, so the message is compared, and 63 MiB runs under the same cap.
test("7d.22 B3, 1 child at a time: a component's call argument over 64 MiB ends the run memory-limit and is never sent", {
  skip: B3,
  timeout: 60_000,
}, async () => {
  const memory = wasmClamp(B3_DATA);
  const limit = { dataBytes: B3_DATA };
  assert.ok(memory >= 80 * MiB, "the clamp leaves room for the argument: " + String(memory));
  const compile = await oneJob(compileJob(fixture("byte-writer")), undefined, limit);
  const c = plain(compile.done.outcome) as { ok: boolean; value: Env };
  assert.equal(c.ok, true, "the compile job is ok: " + JSON.stringify(c));
  const write = (mib: number) =>
    oneJob(
      wasmRunJob(c.value.artifact, c.value.artifactSha256, bytes(mib), memory),
      () => ({ k: "ok", v: undefined }),
      limit,
    );

  const fits = await write(63);
  const [call] = fits.s.calls;
  assert.equal(fits.s.calls.length, 1);
  assert.ok(call);
  assert.equal(call.iface + "." + call.fn, "object.setBytes");
  assert.equal((call.args[1] as Uint8Array).length, 63 * MiB);
  assert.deepEqual(plain(fits.done.outcome), plain({ ok: true, value: bytes(63) }));

  const over = await write(65);
  assert.equal(over.s.calls.length, 0, "no call reached the host");
  const o = plain(over.done.outcome) as {
    ok: boolean;
    error?: { code: string; message: string };
  };
  assert.equal(o.ok, false);
  assert.equal(o.error?.code, "memory-limit", JSON.stringify(o));
  assert.equal(o.error?.message, OVER_CAP_TEXT);
});
