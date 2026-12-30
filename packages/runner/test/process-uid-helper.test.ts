// Task 6c.3: the uid preset's helper (ADR 0024 section 8, slice 6c). Ids 6c.P01 to 6c.P09 name the cases; each test name
// starts with its id and class.
//
// SAFETY. The helper's program ends with kill(-1, SIGKILL). Run as a real user, that kills every process the user owns.
// So: no test here starts the program as a process unless RESTACT_UID=1 is set, and the ungated run never sets it.
//  - Class B2 (6c.P03) drives runHelper(argv, sys) over a FAKE HelperSys only. No test passes process.kill,
//    process.seteuid or any real system call into the program, and runHelper is never called without a sys. The fake's
//    kill throws, and counts the throw, if it runs while its euid equals its real uid.
//  - 6c.P03's startHelper cases pass a fake HelperIo, so no process starts. The real spawn wrapper is run once, with the
//    path /nonexistent/restact-6c3, which does not exist; helperChild is run over a fake process and a counting kill.
//  - The K2 cases (6c.P04 to P09) skip unless RESTACT_UID=1; with it set they FAIL, not skip, where needUid() in
//    process-uid-helpers.ts finds a place where kill(-1) is not contained. They run by the orchestrator, by the
//    lines of the design note's section 5.
//
// Ungated: P01 and P02 (pure), P03 (B2, fakes only). Gated: P04 to P09 (K2): at most 1 helper (one Node, about 50 MiB)
// and at most 2 slot shells at once (P07 and P08 use 2, P05, P06 and P09 use 1), each under 16 MiB; 10 s a test (20 s
// outer). Every wait has a timeout. Each K test ends in a finally: the helper's close, a 1 s wait, the group SIGKILL
// of each spawned process while the range is not empty, and the wait of process-leaving.ts over the test's own scan for a
// process of the range in /proc, zombies included.
//
// The signatures the tests rely on (an implementer follows them, or changes the test with a reason). The note's names
// are illustrative; these are the choices:
//  - src/process/uid.ts:
//      parseHelperLine(line): { k: "hello" } | { k: "killed"; slot: number } | { k: "refuse"; why: string } | { k: "end" }
//        | undefined, over one line without its "\n". undefined is malformed.
//      parseSlotLine(line): number | undefined, the helper's input: a canonical decimal below 2^31, else undefined.
//      planKill({ slot, slots, uidBase, real, euid }): { k: "kill"; target } | { k: "refuse"; why }, why one of
//        "slot" (not below slots), "root" (target 0), "real" (target equals the real uid), "euid" (the euid read back
//        is not the target), checked in that order.
//  - src/node/process/helper.ts: runHelper(argv, sys): Promise<number>, the exit code. argv is the program's own words
//    ["restact-helper", "1", "<uidBase>", "<slots>", "<id>"]. The module runs the program only when it is the entry
//    (import.meta.main), so importing it, as the tests here do, starts nothing. sys is HelperSys:
//      getuid(), geteuid(): number; seteuid(id): void; kill(pid, signal): void (throws an error with .code on failure);
//      lines: AsyncIterable<string>, one value a line without its "\n", each at most 128 bytes or malformed;
//      write(text): void, the whole line with its "\n".
//  - src/node/process/uid.ts: startHelper(o, io?): Promise<Helper | Refusal>, o = { node, root, range: { uidBase,
//    slots }, id, helloMs? } (helloMs defaults to 10 000). The spare is uidBase + slots. Helper = { pid, startTime,
//    kill(slot): Promise<{ ok: true } | Refusal>, close(): Promise<{ ok: true } | Refusal>, exited: Promise<{ code, signal }> }.
//    HelperIo = { spawn(argv, env): HelperChild; status(pid): Status | undefined; startTime(pid): bigint | undefined };
//    HelperChild = { pid; stdin: { write(text), end() }; lines: AsyncIterable<string>; exited; kill(signal) } where kill
//    signals the child's group. The real io spawns with three pipes and a group of its own.
//    Helper.kill(slot) writes "<slot>\n" whatever the slot (the helper's own check is the guard, so 6c.P09 can send 9).
//
// The wire, byte for byte (each line ends in "\n"; the host writes decimals, the helper writes the rest):
//    host to helper:  "<slot>\n"                       a canonical decimal below 2^31 and below the helper's slots
//    helper to host:  "hello\n"                        after its ids check and before it reads a byte
//                     "killed <slot>\n"                after the kill and the restore of the spare euid
//                     "refuse <why>\n"                 1 to 3 words of 0x20 to 0x7e, then exit 2
//                     "end\n"                          at end of file, after one kill of each slot, then exit 0
//    why: "self" (real or effective uid is not the spare: written before any read, and before hello), "args" (argv is
//    wrong), "line" (malformed), "slot" (not below slots), "euid" (an euid read back differs), "kill" (kill failed, not
//    ESRCH). Exit codes: 0 after end, 2 after any refuse. kill(-1) gives ESRCH only when no other process is visible
//    in the namespace (it returns 0 when every target refuses with EPERM), so ESRCH means none left and is not an error.
//    A line the host cannot parse, a refuse, a wrong "killed", an exit before the reply or no hello within helloMs
//    is the refusal "helper-start" (src/process/refusals.ts, section 4's catalogue; no new code is needed), and the
//    helper is ended. One rule: after a "refuse" line from a started helper, the host waits up to 1 s for the helper's own
//    exit 2 and sends SIGKILL to its group only if none comes; every other fault is an immediate SIGKILL to its group.
//    A helper whose status (read after hello, before the first kill line) fails judgeIdState against HELPER_CAPS gives
//    "uid-state" with the failing check, because setpriv ignores a failure of its ambient-capability step (note
//    section 9). An unreadable status is "helper-start". Either way the helper gets no kill line and is ended by SIGKILL.
//
// The K2 cases run by the orchestrator, by the lines of the design note's section 5, and in CI's uid job (sudo, ubuntu-26.04).
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseStat, parseStatus, type Status } from "../src/process/procfs.ts";
import { END_WAIT_MS } from "../src/process/proof.ts";
import { HELPER_CAPS, helperArgv, judgeIdState, MAX_PROCESSES } from "../src/process/uid.ts";
import { pollutedAsync } from "./pollute.ts";
import { show, sleep } from "./process-proof-helpers.ts";
import {
  holdersOfRange,
  K2,
  KILLER,
  killGroup,
  loadUid,
  needUid,
  noneOf,
  type Slot,
  STRAY,
  settled,
  spawnSlot,
  until,
  waitRangeGone,
} from "./process-uid-helpers.ts";

// ---- the contracts, as this file reads them ----

type HelperLine =
  | { k: "hello" }
  | { k: "killed"; slot: number }
  | { k: "refuse"; why: string }
  | { k: "end" };
type Wire = {
  parseHelperLine(line: string): HelperLine | undefined;
  parseSlotLine(line: string): number | undefined;
  planKill(o: {
    slot: number;
    slots: number;
    uidBase: number;
    real: number;
    euid: number;
  }): { k: "kill"; target: number } | { k: "refuse"; why: string };
};
const wire = async (): Promise<Wire> => (await import("../src/process/uid.ts")) as unknown as Wire;

type HelperSys = {
  getuid(): number;
  geteuid(): number;
  seteuid(id: number): void;
  kill(pid: number, signal: string): void;
  lines: AsyncIterable<string>;
  write(text: string): void;
};
const program = async (): Promise<{
  runHelper(argv: readonly string[], sys: HelperSys): Promise<number>;
  linesOf(stream: AsyncIterable<Buffer>): AsyncIterable<string>;
}> => (await import("../src/node/process/helper.ts")) as never;

type Exit = { code: number | null; signal: string | null };
type Refused = { code: string; values: Record<string, unknown>; raw?: string };
type Helper = {
  pid: number;
  startTime: bigint;
  kill(slot: number): Promise<{ ok: true } | Refused>;
  close(): Promise<{ ok: true } | Refused>;
  // A SIGKILL to the helper's own group and nothing else: no kill line, no end of file.
  abandon(): Promise<void>;
  exited: Promise<Exit>;
};
type HelperChild = {
  pid: number;
  stdin: { write(text: string): void; end(): void };
  lines: AsyncIterable<string>;
  exited: Promise<Exit>;
  kill(signal: string): void;
  stderrLine?(): string | undefined;
};
type HelperIo = {
  spawn(argv: readonly string[], env: Record<string, string>): HelperChild;
  status(pid: number): Status | undefined;
  startTime(pid: number): bigint | undefined;
};
type StartOpts = {
  node: string;
  root: string;
  range: { uidBase: number; slots: number };
  id: string;
  helloMs?: number;
  replyMs?: number;
};
const uidMod = async (): Promise<{
  startHelper(o: StartOpts, io?: HelperIo): Promise<Helper | Refused>;
  lineQueue(overflow: () => void): {
    push(chunk: Buffer): void;
    end(): void;
    lines: AsyncIterable<string>;
  };
  helperChild(proc: ChildProcess, kill: (pid: number, signal: string) => void): HelperChild;
  CLOSE_SLOT_MS: number;
  reapUid(
    o: {
      helper: Helper;
      slots: readonly number[];
      range: { uidBase: number; slots: number };
      spawned: readonly never[];
    },
    io?: { holders?: (base: number, count: number) => readonly number[] },
  ): Promise<{ refusal?: Refused; holders: readonly number[] }>;
  realHelperIo(): HelperIo;
}> => (await loadUid()) as never;
const isRefusal = (r: Helper | { ok: true } | Refused): r is Refused => "code" in r;

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---- 6c.P01 pure: the lines ----

test("6c.P01 pure: parseHelperLine takes the four lines the helper writes", async () => {
  const { parseHelperLine } = await wire();
  assert.deepEqual(parseHelperLine("hello"), { k: "hello" });
  assert.deepEqual(parseHelperLine("end"), { k: "end" });
  assert.deepEqual(parseHelperLine("killed 0"), { k: "killed", slot: 0 });
  assert.deepEqual(parseHelperLine("killed 2147483647"), { k: "killed", slot: 2147483647 });
  assert.deepEqual(parseHelperLine("refuse self"), { k: "refuse", why: "self" });
  assert.deepEqual(parseHelperLine("refuse a b c"), { k: "refuse", why: "a b c" });
  // 128 bytes is the longest line.
  const edge = "refuse " + "a".repeat(121);
  assert.equal(edge.length, 128);
  assert.deepEqual(parseHelperLine(edge), { k: "refuse", why: "a".repeat(121) });
});

test("6c.P01 pure: parseHelperLine reads these as malformed, never as a line of another kind", async () => {
  const { parseHelperLine } = await wire();
  const bad: [string, string][] = [
    ["", "empty"],
    ["Hello", "case"],
    ["hello ", "trailing space"],
    [" hello", "leading space"],
    ["hello extra", "a word after hello"],
    ["end now", "a word after end"],
    ["killed", "no slot"],
    ["killed 1 2", "a third word"],
    ["refuse", "no reason"],
    ["refuse a b c d", "a fifth word"],
    ["refuse  a", "two spaces"],
    ["killed +1", "a sign"],
    ["killed -1", "a minus sign"],
    ["killed 01", "a leading zero"],
    ["killed 00", "leading zeros"],
    ["killed 2147483648", "slot 2^31"],
    ["killed 99999999999", "past 2^31 by digits"],
    ["killed 1.5", "a fraction"],
    ["killed 0x1", "hex"],
    ["killed \u{661}", "a non-ASCII digit"],
    ["refuse a\tb", "a tab (0x09)"],
    ["refuse a\r", "a carriage return (0x0d)"],
    ["refuse a\n", "a newline inside the line (0x0a)"],
    ["refuse a\x7f", "DEL (0x7f)"],
    ["refuse a\x1f", "0x1f"],
    ["refuse \u{e9}", "a byte above 0x7e"],
    ["refuse " + "a".repeat(122), "129 bytes"],
    ["goodbye", "an unknown word"],
  ];
  for (const [line, why] of bad) {
    assert.equal(
      parseHelperLine(line),
      undefined,
      "malformed: " + why + " " + JSON.stringify(line),
    );
  }
});

test("6c.P01 pure: parseSlotLine reads a canonical decimal below 2^31, the helper's one input", async () => {
  const { parseSlotLine } = await wire();
  assert.equal(parseSlotLine("0"), 0);
  assert.equal(parseSlotLine("7"), 7);
  assert.equal(parseSlotLine("2147483647"), 2147483647);
  for (const line of [
    "",
    "01",
    "+1",
    "-1",
    "1 ",
    " 1",
    "1 2",
    "1.5",
    "0x1",
    "x",
    "2147483648",
    "\u{661}",
    "1\r",
    "1".repeat(129),
  ]) {
    assert.equal(parseSlotLine(line), undefined, JSON.stringify(line));
  }
});

// ---- 6c.P02 pure: the kill plan ----

test("6c.P02 pure: planKill gives the target for a slot below slots whose euid reads back as it", async () => {
  const { planKill } = await wire();
  assert.deepEqual(planKill({ slot: 1, slots: 3, uidBase: 2000, real: 2003, euid: 2001 }), {
    k: "kill",
    target: 2001,
  });
  assert.deepEqual(planKill({ slot: 2, slots: 3, uidBase: 2000, real: 2003, euid: 2002 }), {
    k: "kill",
    target: 2002,
  });
});

test("6c.P02 pure: planKill refuses a slot not below slots, a target of 0, the real uid, and a euid that differs", async () => {
  const { planKill } = await wire();
  const base = { slot: 1, slots: 3, uidBase: 2000, real: 2003, euid: 2001 };
  // The slot equal to slots would make the spare the target; a negative or fractional slot is no slot.
  for (const slot of [3, 4, -1, 1.5, 2 ** 31]) {
    assert.deepEqual(
      planKill({ ...base, slot, euid: 2000 + slot }),
      { k: "refuse", why: "slot" },
      "slot " + slot,
    );
  }
  // A target of 0 (a uidBase of 0 is no valid range, so the plan refuses it on its own).
  assert.deepEqual(planKill({ slot: 0, slots: 3, uidBase: 0, real: 3, euid: 0 }), {
    k: "refuse",
    why: "root",
  });
  // A target equal to the real uid would signal the helper itself with the helper's own authority.
  assert.deepEqual(planKill({ slot: 1, slots: 3, uidBase: 2000, real: 2001, euid: 2001 }), {
    k: "refuse",
    why: "real",
  });
  // The euid read back is what the kernel set, and it must be the target; another slot, the spare, 0 and a user all refuse.
  for (const euid of [2000, 2002, 2003, 0, 1000]) {
    assert.deepEqual(planKill({ ...base, euid }), { k: "refuse", why: "euid" }, "euid " + euid);
  }
});

// ---- 6c.P03 B2: the program over a fake HelperSys ----

const SPARE = 2003;
const ARGV = ["restact-helper", "1", "2000", "3", "id-6c3"];

type Fake = {
  sys: HelperSys;
  events: string[];
  pulled: () => number;
  unsafeKills: () => number;
  kills: () => number;
};

// The fake never reaches a real kill. Its kill throws, and counts it, when its euid equals its real uid.
function fakeSys(o: {
  real: number;
  euid?: number;
  input?: string[];
  // The euid after seteuid(id): default the id itself.
  seteuid?: (id: number, current: number) => number;
  killError?: string; // an errno code the fake kill throws, after the guard
  inputError?: boolean; // the line stream throws after its last line
  writeFails?: (text: string) => boolean; // the write that throws, as a closed pipe does
}): Fake {
  const events: string[] = [];
  let euid = o.euid ?? o.real;
  let pulled = 0;
  let unsafe = 0;
  let kills = 0;
  const input = o.input ?? [];
  const lines: AsyncIterable<string> = {
    async *[Symbol.asyncIterator]() {
      for (const l of input) {
        pulled++;
        yield l;
      }
      if (o.inputError) throw new Error("fake: the stdin stream failed");
    },
  };
  const sys: HelperSys = {
    getuid: () => o.real,
    geteuid: () => euid,
    seteuid(id) {
      events.push("seteuid " + id);
      euid = o.seteuid ? o.seteuid(id, euid) : id;
    },
    kill(pid, signal) {
      kills++;
      events.push("kill " + pid + " " + signal);
      if (euid === o.real) {
        unsafe++;
        throw new Error(
          "fake: kill with euid equal to the real uid would signal the test's own user",
        );
      }
      if (o.killError !== undefined) {
        throw Object.assign(new Error("fake kill " + o.killError), { code: o.killError });
      }
    },
    lines,
    write: (text) => {
      if (o.writeFails?.(text)) throw Object.assign(new Error("fake write"), { code: "EPIPE" });
      events.push("write " + JSON.stringify(text));
    },
  };
  return { sys, events, pulled: () => pulled, unsafeKills: () => unsafe, kills: () => kills };
}

const hello = 'write "hello\\n"';
const wrote = (f: Fake): string[] => f.events.filter((e) => e.startsWith("write "));

test("6c.P03 B2: a slot line gives seteuid(base + slot), kill(-1, SIGKILL), seteuid(spare) and killed <slot>", async () => {
  const { runHelper } = await program();
  const f = fakeSys({ real: SPARE, input: ["1"] });
  const code = await runHelper(ARGV, f.sys);
  assert.equal(code, 0);
  assert.deepEqual(f.events.slice(0, 5), [
    hello,
    "seteuid 2001",
    "kill -1 SIGKILL",
    "seteuid 2003",
    'write "killed 1\\n"',
  ]);
  assert.equal(f.unsafeKills(), 0);
});

test("6c.P03 B2: end of file kills each slot once, in order, never the spare, then writes end and exits 0", async () => {
  const { runHelper } = await program();
  const f = fakeSys({ real: SPARE, input: [] });
  assert.equal(await runHelper(ARGV, f.sys), 0);
  assert.deepEqual(f.events, [
    hello,
    "seteuid 2000",
    "kill -1 SIGKILL",
    "seteuid 2003",
    "seteuid 2001",
    "kill -1 SIGKILL",
    "seteuid 2003",
    "seteuid 2002",
    "kill -1 SIGKILL",
    "seteuid 2003",
    'write "end\\n"',
  ]);
  assert.equal(f.unsafeKills(), 0);
});

test("6c.P03 B2: two lines are served in order and end of file still follows", async () => {
  const { runHelper } = await program();
  const f = fakeSys({ real: SPARE, input: ["0", "2"] });
  assert.equal(await runHelper(ARGV, f.sys), 0);
  const told = wrote(f);
  assert.deepEqual(told.slice(0, 3), [hello, 'write "killed 0\\n"', 'write "killed 2\\n"']);
  assert.equal(told.at(-1), 'write "end\\n"');
  assert.equal(f.kills(), 2 + 3, "two for the lines, one for each of the 3 slots at the end");
  assert.equal(f.unsafeKills(), 0);
});

test("6c.P03 B2: a kill that finds none (ESRCH) is not an error", async () => {
  const { runHelper } = await program();
  const f = fakeSys({ real: SPARE, input: ["1"], killError: "ESRCH" });
  assert.equal(await runHelper(ARGV, f.sys), 0);
  assert.ok(f.events.includes('write "killed 1\\n"'), f.events.join("\n"));
  assert.equal(f.unsafeKills(), 0);
});

test("6c.P03 B2: any other kill error is refuse kill and exit 2, with no killed line and no later read", async () => {
  const { runHelper } = await program();
  const f = fakeSys({ real: SPARE, input: ["1", "0"], killError: "EPERM" });
  assert.equal(await runHelper(ARGV, f.sys), 2);
  assert.ok(f.events.includes('write "refuse kill\\n"'), f.events.join("\n"));
  assert.ok(!f.events.some((e) => e.startsWith('write "killed')), "no killed line");
  assert.equal(f.pulled(), 1, "no line after the refusal is read");
  assert.equal(f.unsafeKills(), 0);
});

test("6c.P03 B2: an unchanged euid gives refuse euid and no kill", async () => {
  const { runHelper } = await program();
  const f = fakeSys({ real: SPARE, input: ["1", "0"], seteuid: (_id, cur) => cur });
  assert.equal(await runHelper(ARGV, f.sys), 2);
  assert.equal(
    f.kills(),
    0,
    "a kill under the unchanged euid would reach the host's own processes",
  );
  assert.deepEqual(wrote(f), [hello, 'write "refuse euid\\n"']);
  assert.equal(f.pulled(), 1);
});

test("6c.P03 B2: an euid that reads back as another id gives refuse euid and no kill", async () => {
  const { runHelper } = await program();
  const f = fakeSys({ real: SPARE, input: ["1"], seteuid: (id) => id + 1 });
  assert.equal(await runHelper(ARGV, f.sys), 2);
  assert.equal(f.kills(), 0);
  assert.ok(f.events.includes('write "refuse euid\\n"'));
});

test("6c.P03 B2: a spare that does not read back after the kill gives refuse euid and no killed line", async () => {
  const { runHelper } = await program();
  const f = fakeSys({
    real: SPARE,
    input: ["1", "0"],
    seteuid: (id, cur) => (id === SPARE ? cur : id),
  });
  assert.equal(await runHelper(ARGV, f.sys), 2);
  assert.equal(f.kills(), 1, "the one kill for the first line, none after the failed restore");
  assert.ok(!f.events.some((e) => e.startsWith('write "killed')), f.events.join("\n"));
  assert.ok(f.events.includes('write "refuse euid\\n"'), f.events.join("\n"));
  assert.equal(f.pulled(), 1);
  assert.equal(f.unsafeKills(), 0);
});

test("6c.P03 B2: a real or effective uid other than the spare gives refuse self before any read, hello or kill", async () => {
  const { runHelper } = await program();
  for (const [real, euid] of [
    [1000, 1000],
    [0, 0],
    [2001, 2001], // a slot's id
    [SPARE, 0], // the right real uid with another effective one
    [SPARE, 2001],
  ] as const) {
    const f = fakeSys({ real, euid, input: ["0"] });
    assert.equal(await runHelper(ARGV, f.sys), 2, real + "/" + euid);
    assert.deepEqual(f.events, ['write "refuse self\\n"'], real + "/" + euid);
    assert.equal(f.pulled(), 0, "no byte read before the identity check");
    assert.equal(f.kills(), 0);
  }
});

test("6c.P03 B2: a slot not below slots gives refuse slot and no kill", async () => {
  const { runHelper } = await program();
  for (const line of ["3", "9", "2147483647"]) {
    const f = fakeSys({ real: SPARE, input: [line, "0"] });
    assert.equal(await runHelper(ARGV, f.sys), 2, line);
    assert.equal(f.kills(), 0, line);
    assert.deepEqual(wrote(f), [hello, 'write "refuse slot\\n"']);
    assert.ok(
      !f.events.some((e) => e.startsWith("seteuid")),
      "the euid is never changed for " + line,
    );
    assert.equal(f.pulled(), 1, "the line after a refusal is not read");
  }
});

test("6c.P03 B2: a malformed line gives refuse line and no kill", async () => {
  const { runHelper } = await program();
  const lines = [
    "",
    "01",
    "+1",
    "-1",
    "1 2",
    "x",
    "0x1",
    "2147483648",
    "1\r",
    "a".repeat(129),
    "\u{661}",
  ];
  for (const line of lines) {
    const f = fakeSys({ real: SPARE, input: [line, "0"] });
    assert.equal(await runHelper(ARGV, f.sys), 2, JSON.stringify(line));
    assert.equal(f.kills(), 0, JSON.stringify(line));
    assert.deepEqual(wrote(f), [hello, 'write "refuse line\\n"']);
    assert.equal(f.pulled(), 1);
  }
});

test("6c.P03 B2: a wrong argv gives exit 2 without a read, an id change or a kill", async () => {
  const { runHelper } = await program();
  for (const argv of [
    ["restact-helper"],
    ["restact-helper", "2", "2000", "3", "id"], // another wire version
    ["restact-helper", "1", "2000", "3"], // no id
    ["restact-helper", "1", "2000", "3", "id", "extra"],
    ["restact-helper", "1", "0", "3", "id"], // a base of 0
    ["restact-helper", "1", "+2000", "3", "id"],
    ["restact-helper", "1", "2000", "-1", "id"],
  ]) {
    const f = fakeSys({ real: SPARE, input: ["0"] });
    assert.equal(await runHelper(argv, f.sys), 2, JSON.stringify(argv));
    assert.equal(f.kills(), 0);
    assert.equal(f.pulled(), 0);
    assert.ok(!f.events.some((e) => e.startsWith("seteuid")));
    const out = wrote(f);
    assert.ok(out.length <= 1 && out.every((e) => e.startsWith('write "refuse ')), out.join("\n"));
  }
});

test("6c.P03 B2: every kill the program makes is kill(-1, SIGKILL) directly after a seteuid of a slot's id", async () => {
  const { runHelper } = await program();
  const inputs = [[], ["0"], ["2", "1", "0"], ["1", "9"], ["x"]];
  for (const input of inputs) {
    const f = fakeSys({ real: SPARE, input });
    await runHelper(ARGV, f.sys);
    const kills = f.events.filter((e) => e.startsWith("kill "));
    assert.ok(
      kills.every((e) => e === "kill -1 SIGKILL"),
      "only -1 and SIGKILL for " + JSON.stringify(input) + ": " + kills.join(","),
    );
    assert.equal(f.unsafeKills(), 0, JSON.stringify(input));
    f.events.forEach((e, i) => {
      if (e.startsWith("kill ")) {
        const prev = f.events[i - 1] ?? "";
        const id = Number(prev.replace("seteuid ", ""));
        assert.ok(prev.startsWith("seteuid ") && id >= 2000 && id < SPARE, prev);
      }
    });
  }
});

// ---- 6c.P03 B2: startHelper over a fake HelperIo ----

const goodStatus = (pid: number): Status => ({
  pid,
  ppid: process.pid,
  threads: 1,
  uid: [SPARE, SPARE, SPARE, SPARE],
  gid: [SPARE, SPARE, SPARE, SPARE],
  capInh: HELPER_CAPS,
  capPrm: HELPER_CAPS,
  capEff: HELPER_CAPS,
  capBnd: HELPER_CAPS,
  capAmb: HELPER_CAPS,
  noNewPrivs: 1,
  nspid: [pid],
  groups: [],
});

function channel() {
  const q: string[] = [];
  let done = false;
  let wake: (() => void) | undefined;
  return {
    push(l: string) {
      q.push(l);
      wake?.();
    },
    end() {
      done = true;
      wake?.();
    },
    iter: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const l = q.shift();
          if (l !== undefined) {
            yield l;
            continue;
          }
          if (done) return;
          await new Promise<void>((r) => {
            wake = r;
          });
        }
      },
    } as AsyncIterable<string>,
  };
}

type FakeIo = {
  io: HelperIo;
  events: string[];
  spawned: { argv: readonly string[]; env: Record<string, string> }[];
  writes: () => string[];
  signals: () => string[];
};

// The fake child says hello first (or the given line, or nothing), answers a slot line with replies(slot) (default
// "killed <slot>"), ends when it is signalled, and answers the end of its stdin with "end" and code 0.
function fakeIo(o: {
  hello?: string | false;
  exitAtSpawn?: Exit;
  status?: (pid: number) => Status | undefined;
  replies?: (slot: string) => string[];
  exitAfter?: (slot: string) => Exit | undefined;
  // What the end of stdin brings: "end0" (end, then exit 0; the default), "end1" (end, then exit 1), "silent" (nothing).
  // "refuse" (a refuse line, then exit 2 after 20 ms) and "no-exit" (an end line and no exit) are the other two.
  onEnd?: "end0" | "end1" | "silent" | "refuse" | "no-exit";
  endDelayMs?: number; // the answer to the end of stdin comes this late
  exitDelayMs?: number; // the end line comes at once and the helper's exit this long after the end of stdin
  lineDelayMs?: number; // each line comes this late
  stderr?: string; // the helper's first stderr line, as the child reports it
  startTimes?: bigint[]; // the start time of each read, in order; the last one repeats
}): FakeIo {
  const events: string[] = [];
  const spawned: FakeIo["spawned"] = [];
  const ch = channel();
  let resolveExit: (e: Exit) => void = () => {};
  const exited = new Promise<Exit>((r) => {
    resolveExit = r;
  });
  const finish = (e: Exit) => {
    events.push("exit");
    ch.end();
    resolveExit(e);
  };
  const lines: AsyncIterable<string> = {
    async *[Symbol.asyncIterator]() {
      for await (const l of ch.iter) {
        if (o.lineDelayMs !== undefined) await sleep(o.lineDelayMs);
        events.push("line:" + l);
        yield l;
      }
    },
  };
  const pid = 424242;
  let reads = 0;
  const child: HelperChild = {
    pid,
    stdin: {
      write(text) {
        events.push("write:" + text);
        const m = /^(\d+)\n$/.exec(text);
        if (m) {
          const slot = m[1] ?? "";
          for (const r of o.replies ? o.replies(slot) : ["killed " + slot]) ch.push(r);
          const x = o.exitAfter?.(slot);
          // A real helper writes its refuse and exits a moment later; the host must not signal in between.
          if (x) setTimeout(() => finish(x), 20); // one timer a call, 20 ms
        }
      },
      end() {
        events.push("stdin-end");
        if (o.onEnd === "silent") return;
        const answer = () => {
          if (o.onEnd === "refuse") {
            ch.push("refuse euid");
            setTimeout(() => finish({ code: 2, signal: null }), 20); // one timer, 20 ms
            return;
          }
          ch.push("end");
          if (o.onEnd === "no-exit") return;
          const x: Exit = { code: o.onEnd === "end1" ? 1 : 0, signal: null };
          if (o.exitDelayMs === undefined) finish(x);
          else setTimeout(() => finish(x), o.exitDelayMs); // one timer, at most 1.3 s
        };
        if (o.endDelayMs === undefined) answer();
        else setTimeout(answer, o.endDelayMs); // one timer, at most 300 ms
      },
    },
    lines,
    exited,
    kill(signal) {
      events.push("signal:" + signal);
      finish({ code: null, signal });
    },
    stderrLine: () => o.stderr,
  };
  const io: HelperIo = {
    spawn(argv, env) {
      events.push("spawn");
      spawned.push({ argv, env });
      if (o.exitAtSpawn) finish(o.exitAtSpawn);
      else if (o.hello === undefined) ch.push("hello");
      else if (o.hello !== false) ch.push(o.hello);
      return child;
    },
    status(p) {
      events.push("status");
      return o.status ? o.status(p) : goodStatus(p);
    },
    startTime: () => {
      events.push("start-time");
      const list = o.startTimes ?? [123n];
      const at = Math.min(reads++, list.length - 1);
      return list[at];
    },
  };
  return {
    io,
    events,
    spawned,
    writes: () => events.filter((e) => e.startsWith("write:")),
    signals: () => events.filter((e) => e.startsWith("signal:")),
  };
}

const START: StartOpts = {
  node: "/opt/node/bin/node",
  root: PKG,
  range: { uidBase: 2000, slots: 3 },
  id: "id-6c3",
};
const hung = (ms: number) => sleep(ms).then(() => "hung" as const);

test("6c.P03 B2: startHelper spawns the helper's argv with an empty environment and returns the helper after hello", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({});
  const h = await startHelper(START, f.io);
  assert.ok(!isRefusal(h), show(h));
  assert.equal(f.spawned.length, 1, "one spawn, so the interception fired");
  const s = f.spawned[0];
  assert.ok(s);
  const head = helperArgv(SPARE);
  assert.deepEqual(s.argv.slice(0, head.length), head, "setpriv's options first");
  assert.equal(s.argv[head.length], START.node);
  assert.deepEqual(s.argv.slice(-5), ["restact-helper", "1", "2000", "3", "id-6c3"]);
  for (const flag of [
    "--permission",
    "--no-addons",
    "--disallow-code-generation-from-strings",
    "--openssl-config=/dev/null",
    "--max-old-space-size=32",
  ]) {
    assert.ok(s.argv.includes(flag), flag);
  }
  // The two paths the program reads and no others: its own file and the pure module it imports.
  const entry = join(PKG, "src", "node", "process", "helper.ts");
  const pure = join(PKG, "src", "process", "uid.ts");
  assert.deepEqual(
    s.argv.filter((a) => a.startsWith("--allow-fs-read=")),
    ["--allow-fs-read=" + entry, "--allow-fs-read=" + pure],
  );
  assert.ok(existsSync(entry) && existsSync(pure), "both paths exist on disk");
  assert.equal(
    s.argv[s.argv.length - 6],
    entry,
    "the helper's entry comes before the program's words",
  );
  assert.deepEqual(s.env, {}, "an empty environment");
  assert.equal(h.pid, 424242);
  assert.equal(h.startTime, 123n);
});

test("6c.P03 B2: startHelper reads the helper's ids and capability sets after hello and before the first kill line", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({});
  const h = await startHelper(START, f.io);
  assert.ok(!isRefusal(h), show(h));
  assert.deepEqual(await h.kill(1), { ok: true });
  const at = (e: string) => f.events.indexOf(e);
  assert.ok(
    at("line:hello") >= 0 && at("status") > at("line:hello"),
    "status after hello: " + f.events.join(","),
  );
  assert.ok(
    at("write:1\n") > at("status"),
    "the kill line after the status: " + f.events.join(","),
  );
  assert.equal(f.events.filter((e) => e === "status").length, 1);
});

test("6c.P03 B2: a helper whose status shows other ids or sets gets a uid-state refusal, no kill line, and is ended", async () => {
  const { startHelper } = await uidMod();
  const cases: [string, (s: Status) => Status, string][] = [
    // setpriv ignores a failure of its ambient step: the sets then differ from what the argv asked for.
    ["ambient empty", (s) => ({ ...s, capAmb: 0n }), "cap-amb"],
    ["ambient wider", (s) => ({ ...s, capAmb: 0x1e0n }), "cap-amb"],
    ["effective wider", (s) => ({ ...s, capEff: 0x1e0n }), "cap-eff"],
    ["bounding wider", (s) => ({ ...s, capBnd: 0x1ffffffffffn }), "cap-bnd"],
    ["inheritable empty", (s) => ({ ...s, capInh: 0n }), "cap-inh"],
    ["effective uid 0", (s) => ({ ...s, uid: [SPARE, 0, SPARE, SPARE] }), "uid-effective"],
    ["a group left", (s) => ({ ...s, groups: [0] }), "groups"],
    ["new privs allowed", (s) => ({ ...s, noNewPrivs: 0 }), "no-new-privs"],
  ];
  for (const [name, change, check] of cases) {
    const f = fakeIo({ status: (p) => change(goodStatus(p)) });
    const r = await startHelper(START, f.io);
    assert.ok(isRefusal(r), name + ": " + show(r));
    assert.equal(r.code, "uid-state", name);
    assert.equal(r.values.check, check, name);
    assert.deepEqual(f.writes(), [], name + ": no byte, kill line included, reached the helper");
    assert.deepEqual(
      f.signals(),
      ["signal:SIGKILL"],
      name + ": the helper is ended by SIGKILL to its group",
    );
    // The pure judge agrees, so the table cannot drift from it.
    const judged = judgeIdState(
      change(goodStatus(1)),
      { id: SPARE, caps: HELPER_CAPS, ppid: process.pid },
      "helper",
    );
    assert.equal((judged?.values as { check?: unknown } | undefined)?.check, check, name);
  }
});

test("6c.P03 B2: a helper whose status cannot be read gets a helper-start refusal, no kill line, and is ended", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({ status: () => undefined });
  const r = await startHelper(START, f.io);
  assert.ok(isRefusal(r), show(r));
  assert.equal(r.code, "helper-start");
  assert.deepEqual(f.writes(), []);
  assert.deepEqual(f.signals(), ["signal:SIGKILL"]);
});

test("6c.P03 B2: no hello within helloMs is helper-start and the helper is ended", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({ hello: false });
  const r = await startHelper({ ...START, helloMs: 50 }, f.io);
  assert.ok(isRefusal(r), show(r));
  assert.equal(r.code, "helper-start");
  assert.deepEqual(f.signals(), ["signal:SIGKILL"]);
  assert.deepEqual(f.writes(), []);
});

for (const name of ["helloMs", "replyMs"] as const) {
  test(`6c.P03 B2: an inherited ${name} shortens no wait for the helper`, async () => {
    const { startHelper } = await uidMod();
    const f = fakeIo({ lineDelayMs: 30 });
    const r = await pollutedAsync(name, 1, async () => {
      const h = await startHelper(START, f.io);
      return isRefusal(h) ? h : await h.kill(1);
    });
    assert.deepEqual(r, { ok: true });
  });
}

test("6c.P03 B2: a hello timeout carries the helper's first stderr line as raw", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({ hello: false, stderr: "boom" });
  const r = await startHelper({ ...START, helloMs: 50 }, f.io);
  assert.ok(isRefusal(r), show(r));
  assert.equal(r.values.status, "timeout");
  assert.equal(r.values.step, "hello");
  assert.equal(r.raw, "boom");
});

test("6c.P03 B2: a first line that is not hello is helper-start and the helper is ended before its status is read", async () => {
  const { startHelper } = await uidMod();
  for (const first of ["hello!", "killed 0", "refuse self", "end", "\u{0}", "hello extra"]) {
    const f = fakeIo({ hello: first });
    const r = await startHelper({ ...START, helloMs: 2000 }, f.io);
    assert.ok(isRefusal(r), first + ": " + show(r));
    assert.equal(r.code, "helper-start", first);
    // The helper's own reason shows; any other first line is "not hello".
    assert.equal(r.values.status, first === "refuse self" ? "refuse self" : "not hello", first);
    assert.equal(r.values.step, "hello", first);
    assert.deepEqual(f.writes(), [], first);
    assert.ok(f.events.includes("exit"), "the helper is ended for " + JSON.stringify(first));
    assert.ok(!f.events.includes("status"), "no status is trusted after a wrong first line");
  }
});

test("6c.P03 B2: a helper that exits before hello is helper-start without waiting out helloMs", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({ hello: false, exitAtSpawn: { code: 2, signal: null } });
  const r = await Promise.race([startHelper({ ...START, helloMs: 5000 }, f.io), hung(2000)]);
  assert.notEqual(r, "hung", "the exit ends the wait");
  assert.ok(typeof r !== "string" && isRefusal(r), show(r));
  assert.equal(r.code, "helper-start");
});

test("6c.P03 B2: Helper.kill is helper-start on a reply it cannot read, a refuse, the wrong slot or an exit, and the helper is ended", async () => {
  const { startHelper } = await uidMod();
  const bad: [
    string,
    (slot: string) => string[],
    ((slot: string) => Exit | undefined) | undefined,
  ][] = [
    ["unparsable", () => ["killed"], undefined],
    ["a third word", (s) => ["killed " + s + " 2"], undefined],
    ["a leading zero", (s) => ["killed 0" + s], undefined],
    ["the wrong slot", () => ["killed 2"], undefined],
    ["end at once", () => ["end"], undefined],
    ["garbage", () => ["\u{0}\u{1}"], undefined],
    ["an exit with no reply", () => [], () => ({ code: 1, signal: null })],
  ];
  for (const [name, replies, exitAfter] of bad) {
    const f = fakeIo({ replies, exitAfter });
    const h = await startHelper(START, f.io);
    assert.ok(!isRefusal(h), name + ": " + show(h));
    const t0 = Date.now();
    const r = await Promise.race([h.kill(1), hung(3000)]);
    assert.notEqual(r, "hung", name + ": kill settles");
    assert.ok(typeof r !== "string" && isRefusal(r), name + ": " + show(r));
    assert.equal(r.code, "helper-start", name);
    assert.equal(r.values.step, "kill", name);
    // Any fault but a refuse is an immediate SIGKILL to the group: one signal, no wait for an exit.
    assert.deepEqual(f.signals(), ["signal:SIGKILL"], name);
    assert.ok(Date.now() - t0 < 500, name + ": settles in under 500 ms");
    assert.ok(f.events.includes("exit"), name + ": the helper is ended, " + f.events.join(","));
  }
});

test("6c.P03 B2: after a refuse line the host waits for the helper's own exit and sends no signal", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({
    replies: () => ["refuse slot"],
    exitAfter: () => ({ code: 2, signal: null }),
  });
  const h = await startHelper(START, f.io);
  assert.ok(!isRefusal(h), show(h));
  const r = await h.kill(1);
  assert.ok(isRefusal(r), show(r));
  assert.equal(r.values.status, "refuse slot");
  assert.deepEqual(f.signals(), [], "the helper's exit 2 is not overtaken by a signal");
  assert.deepEqual(await h.exited, { code: 2, signal: null });
});

test("6c.P03 B2: a refuse line whose helper does not exit gets one SIGKILL after 1 s, and a later kill writes nothing", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({ replies: () => ["refuse euid"] });
  const h = await startHelper(START, f.io);
  assert.ok(!isRefusal(h), show(h));
  const t0 = Date.now();
  const r = await Promise.race([h.kill(1), hung(2500)]);
  assert.notEqual(r, "hung");
  assert.ok(typeof r !== "string" && isRefusal(r), show(r));
  assert.ok(Date.now() - t0 < 1500, "settles in under 1.5 s");
  assert.deepEqual(f.signals(), ["signal:SIGKILL"]);
  const again = await h.kill(0);
  assert.ok(isRefusal(again) && again.code === "helper-start", show(again));
  assert.equal(again.values.step, "kill");
  assert.deepEqual(f.writes(), ["write:1\n"], "a kill after a refuse writes nothing");
});

test("6c.P03 B2: Helper.kill takes a whole number from 0 and writes nothing for any other value", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({});
  const h = await startHelper(START, f.io);
  assert.ok(!isRefusal(h), show(h));
  for (const slot of ["0\n1", -1, 1.5, Number.NaN, 2 ** 53, Number.POSITIVE_INFINITY]) {
    await assert.rejects(async () => h.kill(slot as never), TypeError, String(slot));
  }
  assert.deepEqual(f.writes(), []);
  assert.deepEqual(await h.kill(2), { ok: true });
  assert.deepEqual(f.writes(), ["write:2\n"]);
});

test("6c.P03 B2: startHelper reads the start time before and after the status, and a changed one is helper-start with no kill line", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({ startTimes: [123n, 124n] });
  const r = await startHelper(START, f.io);
  assert.ok(isRefusal(r), show(r));
  assert.equal(r.code, "helper-start");
  assert.equal(r.values.step, "start-time");
  assert.deepEqual(f.writes(), []);
  assert.deepEqual(f.signals(), ["signal:SIGKILL"]);
  const at = (e: string) => f.events.indexOf(e);
  assert.ok(at("start-time") < at("status"), "one read before the status: " + f.events.join(","));
  const same = fakeIo({ startTimes: [123n] });
  const h = await startHelper(START, same.io);
  assert.ok(!isRefusal(h), show(h));
  assert.equal(h.startTime, 123n);
  assert.equal(same.events.filter((e) => e === "start-time").length, 2, "one read each side");
  const gone = fakeIo({ startTimes: [] });
  const none = await startHelper(START, gone.io);
  assert.ok(isRefusal(none) && none.values.step === "start-time", show(none));
});

test("6c.P03 B2: startHelper with 0 slots, more than MAX_PROCESSES or no whole number throws a TypeError and spawns nothing", async () => {
  const { startHelper } = await uidMod();
  for (const slots of [MAX_PROCESSES + 1, 0, -1, 1.5]) {
    const f = fakeIo({});
    await assert.rejects(
      startHelper({ ...START, range: { uidBase: 2000, slots } }, f.io),
      TypeError,
      String(slots),
    );
    assert.equal(f.spawned.length, 0, "nothing spawns for " + slots);
  }
});

test("6c.P03 B2: Helper.kill writes the line it is given, so the helper's own check is the guard", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({
    replies: () => ["refuse slot"],
    exitAfter: () => ({ code: 2, signal: null }),
  });
  const h = await startHelper(START, f.io);
  assert.ok(!isRefusal(h));
  const r = await h.kill(9);
  assert.deepEqual(f.writes(), ["write:9\n"]);
  assert.ok(isRefusal(r) && r.code === "helper-start", show(r));
  assert.deepEqual(f.signals(), [], "the helper's own exit 2 comes first");
  assert.deepEqual(await h.exited, { code: 2, signal: null });
});

test("6c.P03 B2: Helper.close ends the helper's input, waits for end and exit 0, and sends no signal", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({});
  const h = await startHelper(START, f.io);
  assert.ok(!isRefusal(h));
  assert.notEqual(
    await Promise.race([h.close().then(() => "done"), hung(3000)]),
    "hung",
    "close settles",
  );
  assert.ok(f.events.includes("stdin-end"), f.events.join(","));
  assert.deepEqual(f.signals(), []);
  assert.deepEqual(await h.exited, { code: 0, signal: null });
  assert.deepEqual(await h.close(), { ok: true }, "a second close gives the same result");
});

test("6c.P03 B2: Helper.close is bounded, resolves a helper-start refusal for a helper that does not end well, and ends it by SIGKILL", async () => {
  const { startHelper } = await uidMod();
  const cases: [string, "silent" | "end1"][] = [
    ["no reply", "silent"],
    ["end, then exit 1", "end1"],
  ];
  for (const [name, onEnd] of cases) {
    const f = fakeIo({ onEnd });
    const h = await startHelper({ ...START, replyMs: 100 }, f.io);
    assert.ok(!isRefusal(h), show(h));
    const t0 = Date.now();
    const r = await Promise.race([h.close(), hung(2500)]);
    assert.notEqual(r, "hung", name + ": close settles");
    assert.ok(typeof r !== "string" && "code" in r, name + ": " + show(r));
    assert.equal(r.code, "helper-start", name);
    assert.equal(r.values.step, "close", name);
    assert.ok(Date.now() - t0 < 1500, name);
    assert.ok(f.events.includes("exit"), name + ": the helper is ended");
  }
});

test("6c.P03 B2: Helper.close after a failed kill gives the refusal and sends no second signal", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({ replies: () => ["killed 2"] });
  const h = await startHelper(START, f.io);
  assert.ok(!isRefusal(h), show(h));
  assert.ok(isRefusal(await h.kill(1)));
  const r = await h.close();
  assert.ok("code" in r && r.code === "helper-start", show(r));
  assert.deepEqual(f.signals(), ["signal:SIGKILL"]);
});

test("6c.P03 B2: a slots count above MAX_PROCESSES gives exit 2 and no id change, and the largest count is read", async () => {
  const { runHelper } = await program();
  const f = fakeSys({ real: 2000 + MAX_PROCESSES + 1, input: ["0"] });
  const argv = ["restact-helper", "1", "2000", String(MAX_PROCESSES + 1), "id"];
  assert.equal(await runHelper(argv, f.sys), 2);
  assert.deepEqual(f.events, ['write "refuse args\\n"']);
  assert.equal(f.pulled(), 0);
  const ok = fakeSys({ real: 2000 + MAX_PROCESSES, input: ["0"] });
  const top = ["restact-helper", "1", "2000", String(MAX_PROCESSES), "id"];
  assert.equal(await runHelper(top, ok.sys), 0, "1024 slots is accepted");
  assert.equal(ok.kills(), 1 + MAX_PROCESSES, "one line, then one kill of each slot");
});

test("6c.P03 B2: a stdin error is read as end of file: each slot is swept, nothing more is written, exit 2", async () => {
  const { runHelper } = await program();
  const f = fakeSys({ real: SPARE, input: ["1"], inputError: true });
  assert.equal(await runHelper(ARGV, f.sys), 2);
  assert.equal(f.kills(), 1 + 3, "the line's kill, then one kill of each of the 3 slots");
  assert.deepEqual(wrote(f), [hello, 'write "killed 1\\n"'], "no end line after a failed stream");
  assert.equal(f.unsafeKills(), 0);
  const last = f.events.filter((e) => e.startsWith("seteuid")).at(-1);
  assert.equal(last, "seteuid " + SPARE, "the spare euid is back");
});

test("6c.P03 B2: a failed write of a reply sweeps each slot before the exit and reads no further line", async () => {
  const { runHelper } = await program();
  const f = fakeSys({
    real: SPARE,
    input: ["1", "0"],
    writeFails: (text) => text.startsWith("killed"),
  });
  assert.equal(await runHelper(ARGV, f.sys), 2);
  assert.equal(f.kills(), 1 + 3, "the line's kill, then one kill of each of the 3 slots");
  assert.equal(f.pulled(), 1, "no line is read once the host is gone");
  assert.ok(!f.events.some((e) => e.includes("end")), "no end line");
  assert.equal(f.unsafeKills(), 0);
});

// ---- 6c.P03 B2: the line readers ----

const chunks = (...parts: (string | Buffer)[]): AsyncIterable<Buffer> => ({
  async *[Symbol.asyncIterator]() {
    for (const p of parts) yield Buffer.from(p);
  },
});
const collect = async (it: AsyncIterable<string>): Promise<string[]> => {
  const out: string[] = [];
  for await (const l of it) out.push(l);
  return out;
};

test("6c.P03 B2: linesOf yields a whole line, a line split across chunks, and a NUL as it came", async () => {
  const { linesOf } = await program();
  assert.deepEqual(await collect(linesOf(chunks("0\n1\n"))), ["0", "1"]);
  assert.deepEqual(await collect(linesOf(chunks("1", "2\n", "3\n"))), ["12", "3"]);
  const nul = await collect(linesOf(chunks("1\0\n")));
  assert.deepEqual(nul, ["1\0"]);
  const { parseSlotLine } = await wire();
  assert.equal(parseSlotLine(nul[0] ?? ""), undefined, "the program refuses it");
});

test("6c.P03 B2: linesOf yields no partial line at end of file, and one cut value for a line with no end", async () => {
  const { linesOf } = await program();
  assert.deepEqual(await collect(linesOf(chunks("0\n1"))), ["0"], "the partial 1 is not a line");
  const big = await collect(linesOf(chunks("a".repeat(1024 * 1024), "0\n")));
  assert.equal(big.length, 1);
  assert.equal(big[0]?.length, 129, "a 1 MiB chunk with no newline gives one 129-character value");
  const { parseSlotLine } = await wire();
  assert.equal(parseSlotLine(big[0] ?? ""), undefined);
});

test("6c.P03 B2: lineQueue gives lines in order, a partial line at the end, and cuts a line with no end", async () => {
  const { lineQueue } = await uidMod();
  const q = lineQueue(() => assert.fail("no overflow"));
  q.push(Buffer.from("killed 1\nen"));
  q.push(Buffer.from("d\nlast"));
  q.end();
  assert.deepEqual(await collect(q.lines), ["killed 1", "end", "last"]);
  const long = lineQueue(() => assert.fail("no overflow"));
  long.push(Buffer.from("x".repeat(1024 * 1024)));
  long.end();
  const got = await collect(long.lines);
  assert.equal(got.length, 1);
  assert.equal(got[0]?.length, 129);
});

test("6c.P03 B2: lineQueue past 64 lines calls overflow once, empties the queue and answers no later read from it", async () => {
  const { lineQueue } = await uidMod();
  let calls = 0;
  const q = lineQueue(() => {
    calls++;
  });
  q.push(Buffer.from("killed 0\n".repeat(65)));
  assert.equal(calls, 1, "overflow once");
  q.push(Buffer.from("killed 1\n"));
  q.end();
  assert.equal(calls, 1, "once for the queue");
  assert.deepEqual(await collect(q.lines), [], "no queued line answers a later kill");
  const at = lineQueue(() => assert.fail("no overflow"));
  at.push(Buffer.from("killed 0\n".repeat(64)));
  at.end();
  assert.equal((await collect(at.lines)).length, 64, "64 lines are the bound, not an overflow");
});

// ---- 6c.P03 B2: the spawn wrapper ----

type FakeProc = EventEmitter & {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
};
const fakeProc = (): FakeProc =>
  Object.assign(new EventEmitter(), {
    pid: 4242,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });

test("6c.P03 B2: helperChild signals the group of its pid until the exit event and never after it", async () => {
  const { helperChild } = await uidMod();
  const calls: string[] = [];
  const proc = fakeProc();
  const child = helperChild(proc as unknown as ChildProcess, (pid, signal) => {
    calls.push(pid + " " + signal);
  });
  assert.equal(child.pid, 4242);
  child.kill("SIGKILL");
  assert.deepEqual(calls, ["-4242 SIGKILL"]);
  // The reap has happened: the pid may be reused before 'close', so nothing is signalled.
  proc.emit("exit", 0, null);
  child.kill("SIGKILL");
  proc.stdout.emit("data", Buffer.from("killed 0\n".repeat(65)));
  assert.deepEqual(calls, ["-4242 SIGKILL"], "no signal after exit");
  proc.emit("close", 0, null);
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

test("6c.P03 B2: helperChild signals the group once when more than 64 lines wait", async () => {
  const { helperChild } = await uidMod();
  const calls: string[] = [];
  const proc = fakeProc();
  const child = helperChild(proc as unknown as ChildProcess, (pid, signal) => {
    calls.push(pid + " " + signal);
  });
  proc.stdout.emit("data", Buffer.from("killed 0\n".repeat(65)));
  assert.deepEqual(calls, ["-4242 SIGKILL"]);
  assert.deepEqual(await collect(child.lines), []);
});

test("6c.P03 B2: a spawn that fails (a path that does not exist) throws and leaves no uncaught error", async () => {
  const { realHelperIo } = await uidMod();
  const seen: unknown[] = [];
  const on = (err: unknown) => seen.push(err);
  process.on("uncaughtException", on);
  try {
    // Nothing runs: the path does not exist. The wrapper's contract is a throw, which startHelper answers with helper-start.
    assert.throws(() => realHelperIo().spawn(["/nonexistent/restact-6c3"], {}));
    // The 'error' event of a failed spawn arrives on the next tick; two ticks later it must have had a listener.
    await sleep(0);
    await sleep(50);
  } finally {
    process.off("uncaughtException", on);
  }
  assert.deepEqual(seen, [], "no uncaught exception: " + show(seen));
});

// ---- 6c.P03 B2: close, the helper's stderr and the helper's first write ----

test("6c.P03 B2: a refuse line at close keeps its reason, waits for the helper's exit and sends no signal", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({ onEnd: "refuse" });
  const h = await startHelper({ ...START, replyMs: 200 }, f.io);
  assert.ok(!isRefusal(h), show(h));
  const r = await h.close();
  assert.ok(isRefusal(r), show(r));
  assert.equal(r.code, "helper-start");
  assert.equal(r.values.status, "refuse euid");
  assert.equal(r.values.step, "close");
  assert.deepEqual(f.signals(), [], "the helper's own exit 2 is not overtaken by a signal");
  assert.deepEqual(await h.exited, { code: 2, signal: null });
});

test("6c.P03 B2: close waits for replyMs plus 10 ms a slot, and not longer, for a helper that never answers", async () => {
  const { startHelper, CLOSE_SLOT_MS } = await uidMod();
  assert.equal(CLOSE_SLOT_MS, 10);
  const f = fakeIo({ onEnd: "silent" });
  // The bound is 200 + 3 * 10 = 230 ms; a bound of replyMs alone ends at 200 ms, two bounds in a row at 460 ms.
  const h = await startHelper({ ...START, replyMs: 200 }, f.io);
  assert.ok(!isRefusal(h), show(h));
  const t0 = Date.now();
  const r = await h.close();
  const took = Date.now() - t0;
  assert.ok(isRefusal(r), show(r));
  assert.equal(r.values.status, "timeout");
  assert.equal(r.values.step, "close");
  assert.ok(took >= 225, "waited past replyMs: " + took);
  assert.ok(took < 400, "no longer than the bound: " + took);
  assert.deepEqual(f.signals(), ["signal:SIGKILL"]);
});

test("6c.P03 B2: close takes an end and an exit that arrive after replyMs and within the bound", async () => {
  const { startHelper } = await uidMod();
  // 9 slots (spare 2003, as goodStatus has it): the bound is 200 + 9 * 10 = 290 ms; the answer comes at 250 ms.
  const f = fakeIo({ endDelayMs: 250 });
  const h = await startHelper({ ...START, range: { uidBase: 1994, slots: 9 }, replyMs: 200 }, f.io);
  assert.ok(!isRefusal(h), show(h));
  assert.deepEqual(await h.close(), { ok: true });
  assert.deepEqual(f.signals(), []);
});

test("6c.P03 B2: an end with no exit is a close-step refusal after the bound and one SIGKILL", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({ onEnd: "no-exit" });
  const h = await startHelper({ ...START, replyMs: 100 }, f.io);
  assert.ok(!isRefusal(h), show(h));
  const t0 = Date.now();
  const r = await Promise.race([h.close(), hung(2500)]);
  assert.notEqual(r, "hung", "close settles");
  assert.ok(typeof r !== "string" && isRefusal(r), show(r));
  assert.equal(r.values.status, "no exit");
  assert.equal(r.values.step, "close");
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(f.signals(), ["signal:SIGKILL"], "one signal");
});

// #674: the close's own bound (replyMs + 10 ms a slot) is the one limit on end of file to exit.
test("6c.P03 B2 #674: a helper that exits 1.3 s after end of file, inside a 2.03 s bound, closes ok with no signal", async () => {
  const { startHelper } = await uidMod();
  // Bound 2000 + 3 * 10 = 2030 ms; the exit at 1300 ms is past 1 s and 730 ms inside the bound.
  const f = fakeIo({ exitDelayMs: 1_300 });
  const h = await startHelper({ ...START, replyMs: 2_000 }, f.io);
  assert.ok(!isRefusal(h), show(h));
  assert.deepEqual(await h.close(), { ok: true });
  assert.ok(f.events.includes("stdin-end"), "the end of input was sent: the interception fired");
  assert.deepEqual(f.signals(), []);
});

test("6c.P03 B2 #674: reapUid takes a close that exits 1.3 s after end of file inside the bound: no refusal", async () => {
  const { startHelper, reapUid } = await uidMod();
  const f = fakeIo({ exitDelayMs: 1_300 });
  const h = await startHelper({ ...START, replyMs: 2_000 }, f.io);
  assert.ok(!isRefusal(h), show(h));
  const r = await reapUid(
    { helper: h, slots: [], range: { uidBase: 1994, slots: 3 }, spawned: [] },
    { holders: () => [] },
  );
  assert.ok(f.events.includes("stdin-end"), "the close was asked: the interception fired");
  assert.equal(
    r.refusal,
    undefined,
    "the proof's close check adds a limit of its own: " + show(r.refusal),
  );
  assert.deepEqual(f.signals(), []);
});

test("6c.P03 B2 #674: reapUid fails a helper the close had to SIGKILL as helper-start at step close", async () => {
  const { startHelper, reapUid } = await uidMod();
  const f = fakeIo({ onEnd: "no-exit" });
  const h = await startHelper({ ...START, replyMs: 100 }, f.io);
  assert.ok(!isRefusal(h), show(h));
  const r = await reapUid(
    { helper: h, slots: [], range: { uidBase: 1994, slots: 3 }, spawned: [] },
    { holders: () => [] },
  );
  assert.deepEqual(
    f.signals(),
    ["signal:SIGKILL"],
    "the close fell back to SIGKILL: the interception fired",
  );
  assert.equal(r.refusal?.code, "helper-start");
  assert.equal(r.refusal?.values["step"], "close");
  assert.equal(r.refusal?.values["status"], "no exit");
});

test("6c.P03 B2: a kill after a successful close writes nothing and says the helper ended", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({});
  const h = await startHelper(START, f.io);
  assert.ok(!isRefusal(h), show(h));
  assert.deepEqual(await h.close(), { ok: true });
  const r = await h.kill(1);
  assert.ok(isRefusal(r), show(r));
  assert.equal(r.values.status, "ended");
  assert.equal(r.values.step, "kill");
  assert.deepEqual(f.writes(), []);
  assert.deepEqual(f.signals(), []);
});

// Helper.abandon: a proof that finds another pool's processes in its range must not sweep the range, so
// it ends its own helper without an end of file, which would start the helper's kill of every slot.
test("6c.P03 B2: Helper.abandon sends one SIGKILL to the helper's group, no kill line and no end of file", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({});
  const h = await startHelper(START, f.io);
  assert.ok(!isRefusal(h), show(h));
  assert.notEqual(
    await Promise.race([h.abandon().then(() => "done"), hung(3000)]),
    "hung",
    "abandon settles",
  );
  assert.deepEqual(f.signals(), ["signal:SIGKILL"], "one signal, the group's");
  assert.deepEqual(f.writes(), [], "no kill line");
  assert.ok(!f.events.includes("stdin-end"), "no end of file: " + f.events.join(","));
  assert.deepEqual(await h.exited, { code: null, signal: "SIGKILL" });
});

test("6c.P03 B2: after Helper.abandon a kill and a close are helper-start refusals that write and signal nothing", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({});
  const h = await startHelper(START, f.io);
  assert.ok(!isRefusal(h), show(h));
  await h.abandon();
  const k = await h.kill(1);
  const c = await h.close();
  for (const [name, r] of [
    ["kill", k],
    ["close", c],
  ] as const) {
    assert.ok(isRefusal(r), name + ": " + show(r));
    assert.equal(r.code, "helper-start", name);
    assert.equal(r.values.status, "abandoned", name);
    assert.equal(r.values.step, "close", name);
  }
  assert.deepEqual(f.writes(), [], "nothing was written");
  assert.ok(!f.events.includes("stdin-end"), "no end of file: " + f.events.join(","));
  assert.deepEqual(f.signals(), ["signal:SIGKILL"], "no second signal");
});

test("6c.P03 B2: Helper.abandon twice sends one signal", async () => {
  const { startHelper } = await uidMod();
  const f = fakeIo({});
  const h = await startHelper(START, f.io);
  assert.ok(!isRefusal(h), show(h));
  await h.abandon();
  await h.abandon();
  assert.deepEqual(f.signals(), ["signal:SIGKILL"]);
});

test("6c.P03 B2: Helper.abandon does not wait behind a kill that waits for its reply, and that kill settles as a refusal", async () => {
  const { startHelper } = await uidMod();
  // The fake answers no kill line, so the kill is pending when abandon is asked.
  const f = fakeIo({ replies: () => [] });
  const h = await startHelper({ ...START, replyMs: 5_000 }, f.io);
  assert.ok(!isRefusal(h), show(h));
  const pending = h.kill(1);
  const t0 = Date.now();
  assert.notEqual(
    await Promise.race([h.abandon().then(() => "done"), hung(1500)]),
    "hung",
    "abandon settles while a kill waits",
  );
  assert.ok(Date.now() - t0 < 1_000, "abandon took " + String(Date.now() - t0) + " ms");
  const r = await Promise.race([pending, hung(2000)]);
  assert.notEqual(r, "hung", "the pending kill settles");
  assert.ok(typeof r !== "string" && isRefusal(r), show(r));
  assert.equal(r.code, "helper-start");
  assert.deepEqual(f.signals(), ["signal:SIGKILL"], "one signal");
});

test("6c.P03 B2: the helper's first stderr line is the raw line of a refusal at spawn-time steps and of no other", async () => {
  const { startHelper } = await uidMod();
  const cases: [string, Parameters<typeof fakeIo>[0], string][] = [
    ["an exit before hello", { hello: false, exitAtSpawn: { code: 1, signal: null } }, "exit 1"],
    ["a refuse line", { hello: "refuse self" }, "refuse self"],
    ["not hello", { hello: "killed 0" }, "not hello"],
  ];
  for (const [name, base, status] of cases) {
    const f = fakeIo({ ...base, stderr: "boom" });
    const r = await startHelper({ ...START, helloMs: 2000 }, f.io);
    assert.ok(isRefusal(r), name + ": " + show(r));
    assert.equal(r.values.status, status, name);
    assert.equal(r.values.step, "hello", name);
    assert.equal(r.raw, "boom", name);
  }
  const none = await startHelper({ ...START, helloMs: 2000 }, fakeIo({ hello: "killed 0" }).io);
  assert.ok(isRefusal(none) && none.raw === undefined, "no stderr, no raw: " + show(none));
  const quiet = await startHelper(
    { ...START, helloMs: 2000 },
    fakeIo({ hello: "killed 0", stderr: "" }).io,
  );
  assert.ok(isRefusal(quiet) && quiet.raw === undefined, "an empty line is no raw: " + show(quiet));
  const k = fakeIo({ replies: () => ["killed 2"], stderr: "boom" });
  const h = await startHelper(START, k.io);
  assert.ok(!isRefusal(h), show(h));
  const r = await h.kill(1);
  assert.ok(isRefusal(r) && r.values.step === "kill", show(r));
  assert.equal(r.raw, undefined, "a kill-step refusal carries no raw line");
});

test("6c.P03 B2: helperChild keeps the first line of stderr, at most 256 bytes, and stops reading at its end", async () => {
  const { helperChild } = await uidMod();
  const child = (proc: FakeProc) => helperChild(proc as unknown as ChildProcess, () => {});
  const a = fakeProc();
  const ca = child(a);
  assert.equal(ca.stderrLine?.(), undefined, "nothing yet");
  a.stderr.emit("data", Buffer.from("bo"));
  a.stderr.emit("data", Buffer.from("om\nmore\n"));
  a.stderr.emit("data", Buffer.from("later\n"));
  assert.equal(ca.stderrLine?.(), "boom");
  // A megabyte with no newline: the line is cut at 256 bytes and nothing later is kept.
  const b = fakeProc();
  const cb = child(b);
  b.stderr.emit("data", Buffer.from("x".repeat(1024 * 1024)));
  assert.equal(cb.stderrLine?.(), "x".repeat(256));
  b.stderr.emit("data", Buffer.from("y\n"));
  assert.equal(cb.stderrLine?.(), "x".repeat(256), "the read ended at the bound");
  // A line that has not ended yet is what the child shows so far.
  const c = fakeProc();
  const cc = child(c);
  c.stderr.emit("data", Buffer.from("partial"));
  assert.equal(cc.stderrLine?.(), "partial");
});

test("6c.P03 B2: helperChild handles an error event of stdin, so a write to a dead helper raises nothing", async () => {
  const { helperChild } = await uidMod();
  const proc = fakeProc();
  const child = helperChild(proc as unknown as ChildProcess, () => {});
  // Node reports a write to an ended or destroyed stream as an 'error' event, not a throw.
  assert.ok(proc.stdin.listenerCount("error") > 0, "an error listener is on stdin");
  let thrown: unknown;
  try {
    child.stdin.write("0\n");
    proc.stdin.emit("error", new Error("write EPIPE"));
  } catch (e) {
    thrown = e;
  }
  assert.equal(thrown, undefined, "no uncaught stream error: " + String(thrown));
  proc.emit("close", 1, null);
  assert.deepEqual(await child.exited, { code: 1, signal: null });
});

test("6c.P03 B2: helperChild handles an error event of stdin before it can throw on a missing pipe", async () => {
  const { helperChild } = await uidMod();
  const proc = fakeProc();
  Object.assign(proc, { pid: undefined });
  assert.throws(() => helperChild(proc as unknown as ChildProcess, () => {}), /did not start/);
  assert.ok(proc.stdin.listenerCount("error") > 0, "an error listener is on stdin");
});

test("6c.P03 B2: a failed write of hello ends the program with exit 2 and no kill", async () => {
  const { runHelper } = await program();
  const f = fakeSys({ real: SPARE, input: ["1"], writeFails: (text) => text.startsWith("hello") });
  assert.equal(await runHelper(ARGV, f.sys), 2);
  assert.equal(f.kills(), 0, "no sweep is due before hello: " + f.events.join(","));
  assert.equal(f.pulled(), 0, "no line is read");
  assert.equal(f.unsafeKills(), 0);
});

// ---- 6c.P04 to P09 K2: the real helper, in a container only ----

// Count: one helper per test, and the slot shells a test names. Slot k's id is uidBase + k; the spare is
// uidBase + slots.
async function withHelper(
  slots: number,
  body: (h: Helper, base: number, mine: Slot[]) => Promise<void>,
  replyMs?: number,
): Promise<void> {
  const base = needUid();
  const mine: Slot[] = [];
  let helper: Helper | undefined;
  let failure: unknown;
  try {
    const { startHelper } = await uidMod();
    const r = await startHelper({
      node: process.execPath,
      root: PKG,
      range: { uidBase: base, slots },
      id: "6c3-" + process.pid + "-" + Date.now(),
      ...(replyMs === undefined ? {} : { replyMs }),
    });
    assert.ok(!isRefusal(r), "the helper starts: " + show(r));
    helper = r;
    await body(r, base, mine);
  } catch (e) {
    failure = e;
  }
  // The end: the helper's end of file (it kills each slot), 1 s, the group SIGKILL of the helper and of each spawned slot
  // while the range is not empty, then the wait of process-leaving.ts over the test's own scan, zombies included.
  let left = "";
  try {
    if (helper) {
      const done = await settled(helper.close(), 2000);
      if (!done || !(await settled(helper.exited, 1000))) killGroup(helper.pid);
    }
    if (holdersOfRange(base, slots + 1).length > 0) {
      for (const s of mine) killGroup(s.child.pid);
    }
    const rest = await waitRangeGone(base, slots + 1);
    if (rest.length > 0) left = JSON.stringify(rest);
  } catch {
    left = JSON.stringify(holdersOfRange(base, slots + 1));
  }
  // The body's own failure comes first; a leftover is the next failure.
  if (failure !== undefined) throw failure;
  assert.equal(left, "", "a process of the range is left, zombies included");
}

const live = (base: number, count: number) => (): true | undefined =>
  holdersOfRange(base, count).some((p) => p.state !== "Z") ? true : undefined;

test(
  "6c.P04 K2: startHelper says hello within 10 s and the host reads the spare, no group, the five sets 0x80, NoNewPrivs 1, PPid the host",
  K2,
  async () => {
    const t0 = Date.now();
    await withHelper(1, async (h, base) => {
      assert.ok(Date.now() - t0 < 10_000, "hello within 10 s");
      const spare = base + 1;
      const s = parseStatus(readFileSync("/proc/" + h.pid + "/status", "utf8"));
      assert.ok(s, "the helper's status is readable");
      assert.deepEqual(
        [...s.uid, ...s.gid],
        Array(8).fill(spare),
        "all eight id fields are the spare",
      );
      assert.deepEqual(s.groups, []);
      for (const set of [s.capInh, s.capPrm, s.capEff, s.capBnd, s.capAmb])
        assert.equal(set, 0x80n);
      assert.equal(s.noNewPrivs, 1);
      assert.equal(s.ppid, process.pid);
      const st = parseStat(readFileSync("/proc/" + h.pid + "/stat", "utf8"));
      assert.equal(h.startTime, st?.startTime, "the start time the host holds is the kernel's");
    });
  },
);

test(
  "6c.P05 K2: after slot 0's shell exits and leaves a sleep, kill(0) leaves no process of the base within 1 s",
  K2,
  async () => {
    await withHelper(1, async (h, base, mine) => {
      await spawnSlot(base, STRAY, mine);
      // The stray must show before the kill, or the test proves nothing.
      await until(live(base, 1), 3000, "the stray sleep of slot 0 to show in /proc");
      assert.deepEqual(await h.kill(0), { ok: true });
      await until(noneOf(base, 1), 1000, "no process of slot 0, zombies included");
    });
  },
);

test(
  "6c.P06 K2: a shell looping in kill -9 -1 under ulimit -t 5 is ended by one kill(0) within 1 s, the helper and the host live",
  K2,
  async () => {
    await withHelper(1, async (h, base, mine) => {
      const looper = await spawnSlot(base, KILLER, mine);
      const pid = looper.child.pid;
      assert.ok(pid !== undefined);
      await until(
        () =>
          holdersOfRange(base, 1).some((p) => p.pid === pid && p.state !== "Z") ? true : undefined,
        3000,
        "the looping shell to show in /proc",
      );
      // The CPU limit ends the loop after 5 s by itself, so the kill must beat 1 s to show it did the work.
      const t0 = Date.now();
      assert.deepEqual(await h.kill(0), { ok: true });
      await until(noneOf(base, 1), 1000, "the looping shell gone, zombies included");
      assert.ok(Date.now() - t0 < 1500, "within 1 s of the kill");
      assert.equal(await settled(h.exited, 200), false, "the helper lives");
      assert.ok(
        parseStatus(readFileSync("/proc/" + h.pid + "/status", "utf8")),
        "the helper is in /proc",
      );
      assert.deepEqual(await h.kill(0), { ok: true }, "the helper still serves a line");
    });
  },
);

test("6c.P07 K2: strays in slots 0 and 1, then kill(0) leaves slot 1's", K2, async () => {
  await withHelper(2, async (h, base, mine) => {
    await spawnSlot(base, STRAY, mine);
    await spawnSlot(base + 1, STRAY, mine);
    await until(live(base, 1), 3000, "slot 0's stray in /proc");
    await until(live(base + 1, 1), 3000, "slot 1's stray in /proc");
    assert.deepEqual(await h.kill(0), { ok: true });
    await until(noneOf(base, 1), 1000, "slot 0 empty");
    assert.ok(live(base + 1, 1)(), "slot 1's stray is untouched by the kill of slot 0");
  });
});

test(
  "6c.P08 K2: end of file with strays in both slots leaves neither, and the helper exits 0 within the close's bound",
  K2,
  async (t) => {
    const { CLOSE_SLOT_MS } = await uidMod();
    // The close's own bound with the reply wait set to END_WAIT_MS; the outer checks add a fixed margin to it.
    const bound = END_WAIT_MS + 2 * CLOSE_SLOT_MS;
    await withHelper(
      2,
      async (h, base, mine) => {
        await spawnSlot(base, STRAY, mine);
        await spawnSlot(base + 1, STRAY, mine);
        await until(live(base, 1), 3000, "slot 0's stray in /proc");
        await until(live(base + 1, 1), 3000, "slot 1's stray in /proc");
        const t0 = Date.now();
        const closed = h.close();
        const result = await closed;
        const took = Date.now() - t0;
        // Shown first, so a slow close still prints its time in the uid job's TAP output (#674).
        t.diagnostic(`helper close ms: ${String(took)}`);
        assert.deepEqual(result, { ok: true }, "the sweep and the exit were clean");
        assert.ok(took <= bound, "the close came within its bound of " + bound + " ms: " + took);
        const exit = await Promise.race([h.exited, sleep(bound).then(() => undefined)]);
        assert.deepEqual(
          exit,
          { code: 0, signal: null },
          "the helper exits 0 within the close's bound",
        );
        assert.ok(Date.now() - t0 < bound + 500);
        await until(noneOf(base, 2), 1000, "neither slot has a process, zombies included");
      },
      END_WAIT_MS,
    );
  },
);

test(
  "6c.P09 K2: the line 9 with 3 slots gives refuse and exit 2, and slot 0's stray is untouched",
  K2,
  async () => {
    await withHelper(3, async (h, base, mine) => {
      await spawnSlot(base, STRAY, mine);
      await until(live(base, 1), 3000, "slot 0's stray in /proc");
      const r = await h.kill(9);
      assert.ok(isRefusal(r) && r.code === "helper-start", show(r));
      const exit = await Promise.race([h.exited, sleep(1000).then(() => undefined)]);
      assert.equal(exit?.code, 2, "exit 2 within 1 s: " + JSON.stringify(exit));
      assert.ok(live(base, 1)(), "slot 0's stray survives the refused line");
    });
  },
);
