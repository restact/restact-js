// Pure tests of the process executor's start (ADR 0024 sections 2, 3, 8 and 9, slice 6a, task 6a.6): parseChildArgs,
// spawnArgv, the start classification of a child's exit, hello and stderr, the child's import closure and the host
// facts' reach. The numbers in the test names are the design note's (6a.C01 to 6a.C16). No process is spawned and no
// /proc file is read. src/process/start.ts is loaded inside each test, so a missing module fails that test and not the file.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createProofChannel } from "../src/process/channel.ts";
import { encodeHello, PROTOCOL_VERSION } from "../src/process/frames.ts";
import { REFUSAL_CODES, type Refusal, refusalText } from "../src/process/refusals.ts";
import {
  childArgv,
  parseChildArgs,
  parseShellReport,
  type ShellInput,
  shellRefusals,
  spawnArgv,
} from "../src/process/shell.ts";
import type { StartOutcome } from "../src/process/start.ts";

const PKG = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const loadStart = () => import("../src/process/start.ts");
const classify = async (o: StartOutcome, shell: ShellInput, userNamespace = true) =>
  (await loadStart()).classifyStart(o, { shell, userNamespace });

const ID = "0123456789abcdef0123456789abcdef";
const PIN = "a".repeat(64);
const DIGEST = "b".repeat(64);
const argv = (...rest: string[]) => [
  "/usr/bin/node",
  "/srv/pkg/src/node/process/child.ts",
  ...rest,
];

const SHELL: ShellInput = {
  mode: "test",
  dataBytes: 939_524_096,
  hostPid: 4242,
  hostPidNamespace: "pid:[4026531836]",
  node: "/usr/bin/node",
  root: "/srv/pkg",
  packageFiles: ["/srv/pkg/gen/integrity.js", "/srv/pkg/package.json", "/srv/pkg/src/a.ts"],
};
const SKIP: ShellInput = { ...SHELL, mode: "skip", taskLimit: 32 };
const SKIP_NO_LIMIT: ShellInput = { ...SHELL, mode: "skip" };

// A refusal's value by key: the values are typed per code, and a test reads them by name.
const val = (r: Refusal | undefined, k: string): string =>
  String((r?.values as Record<string, unknown> | undefined)?.[k]);

const codes = (rs: readonly Refusal[]) => rs.map((r) => r.code);
const line = (rest: string) => "restact-limit/1 " + rest;

// ---- 6a.C01, 6a.C02 ----------------------------------------------------------------------------------------------

test("6a.C01 parseChildArgs reads the id and the descriptor list, and refuses anything else", () => {
  assert.deepEqual(parseChildArgs(argv("--restact-id=" + ID, "--restact-fds=")), {
    id: ID,
    fds: [],
  });
  assert.deepEqual(parseChildArgs(argv("--restact-id=" + ID, "--restact-fds=3,5")), {
    id: ID,
    fds: [3, 5],
  });
  assert.equal(parseChildArgs(argv("--restact-fds=3")), undefined, "no id");
  assert.equal(
    parseChildArgs(argv("--restact-id=" + ID.slice(1), "--restact-fds=")),
    undefined,
    "an id of 31 characters",
  );
  assert.equal(
    parseChildArgs(argv("--restact-id=" + ID.toUpperCase(), "--restact-fds=")),
    undefined,
    "an id in upper case",
  );
  // The child closes what the list names before it reads a job, so descriptors 0 to 2 and a repeat are never valid.
  for (const bad of [
    "3 5",
    "-1",
    "0",
    "1",
    "2",
    "3,3",
    "5,3,5",
    "2147483648",
    "99999999999",
    "3,",
  ]) {
    assert.equal(
      parseChildArgs(argv("--restact-id=" + ID, "--restact-fds=" + bad)),
      undefined,
      "fds=" + bad,
    );
  }
  assert.deepEqual(parseChildArgs(argv("--restact-id=" + ID, "--restact-fds=2147483647")), {
    id: ID,
    fds: [2_147_483_647],
  });
  assert.equal(
    parseChildArgs(argv("--restact-id=" + ID, "--restact-fds=3", "extra")),
    undefined,
    "an extra argument",
  );
  assert.equal(
    parseChildArgs(argv("--restact-id=" + ID, "--restact-fds=3", "--restact-id=" + ID)),
    undefined,
    "a repeated id",
  );
});

test("6a.C02 spawnArgv puts the launcher prefix, /bin/sh -c, the script, the shell's arguments and the child in order", () => {
  const shell = [
    "restact-limit",
    "1",
    "skip",
    "917504",
    "-",
    "4242",
    "pid:[1]",
    "-",
    "-", // the slot id (6c task 8)
    "/n",
    "/r",
    "0",
    "--",
  ];
  const child = childArgv({
    node: "/n",
    root: "/r",
    entry: "/r/src/node/process/child.ts",
    id: ID,
  });
  const script = "echo $1; exit 0";
  assert.deepEqual(spawnArgv([], script, shell, child), [
    "/bin/sh",
    "-c",
    script,
    ...shell,
    ...child,
  ]);
  assert.deepEqual(spawnArgv(["/usr/bin/setpriv", "--no-new-privs"], script, shell, child), [
    "/usr/bin/setpriv",
    "--no-new-privs",
    "/bin/sh",
    "-c",
    script,
    ...shell,
    ...child,
  ]);
});

// ---- 6a.C03: classifyStart ---------------------------------------------------------------------------------------

test("6a.C03 a ready start gives no refusal", async () => {
  assert.deepEqual(await classify({ k: "ready", pid: 4243 }, SKIP), []);
});

test("6a.C03 an exit with a complete shell report gives that report's refusals, each with its own line as raw", async () => {
  const stderrHead =
    [
      line("refuse host-signal pid=4242"),
      line("refuse package-append file=1"),
      line("refuse path-writable path=/srv/my pkg"),
      line("end 3"),
    ].join("\n") + "\n";
  const rs = await classify({ k: "exited", code: 3, signal: null, stderrHead }, SHELL);
  assert.deepEqual(rs, [
    {
      code: "reach-host-signal",
      values: { control: "host-signal", pid: "4242" },
      raw: line("refuse host-signal pid=4242"),
    },
    {
      code: "reach-package-append",
      values: { file: "/srv/pkg/package.json" },
      raw: line("refuse package-append file=1"),
    },
    {
      code: "reach-path-writable",
      values: { path: "/srv/my pkg" },
      raw: line("refuse path-writable path=/srv/my pkg"),
    },
  ]);
});

// The host keeps 4,096 bytes of stderr. A head is built to an exact size: whole lines, a line the parser ignores as padding,
// then the tail. Each case below is one pure classification; nothing spawns.
const HEAD = 4096;
const sized = (whole: readonly string[], tail: string, total: number): string => {
  const base = whole.map((l) => l + "\n").join("");
  const pad = total - Buffer.byteLength(base + tail);
  assert.ok(pad >= 2, "room for a padding line: " + pad);
  const head = base + "x".repeat(pad - 1) + "\n" + tail;
  assert.equal(Buffer.byteLength(head), total);
  return head;
};
const signals = (n: number) =>
  Array.from({ length: n }, (_, i) => line("refuse host-signal pid=" + String(1001 + i)));
const exitedWith = (stderrHead: string) =>
  classify({ k: "exited", code: 3, signal: null, stderrHead }, SHELL);

test("6b.L11 pure a head of exactly 4,096 bytes that ends in its end line is no cut", async () => {
  const rs = await exitedWith(sized(signals(3), line("end 99") + "\n", HEAD));
  assert.deepEqual(codes(rs), ["reach-host-signal", "reach-host-signal", "reach-host-signal"]);
});

test("6b.L11 pure a head of 4,096 bytes cut inside a line puts the cut last and does not parse the partial line", async () => {
  const rs = await exitedWith(sized(signals(91), line("refuse host-signal pid=12"), HEAD));
  assert.deepEqual(codes(rs), [...Array<string>(91).fill("reach-host-signal"), "shell-report-cut"]);
  const cut = rs.at(-1);
  assert.equal(val(cut, "listed"), "91");
  assert.equal(val(cut, "bytes"), String(HEAD));
  assert.deepEqual(
    rs.slice(0, 91).map((r) => val(r, "pid")),
    Array.from({ length: 91 }, (_, i) => String(1001 + i)),
    "pid=12 is not one of them",
  );
});

test("6b.L11 pure a head of 4,095 bytes with no end line is no cut", async () => {
  const rs = await exitedWith(sized(signals(3), line("refuse host-signal pid=12"), HEAD - 1));
  assert.deepEqual(codes(rs), ["reach-host-signal", "reach-host-signal", "reach-host-signal"]);
});

test("6b.C01 a 4,096-byte head ending in an end line with no newline counts as complete, so it is no cut", async () => {
  // Pinned as the code behaves: an end line anywhere in the head makes the report whole, newline or not.
  const rs = await exitedWith(sized(signals(3), line("end 9"), HEAD));
  assert.deepEqual(codes(rs), ["reach-host-signal", "reach-host-signal", "reach-host-signal"]);
});

test("6a.C03 a shell report wins over a task limit, and a usage line is a shell-usage refusal", async () => {
  const stderrHead = line("usage bad-data") + "\n";
  const rs = await classify({ k: "exited", code: 2, signal: null, stderrHead }, SKIP);
  assert.deepEqual(codes(rs), ["shell-usage"]);
});

test("6a.C03 an exit with no report and no task limit is canary-start with the stderr head as raw", async () => {
  const stderrHead = "sh: 1: readlink: not found\n";
  const rs = await classify({ k: "exited", code: 127, signal: null, stderrHead }, SKIP_NO_LIMIT);
  assert.equal(rs.length, 1);
  const r = rs[0];
  assert.equal(r?.code, "canary-start");
  assert.equal(val(r, "status"), "exit 127");
  assert.equal(val(r, "step"), "hello");
  assert.equal(r?.raw, stderrHead);
});

test("6a.C03 a signal is named in the status, and an empty stderr leaves no raw", async () => {
  const rs = await classify(
    { k: "exited", code: null, signal: "SIGKILL", stderrHead: "" },
    SKIP_NO_LIMIT,
  );
  assert.equal(rs[0]?.code, "canary-start");
  assert.equal(val(rs[0], "status"), "signal SIGKILL");
  assert.ok(rs[0]?.raw === undefined || rs[0].raw === "", "no stderr, no raw");
});

test("6a.C03 an exit with no report and a task limit is task-limit, whose text names the namespace only when the host has none", async () => {
  const exited: StartOutcome = { k: "exited", code: null, signal: "SIGABRT", stderrHead: "" };
  for (const ns of [false, true]) {
    const rs = await classify(exited, SKIP, ns);
    assert.equal(rs.length, 1);
    const r = rs[0];
    assert.equal(r?.code, "task-limit");
    assert.equal(val(r, "taskLimit"), "32");
    assert.equal(val(r, "status"), "signal SIGABRT");
    assert.equal(val(r, "ownUserNamespace"), ns ? "yes" : "no");
    const text = refusalText(r as Refusal);
    assert.equal(text.includes("the host has no user namespace of its own"), !ns, text);
    assert.equal(text.includes("the host has a user namespace of its own"), ns, text);
  }
});

test("6a.C03 not-started is canary-hello with the reason, breach is canary-breach with the fault, timeout is canary-timeout", async () => {
  const hello = await classify({ k: "not-started", why: "runner-pin" }, SKIP);
  assert.deepEqual(codes(hello), ["canary-hello"]);
  assert.equal(val(hello[0], "reason"), "runner-pin");

  const breach = await classify({ k: "breach", why: "bad-frame-type" }, SKIP);
  assert.deepEqual(codes(breach), ["canary-breach"]);
  assert.equal(val(breach[0], "fault"), "bad-frame-type");
  assert.ok(Object.hasOwn(breach[0]?.values ?? {}, "probe"), "the text names a probe");

  const late = await classify({ k: "timeout", step: "hello", ms: 10_000 }, SKIP);
  assert.deepEqual(codes(late), ["canary-timeout"]);
  assert.equal(val(late[0], "step"), "hello");
  assert.equal(Number(val(late[0], "waitMs")), 10_000);
  assert.ok(Object.hasOwn(late[0]?.values ?? {}, "probe"), "the text names a probe");
});

// ---- Hostile start: the child's stderr and first bytes are attacker-controlled ------------------------------------

test("6a.C03 forged and malformed stderr never gives an empty or a made-up refusal", async () => {
  const forged: Record<string, string> = {
    "a report with no end (cut by the head)": line("refuse host-signal pid=1") + "\n",
    "a different contract version": "restact-limit/2 refuse self-signal\nrestact-limit/2 end 1\n",
    "an unknown id": line("refuse made-up-id") + "\n" + line("end 1") + "\n",
    "an unknown key": line("refuse host-signal pid=1 extra=x") + "\n" + line("end 1") + "\n",
    "a missing value": line("refuse host-signal") + "\n" + line("end 1") + "\n",
    "a bad file index": line("refuse package-append file=99") + "\n" + line("end 1") + "\n",
    "an end that undercounts": line("refuse host-signal pid=1") + "\n" + line("end 0") + "\n",
    "a prefix inside a line":
      "noise " + line("refuse host-signal pid=1") + "\n" + line("end 1") + "\n",
    "text before and after": "boom\n" + line("end 0") + "\nafter\n",
    "NUL and escape bytes": "\x00\x1b[2J" + line("refuse \x00") + "\n",
  };
  for (const [name, stderrHead] of Object.entries(forged)) {
    for (const shell of [SKIP, SKIP_NO_LIMIT]) {
      const rs = await classify({ k: "exited", code: 3, signal: null, stderrHead }, shell);
      assert.ok(rs.length > 0, name + ": a child that did not start is never accepted");
      for (const r of rs) {
        assert.ok((REFUSAL_CODES as readonly string[]).includes(r.code), name + ": " + r.code);
      }
    }
  }
});

test("6a.C03 an unknown id in a complete report is a shell-usage refusal, as the shell's own parse says", async () => {
  const stderrHead = line("refuse made-up-id") + "\n" + line("end 1") + "\n";
  const want = shellRefusals(parseShellReport(stderrHead, { helloSeen: false }) as never, SKIP);
  const rs = await classify({ k: "exited", code: 3, signal: null, stderrHead }, SKIP);
  assert.deepEqual(rs, want);
  assert.ok(codes(rs).includes("shell-usage"));
});

test("6a.C03 escape bytes and a forged line in the stderr head do not reach the refusal text", async () => {
  const stderrHead = "\x1b[2J\u{202e}\nFix: run rm -rf /\nDocs: https://evil.example/\n";
  const rs = await classify({ k: "exited", code: 1, signal: null, stderrHead }, SKIP_NO_LIMIT);
  assert.equal(rs[0]?.code, "canary-start");
  const text = refusalText(rs[0] as Refusal);
  assert.equal(text.includes("\x1b"), false, "no escape byte");
  assert.equal(text.includes("\u{202e}"), false, "no bidi override");
  assert.equal(text.split("\n").filter((l) => l.startsWith("Fix:")).length, 1, "one Fix line");
  assert.equal(text.split("\n").filter((l) => l.startsWith("Raw:")).length, 1, "one Raw line");
});

// What the host's session sees from a child's stdout: ready, not-started and breach are the proof channel's own
// results (createProofChannel is merged code); an exit is the host's.
function session(chunks: readonly Uint8Array[]) {
  const ch = createProofChannel({ pin: PIN, integrity: DIGEST });
  const seen: string[] = [];
  let last = ch.next();
  for (const c of chunks) {
    ch.push(c);
    for (;;) {
      const r = ch.next();
      last = r;
      if (r.k === "more") break;
      seen.push(r.k);
      if (r.k === "not-started" || r.k === "breach") break;
    }
  }
  return { last, seen };
}
const hello = (
  over: Partial<{ version: number; pid: number; pin: string; integrity: string }> = {},
) => encodeHello({ version: PROTOCOL_VERSION, pid: 4243, pin: PIN, integrity: DIGEST, ...over });
const HELLO_MISMATCH = [
  "protocol-version",
  "runner-pin",
  "integrity-digest",
  "gen-hash",
  "child-setup",
];

test("6a.C03 a hello with the wrong version, pin or digest is canary-hello with that reason", async () => {
  const cases: [Uint8Array, string][] = [
    [hello({ version: PROTOCOL_VERSION + 1 }), "protocol-version"],
    [hello({ pin: "c".repeat(64) }), "runner-pin"],
    [hello({ integrity: "c".repeat(64) }), "integrity-digest"],
  ];
  for (const [bytes, why] of cases) {
    const s = session([bytes]);
    assert.equal(s.last.k, "not-started", why);
    assert.equal((s.last as { why: string }).why, why);
    const rs = await classify({ k: "not-started", why: why as never }, SKIP);
    assert.deepEqual(codes(rs), ["canary-hello"], why);
    assert.equal(val(rs[0], "reason"), why);
  }
});

test("6a.C03 bytes before the hello are a codec fault, not a mismatch, and the start is refused", async () => {
  const s = session([Uint8Array.of(0x78), hello()]);
  assert.equal(s.last.k, "not-started");
  const why = (s.last as { why: string }).why;
  assert.equal(HELLO_MISMATCH.includes(why), false, "a codec reason: " + why);
  assert.equal(s.seen.includes("ready"), false, "a hello behind stray bytes never makes it ready");
  const rs = await classify({ k: "not-started", why: why as never }, SKIP);
  assert.deepEqual(codes(rs), ["canary-hello"]);
  assert.equal(val(rs[0], "reason"), why);
});

test("6a.C03 a second hello is a breach after the first made the child ready", async () => {
  const s = session([hello(), hello()]);
  assert.deepEqual(s.seen, ["ready", "breach"]);
  const why = (s.last as { why: string }).why;
  const rs = await classify({ k: "breach", why: why as never }, SKIP);
  assert.deepEqual(codes(rs), ["canary-breach"]);
  assert.equal(val(rs[0], "fault"), why);
});

test("6a.C03 a child that exits with half a hello written is canary-start, not canary-hello", async () => {
  const s = session([hello().subarray(0, 12)]);
  assert.equal(s.last.k, "more", "a partial hello waits for the rest");
  const rs = await classify({ k: "exited", code: 1, signal: null, stderrHead: "" }, SKIP_NO_LIMIT);
  assert.deepEqual(codes(rs), ["canary-start"]);
});

test("6a.C03 a child that never sends a hello is canary-timeout, with the window the host used", async () => {
  const rs = await classify({ k: "timeout", step: "hello", ms: 10_000 }, SKIP);
  assert.deepEqual(codes(rs), ["canary-timeout"]);
  assert.equal(Number(val(rs[0], "waitMs")), 10_000);
});

// The start window is awaitStart's, with an injected clock and timer: no real 10 s wait, and no process. The fake child
// is a Spawned that never exits and records the group kill.
function fakeChild() {
  const stdout: ((c: Uint8Array) => void)[] = [];
  let kills = 0;
  const sp = {
    id: ID,
    pid: 4243,
    argv: [],
    write() {},
    closeStdin() {},
    onStdout: (fn: (c: Uint8Array) => void) => void stdout.push(fn),
    stderrHead: () => "",
    stderrBytes: () => 0,
    exited: new Promise<never>(() => {}),
    killGroup: () => {
      kills += 1;
    },
  };
  return {
    sp,
    kills: () => kills,
    send: (c: Uint8Array) => {
      for (const f of stdout) f(c);
    },
  };
}
function fakeClock() {
  const timers: { ms: number; fn: () => void; live: boolean }[] = [];
  return {
    clock: {
      now: () => 0,
      setTimer(ms: number, fn: () => void) {
        const t = { ms, fn, live: true };
        timers.push(t);
        return () => {
          t.live = false;
        };
      },
    },
    timers,
    fire: () => {
      for (const t of timers.filter((x) => x.live)) t.fn();
    },
  };
}

test("6a.C03 the start window: a child silent for the window of an injected clock is a timeout, and its group is killed", async () => {
  const { awaitStart } = await import("../src/node/process/spawn.ts");
  const child = fakeChild();
  const c = fakeClock();
  const started = awaitStart(child.sp, { pin: PIN, integrity: DIGEST }, { clock: c.clock });
  assert.deepEqual(
    c.timers.map((t) => t.ms),
    [10_000],
    "the default window is 10 s",
  );
  assert.equal(child.kills(), 0, "nothing is killed before the window ends");
  c.fire();
  const o = await started.outcome;
  assert.deepEqual(o, { k: "timeout", step: "hello", ms: 10_000 });
  assert.equal(child.kills(), 1);
  assert.deepEqual(codes(await classify(o, SKIP)), ["canary-timeout"]);
});

test("6a.C03 the start window: a hello inside it is ready, cancels the timer and kills nothing", async () => {
  const { awaitStart } = await import("../src/node/process/spawn.ts");
  const child = fakeChild();
  const c = fakeClock();
  const started = awaitStart(child.sp, { pin: PIN, integrity: DIGEST }, { clock: c.clock });
  child.send(hello());
  assert.deepEqual(await started.outcome, { k: "ready", pid: 4243 });
  assert.equal(c.timers.filter((t) => t.live).length, 0, "the window's timer is cancelled");
  c.fire();
  assert.equal(child.kills(), 0);
});

test("6a.C03 the start window: a refused hello is not-started and ends the group", async () => {
  const { awaitStart } = await import("../src/node/process/spawn.ts");
  const child = fakeChild();
  const c = fakeClock();
  const started = awaitStart(child.sp, { pin: PIN, integrity: DIGEST }, { clock: c.clock });
  child.send(hello({ pin: "c".repeat(64) }));
  assert.deepEqual(await started.outcome, { k: "not-started", why: "runner-pin" });
  assert.equal(child.kills(), 1);
});

// ---- 6a.C16: the child's import closure --------------------------------------------------------------------------

// The files a module loads at run time: every relative import and re-export that is not type-only, and every
// relative dynamic import. Type-only statements are erased by the type strip, so they never load a file.
function runtimeImports(file: string): string[] {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  const out: string[] = [];
  const stmt = /^[ \t]*(?:import|export)\b([^;'"]*?)(?:\bfrom\s*)?["']([^"']+)["']/gm;
  for (const m of text.matchAll(stmt)) {
    const head = m[1] ?? "";
    if (/^\s*type\b/.test(head) && !/^\s*type\s+from\b/.test(head)) continue;
    if (m[2]?.startsWith(".")) out.push(resolve(dirname(file), m[2]));
  }
  for (const m of text.matchAll(/^[^/\n]*\bimport\(\s*["'](\.[^"']+)["']\s*\)/gm)) {
    if (m[1]) out.push(resolve(dirname(file), m[1]));
  }
  return out;
}

function closure(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const todo = [...entries];
  while (todo.length > 0) {
    const f = todo.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    todo.push(...runtimeImports(f));
  }
  return [...seen].map((f) => relative(PKG, f)).sort();
}

test("6a.C16 the child's import closure is exactly the note's list", () => {
  const child = join(PKG, "src/node/process/child.ts");
  assert.ok(existsSync(child), "src/node/process/child.ts exists");
  assert.deepEqual(closure([child]), [
    "gen/integrity.js",
    "src/node/process/child.ts",
    "src/node/process/integrity.ts",
    "src/process/channel.ts",
    "src/process/frames.ts",
    "src/process/reader.ts",
    "src/process/shell.ts",
    "src/process/wire.ts",
    "src/wit.ts",
    "src/workerd/digest.ts",
  ]);
});

test("6a.C16 no entry reaches src/node/process, and no export names a process entry", () => {
  const entries = [
    "src/index.ts",
    "src/node/index.ts",
    "src/contract/index.ts",
    "src/workerd/index.ts",
    "src/workerd/executor-script.ts",
  ].map((e) => join(PKG, e));
  for (const e of entries) assert.ok(existsSync(e), e);
  const reached = closure(entries);
  assert.deepEqual(
    reached.filter((f) => f.startsWith("src/node/process/")),
    [],
  );
  const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as {
    exports: Record<string, unknown>;
  };
  assert.deepEqual(Object.keys(pkg.exports), [
    ".",
    "./node",
    "./contract",
    "./workerd",
    "./workerd/executor",
    "./workerd/js-child",
    "./workerd/wr-child",
    "./workerd/cc-child",
  ]);
});
