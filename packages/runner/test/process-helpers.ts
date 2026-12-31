// Shared helpers for the process executor's frame, reader, channel and fuzz tests (ADR 0024 section 3): a seeded PRNG, hex
// builders, a random-value generator over the WIT type shapes, and the hand-written frame builders the golden bytes use.
// Nothing here calls the encoders under test, so a golden never agrees with the encoder by construction.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createDispatch, type Expect, type Verdict } from "../src/dispatch.ts";
import type { FieldType } from "../src/process/wire.ts";
import { plainExports } from "./helpers.ts";

// The reader's raw frame, declared here so the helpers load before the reader exists.
export type RawFrame = { readonly type: number; readonly id: number; readonly body: Uint8Array };

// A 32-bit PRNG (mulberry32). Test code only: a seed and an iteration count make a failing case replayable.
export type Rng = {
  float(): number; // [0, 1)
  int(n: number): number; // [0, n), n up to 2^32
  pick<T>(xs: readonly T[]): T;
  bool(): boolean;
};
export function prng(seed: number): Rng {
  let a = seed >>> 0;
  const float = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    float,
    int: (n) => Math.floor(float() * n),
    pick: (xs) => xs[Math.floor(float() * xs.length)] as never,
    bool: () => float() < 0.5,
  };
}

// Hex. Anything that is not a hex digit (spaces, "|" field separators) is dropped, so a golden can be annotated.
export function hex(s: string): Uint8Array {
  const digits = s.replace(/[^0-9a-fA-F]/g, "");
  assert.equal(digits.length % 2, 0, "odd number of hex digits in: " + s);
  const out = new Uint8Array(digits.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16);
  return out;
}
export const toHex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const norm = (s: string): string => toHex(hex(s));

// Hex-string builders for hand-written bodies. Each returns hex, so a body reads as its layout.
const le = (n: bigint | number, width: number): string => {
  let v = BigInt(n);
  let out = "";
  for (let i = 0; i < width; i++) {
    out += Number(v & 0xffn)
      .toString(16)
      .padStart(2, "0");
    v >>= 8n;
  }
  return out;
};
export const u32h = (n: number): string => le(n, 4);
export const u64h = (n: bigint | number): string => le(n, 8);
export const f64h = (n: number): string => {
  const d = new DataView(new ArrayBuffer(8));
  d.setFloat64(0, n, true);
  return toHex(new Uint8Array(d.buffer));
};
export const strh = (s: string): string => {
  const b = new TextEncoder().encode(s);
  return u32h(b.length) + toHex(b);
};
export const bytesh = (b: ArrayLike<number>): string => u32h(b.length) + toHex(Uint8Array.from(b));
export const listh = (items: readonly string[]): string => u32h(items.length) + items.join("");
export const opth = (inner?: string): string => (inner === undefined ? "00" : "01" + inner);

// A whole frame on the wire: length (u32 LE, the bytes after it), type, id, body.
export function frameBytes(type: number, id: number, bodyHex: string): Uint8Array {
  const body = hex(bodyHex);
  return hex(u32h(5 + body.length) + type.toString(16).padStart(2, "0") + u32h(id) + toHex(body));
}
// A raw frame as the reader hands it to the decoders: the body is a copy of exactly its length.
export function raw(type: number, id: number, bodyHex: string): RawFrame {
  return { type, id, body: hex(bodyHex) };
}
// The inverse of frameBytes, for what an encoder wrote. It checks the header by hand.
export function unframe(bytes: Uint8Array): RawFrame {
  assert.ok(bytes.length >= 9, "a frame is at least 9 bytes, got " + bytes.length);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(
    v.getUint32(0, true),
    bytes.length - 4,
    "the length field must count the bytes after it",
  );
  return { type: bytes[4] as number, id: v.getUint32(5, true), body: bytes.slice(9) };
}

// One message through dispatch as the first message with a job, the way the scheduler hands a decoded message over.
export function verdictOf(message: unknown, expect: Expect = "bytes"): Verdict {
  const d = createDispatch();
  d.begin(expect);
  return d.accept(message, true);
}

// A structure without prototypes: null-prototype records compare equal to plain ones, and bytes are copied out of views.
export function plain(x: unknown): unknown {
  if (x instanceof Uint8Array) return new Uint8Array(x);
  if (Array.isArray(x)) return x.map(plain);
  if (typeof x === "object" && x !== null) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(x)) out[k] = plain((x as Record<string, unknown>)[k]);
    return out;
  }
  return x;
}

// Random values in jco's shapes, from a WIT type or a field type. An absent option is undefined; an absent optional key is left out.
export type Shape = FieldType | { k: string; [key: string]: unknown };
type Gen = { loneSurrogates?: boolean; specialFloats?: boolean };
// ASCII, 2-, 3- and 4-byte UTF-8, a NUL and a byte order mark.
const POOL = [
  "a",
  "Z",
  "0",
  " ",
  "_",
  "é",
  "ß",
  "€",
  "中",
  "😀",
  "𝒳",
  "\x00",
  String.fromCodePoint(0xfeff),
];
const SPECIAL = [0, -0, Infinity, -Infinity, 1.5, 5e-324, 2 ** 53 + 1, -1e308];
export function genString(r: Rng, g: Gen = {}): string {
  const n = r.int(65); // up to 64 code points
  let s = "";
  for (let i = 0; i < n; i++)
    s += g.loneSurrogates && r.int(20) === 0 ? String.fromCharCode(0xd800) : r.pick(POOL);
  return s;
}
export function genBytes(r: Rng): Uint8Array {
  const out = new Uint8Array(r.int(257)); // up to 256
  for (let i = 0; i < out.length; i++) out[i] = r.int(256);
  return out;
}
export function genValue(t: Shape, r: Rng, g: Gen = {}): unknown {
  const x = t as Record<string, unknown> & { k: string };
  switch (x.k) {
    case "u8":
      return r.int(256);
    case "u32":
      return r.int(2 ** 32);
    case "safe":
      return r.int(2 ** 21) * 2 ** 32 + r.int(2 ** 32); // at most 2^53 - 1
    case "u64":
      return (BigInt(r.int(2 ** 32)) << 32n) | BigInt(r.int(2 ** 32));
    case "f64":
      return g.specialFloats && r.int(6) === 0 ? r.pick(SPECIAL) : (r.float() - 0.5) * 1e6;
    case "bool":
      return r.bool();
    case "string":
      return genString(r, g);
    case "bytes":
      return genBytes(r);
    case "void":
      return undefined;
    case "option":
      return r.int(3) === 0 ? undefined : genValue(x.of as Shape, r, g);
    case "list": {
      const n = r.int(9); // up to 8 items
      return Array.from({ length: n }, () => genValue(x.of as Shape, r, g));
    }
    case "tuple":
      return (x.of as Shape[]).map((m) => genValue(m, r, g));
    case "record": {
      const out: Record<string, unknown> = {};
      for (const f of x.fields as { name: string; type: Shape; optional: boolean }[]) {
        if (f.optional && r.int(3) === 0) continue;
        const inner = f.optional && f.type.k === "option" ? (f.type.of as Shape) : f.type;
        out[f.name] = genValue(inner, r, g);
      }
      return out;
    }
    case "variant": {
      const c = r.pick(x.cases as { tag: string; type: Shape | null }[]);
      return c.type === null ? { tag: c.tag } : { tag: c.tag, val: genValue(c.type, r, g) };
    }
    case "enum":
      return r.pick(x.cases as string[]);
    default:
      throw new Error("genValue: unknown type kind " + x.k);
  }
}

// jco's typings, read for each function's return type (dispatch-helpers.ts reads the same files for arguments).
const normText = (t: string) =>
  t
    .replace(/\s+/g, " ")
    .replace(/\bPayload\b/g, "Uint8Array")
    .trim();
const GEN_DIRS = ["../gen/interfaces/", "../gen/wasm_runner/interfaces/"].map((d) =>
  fileURLToPath(new URL(d, import.meta.url)),
);
export function genFiles(): { iface: string; text: string }[] {
  const out: { iface: string; text: string }[] = [];
  for (const dir of GEN_DIRS) {
    for (const file of readdirSync(dir)) {
      const m = /^rest-act-plugin-(\w+)\.d\.ts$/.exec(file);
      if (m) out.push({ iface: m[1] as string, text: readFileSync(dir + file, "utf8") });
    }
  }
  return out;
}
export function witReturns(): { [iface: string]: { [fn: string]: string } } {
  const out: { [iface: string]: { [fn: string]: string } } = {};
  let n = 0;
  for (const { iface, text } of genFiles()) {
    if (iface === "types") continue;
    for (const line of plainExports(text).split("\n")) {
      const f = /^export function (\w+)\((.*)\): (.+);$/.exec(line);
      // host.log is the runner's own stub, never on the wire.
      if (!f || (iface === "host" && f[1] === "log")) continue;
      const fns = out[iface] ?? {};
      out[iface] = fns;
      fns[f[1] as string] = normText(f[3] as string);
      n++;
    }
  }
  assert.ok(n > 30, "jco's typings were not found in gen/: the table was not checked");
  return out;
}

// The "host" result frame for a request id, written by hand: length 6, tag 0x82, the id, reply variant 3.
export const hostResultHex = (id: number): string => "06000000 82 " + u32h(id) + " 03";

// The growth of process.memoryUsage().arrayBuffers around a block of work. Callers keep their iteration counts fixed.
export function arrayBufferGrowth(work: () => void): number {
  const before = process.memoryUsage().arrayBuffers;
  work();
  return process.memoryUsage().arrayBuffers - before;
}

// Constants and byte builders the reader, channel and fuzz tests share.
export const PIN = "pin-1";
export const DIGEST = "ab".repeat(32);
export const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
// Fresh copies, one buffer each, so a later chunk cannot share bytes with an earlier one.
export function splitRandom(b: Uint8Array, r: Rng, max: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < b.length; ) {
    const n = Math.min(b.length - at, 1 + r.int(max));
    out.push(b.slice(at, at + n));
    at += n;
  }
  return out;
}
// A hello frame written by hand: version, pid, pin, integrity.
export function helloFrame(
  o: { version?: number; pid?: number; pin?: string; integrity?: string; id?: number } = {},
): Uint8Array {
  return frameBytes(
    0x01,
    o.id ?? 0,
    u32h(o.version ?? 1) + u32h(o.pid ?? 1234) + strh(o.pin ?? PIN) + strh(o.integrity ?? DIGEST),
  );
}
// A call frame for object.get(name), id 1 unless given.
export const getCall = (name = "a", id = 1): Uint8Array =>
  frameBytes(0x03, id, strh("object") + strh("get") + strh(name));
// A log frame with no level.
export const logFrame = (line = "x"): Uint8Array => frameBytes(0x04, 0, "00" + "00" + strh(line));
// A done frame carrying ok-bytes.
export const doneBytes = (b: ArrayLike<number> = [1, 2, 3]): Uint8Array =>
  frameBytes(0x05, 0, "01" + bytesh(b));

// ---- fakes for the process executor's pure tests ------------------------------------------------------------------
// A fake Spawned that never exits and records the group kill; awaitStart's window is tested with it.
const FAKE_ID = "0123456789abcdef0123456789abcdef";
export function fakeChild() {
  const stdout: ((c: Uint8Array) => void)[] = [];
  let kills = 0;
  const sp = {
    id: FAKE_ID,
    pid: 4243,
    argv: [],
    write() {},
    unsentBytes: () => 0,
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

// A clock whose timers fire only when the test says so. fire() runs every live timer at once, whatever its delay (the
// start window's tests); advance(ms) runs them in time order and gives async continuations a few microtask turns between
// timers, but never a macrotask turn, so a test can tell what an implementation does inside one turn from what it
// defers to setImmediate.
export const micro = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
// One turn of the real event loop's check phase, where setImmediate callbacks run.
export const tick = (): Promise<void> => new Promise<void>((r) => setImmediate(r));

export function fakeClock() {
  let t = 0;
  const timers: { ms: number; at: number; fn: () => void; live: boolean }[] = [];
  return {
    clock: {
      now: () => t,
      setTimer(ms: number, fn: () => void) {
        const e = { ms, at: t + ms, fn, live: true };
        timers.push(e);
        return () => {
          e.live = false;
        };
      },
    },
    timers,
    now: () => t,
    fire: () => {
      for (const e of timers.filter((x) => x.live)) e.fn();
    },
    // The first due timer fires before the first await, so a caller can queue an event in the same macrotask.
    async advance(ms: number): Promise<void> {
      const target = t + ms;
      for (;;) {
        let next: (typeof timers)[number] | undefined;
        for (const e of timers) if (e.live && e.at <= target && (!next || e.at < next.at)) next = e;
        if (!next) break;
        next.live = false;
        t = Math.max(t, next.at);
        next.fn();
        await micro();
      }
      t = target;
      await micro();
    },
  };
}

// A fake Spawned for the executor: the test writes the child's stdout and stderr, ends it, and reads what the host wrote,
// the group kills (and whether each came after the exit) and the release.
export function fakeSpawned(
  o: { now?: () => number; pid?: number; log?: (s: string) => void } = {},
) {
  const now = o.now ?? (() => 0);
  const log = o.log ?? (() => {});
  const out: ((c: Uint8Array) => void)[] = [];
  const err: ((c: Uint8Array) => void)[] = [];
  const writes: Uint8Array[] = [];
  const kills: { at: number; afterExit: boolean }[] = [];
  const stderr: Buffer[] = [];
  let seen = 0;
  let exit: { code: number | null; signal: string | null; atMs: number } | undefined;
  let release = 0;
  let unsent = 0;
  let resolve!: (e: NonNullable<typeof exit>) => void;
  const exited = new Promise<NonNullable<typeof exit>>((r) => {
    resolve = r;
  });
  const sp = {
    id: FAKE_ID,
    pid: o.pid ?? 5000,
    argv: ["fake-child"],
    write(b: Uint8Array) {
      writes.push(Uint8Array.from(b));
      log("write");
    },
    unsentBytes: () => unsent,
    closeStdin() {},
    onStdout: (fn: (c: Uint8Array) => void) => void out.push(fn),
    onStderr: (fn: (c: Uint8Array) => void) => void err.push(fn),
    stderrHead: () => Buffer.concat(stderr).subarray(0, 4096).toString("utf8"),
    stderrBytes: () => seen,
    exited,
    killGroup() {
      kills.push({ at: now(), afterExit: exit !== undefined });
      log("kill");
      return exit === undefined;
    },
    reaped: () => exit !== undefined,
    status: () => Promise.resolve({ k: "ok" as const }),
    statusNow: () => ({ k: "ok" as const }),
    release() {
      release += 1;
      log("release");
    },
  };
  return {
    sp,
    writes,
    kills,
    stdout: (c: Uint8Array) => {
      for (const f of out) f(c);
    },
    stderr: (c: Uint8Array) => {
      stderr.push(Buffer.from(c));
      seen += c.length;
      for (const f of err) f(c);
    },
    exit(code: number | null, signal: string | null = null) {
      if (exit !== undefined) return;
      exit = { code, signal, atMs: now() };
      log("exit");
      resolve(exit);
    },
    hasExited: () => exit !== undefined,
    releases: () => release,
    // What the pipe has not taken: a test sets it, since no pipe stands behind the fake.
    setUnsent(n: number) {
      unsent = n;
    },
  };
}
