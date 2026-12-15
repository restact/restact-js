// The uid preset's helper (ADR 0024 section 8, slice 6c): a Node program that holds CAP_SETUID and nothing else. For a slot
// line it takes the slot's uid as its effective uid, ends every process of that uid with kill(-1, SIGKILL), and takes the
// spare uid back. Its real system calls are built in the main-module entry below and nowhere else; runHelper has no
// default for them, so importing this file starts nothing. Wire and guards: parseHelperLine, planKill in process/uid.ts.
import { writeSync } from "node:fs";
import { MAX_RANGE_SLOTS, parseSlotLine, planKill } from "../../process/uid.ts";

export type HelperSys = {
  getuid(): number;
  geteuid(): number;
  seteuid(id: number): void;
  /** Throws an error with a `code` on failure. */
  kill(pid: number, signal: string): void;
  /** One value a line without its "\n", each at most 128 bytes or malformed. */
  lines: AsyncIterable<string>;
  /** The whole line with its "\n". */
  write(text: string): void;
};

const WIRE_VERSION = "1";
const CANONICAL = /^[1-9][0-9]{0,9}$/;
const MAX_ID = 4294967294;

type Args = { uidBase: number; slots: number; spare: number };

// argv is the program's own words: restact-helper 1 <uidBase> <slots> <id>. The spare is the id after the last slot.
function parseArgs(argv: readonly string[]): Args | undefined {
  const [name, version, base, count, id, ...extra] = argv;
  if (name !== "restact-helper" || version !== WIRE_VERSION || extra.length > 0) return undefined;
  if (base === undefined || count === undefined || !CANONICAL.test(base) || !CANONICAL.test(count))
    return undefined;
  if (id === undefined || !/^[0-9A-Za-z-]{1,64}$/.test(id)) return undefined;
  const uidBase = Number(base);
  const slots = Number(count);
  const spare = uidBase + slots;
  // The host bounds the range the same way, so the end-of-file sweep below runs at most MAX_RANGE_SLOTS kills.
  if (spare > MAX_ID || slots > MAX_RANGE_SLOTS) return undefined;
  return { uidBase, slots, spare };
}

const codeOf = (e: unknown): unknown =>
  typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;

/**
 * Runs the program over sys; resolves the exit code: 0 after "end", 2 after any refuse. When the input stream fails or a
 * reply cannot be written (the host is gone) the program still ends each slot's processes, then exits 2 without "end".
 */
export async function runHelper(argv: readonly string[], sys: HelperSys): Promise<number> {
  let hostGone = false;
  // A failed write means nobody reads the replies; the program carries on to its sweep rather than leave a slot running.
  const say = (text: string): void => {
    try {
      sys.write(text);
    } catch {
      hostGone = true;
    }
  };
  const refuse = (why: string): number => {
    say("refuse " + why + "\n");
    return 2;
  };
  const args = parseArgs(argv);
  if (args === undefined) return refuse("args");
  const { uidBase, slots, spare } = args;
  // Before any byte is read: a helper that is not the spare in both ids must not take any other id's authority.
  if (sys.getuid() !== spare || sys.geteuid() !== spare) return refuse("self");
  say("hello\n");
  // The host starts no slot process before it has read hello, so with no host to read it there is nothing to sweep.
  if (hostGone) return 2;

  // The one place that calls kill(-1): the euid is read back and planKill must accept it first.
  const killSlot = (slot: number): string | undefined => {
    try {
      sys.seteuid(uidBase + slot);
    } catch {
      return "euid";
    }
    const plan = planKill({ slot, slots, uidBase, real: sys.getuid(), euid: sys.geteuid() });
    if (plan.k === "refuse") return plan.why === "slot" ? "slot" : "euid";
    try {
      sys.kill(-1, "SIGKILL");
    } catch (e) {
      // kill(-1) gives ESRCH only when no other process is visible in the namespace, and returns 0 when every target
      // refuses with EPERM; so ESRCH means none is left, and any other error is a failed kill.
      if (codeOf(e) !== "ESRCH") return "kill";
    }
    try {
      sys.seteuid(spare);
    } catch {
      return "euid";
    }
    return sys.geteuid() === spare ? undefined : "euid";
  };

  let streamFailed = false;
  try {
    // With the host gone before the first line, nothing is read.
    const input = hostGone ? [] : sys.lines;
    for await (const line of input) {
      const slot = parseSlotLine(line);
      if (slot === undefined) return refuse("line");
      if (slot >= slots) return refuse("slot");
      const why = killSlot(slot);
      if (why !== undefined) return refuse(why);
      say("killed " + slot + "\n");
      if (hostGone) break;
    }
  } catch {
    streamFailed = true;
  }
  for (let slot = 0; slot < slots; slot++) {
    const why = killSlot(slot);
    if (why !== undefined) return refuse(why);
  }
  if (streamFailed || hostGone) return 2;
  say("end\n");
  return hostGone ? 2 : 0;
}

// Lines from a byte stream. A line past 128 bytes is yielded cut, so the parse refuses it, and nothing more is buffered.
// A last line with no "\n" is not a line and is not yielded.
export async function* linesOf(stream: AsyncIterable<Buffer>): AsyncGenerator<string> {
  let buf = "";
  for await (const chunk of stream) {
    buf += chunk.toString("latin1");
    for (;;) {
      const at = buf.indexOf("\n");
      if (at < 0) break;
      yield buf.slice(0, at);
      buf = buf.slice(at + 1);
    }
    if (buf.length > 128) {
      yield buf.slice(0, 129);
      return;
    }
  }
}

if (import.meta.main) {
  const { getuid, geteuid, seteuid } = process;
  if (getuid === undefined || geteuid === undefined || seteuid === undefined) {
    writeSync(1, "refuse self\n");
    process.exit(2);
  }
  const sys: HelperSys = {
    getuid: () => getuid.call(process),
    geteuid: () => geteuid.call(process),
    seteuid: (id) => seteuid.call(process, id),
    kill: (pid, signal) => {
      process.kill(pid, signal);
    },
    lines: linesOf(process.stdin),
    write: (text) => {
      writeSync(1, text);
    },
  };
  process.exit(await runHelper(process.argv.slice(2), sys));
}
