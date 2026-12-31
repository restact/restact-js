// ADR 0042 slice X1a: the external wire's records and codecs (src/external/wire.ts). Goldens are written out by hand
// from the layout with the hex builders, never by calling an encoder. The front reads the server's bytes and the server
// reads the front's, so each half's decoder is tested on hostile input as well as on its own encoder's output.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { WIT_ARG_TYPES } from "../src/dispatch.ts";
import type { ForwardingPool } from "../src/external/pool.ts";
import {
  CAP,
  checkJob,
  differingFields,
  type ExecutorHello,
  type ExternalJob,
  encodeExternalJob,
  encodeRefused,
  encodeServerHello,
  MAX_CORRELATION_BYTES,
  MAX_JOB_MS,
  pinnedOf,
  printableAscii,
  REFUSED_REASONS,
  REUSED,
  selectFromFront,
  selectFromServer,
  TAGS,
  WIRE,
  WIRE_SHAPE,
} from "../src/external/wire.ts";
import {
  decodeFromHost,
  type Encoded,
  encodeLog,
  encodeResult,
  FROM_CHILD,
  FROM_HOST,
} from "../src/process/frames.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import type { RawFrame } from "../src/process/reader.ts";
import { cutRaw } from "../src/stubs.ts";
import { WIT_RESULT_TYPES, WIT_TYPES } from "../src/wit.ts";
import { polluted } from "./pollute.ts";
import {
  bytesh,
  f64h,
  frameBytes,
  listh,
  norm,
  opth,
  plain,
  raw,
  strh,
  toHex,
  u32h,
  u64h,
  unframe,
} from "./process-helpers.ts";

function okBytes(e: Encoded): Uint8Array {
  assert.ok(e.ok, "the encoder must accept this record");
  return e.bytes;
}

const HELLO: ExecutorHello = {
  wire: 1,
  runnerVersion: "0.0.0",
  auth: "none",
  transport: "unix",
  pin: "p".repeat(64),
  integrityDigest: "d".repeat(64),
  memoryLimitBytes: 1_073_741_824,
  maxMemoryBytes: 536_870_912,
  maxComponentBytes: 2_097_152,
  maxOutputBytes: 67_108_850,
  containment: {
    preset: "bubblewrap",
    presetVersion: "0.11.0",
    reach: "test",
    uncontained: false,
    notContained: [],
  },
};

// The hello body field by field; a field replaced by hex lets a test break one field alone.
type HelloHex = Partial<
  Record<
    "wire" | "runnerVersion" | "pin" | "integrityDigest" | "presetVersion" | "notContained",
    string
  >
>;
function helloBody(o: HelloHex = {}): string {
  return (
    (o.wire ?? u32h(1)) +
    (o.runnerVersion ?? strh("0.0.0")) +
    "00" +
    "00" +
    (o.pin ?? strh("p".repeat(64))) +
    (o.integrityDigest ?? strh("d".repeat(64))) +
    u64h(1_073_741_824) +
    u32h(536_870_912) +
    u32h(2_097_152) +
    u32h(67_108_850) +
    "00" +
    (o.presetVersion ?? strh("0.11.0")) +
    "00" +
    "00" +
    (o.notContained ?? listh([]))
  );
}

type JobHex = {
  http?: string;
  heap?: string;
  log?: string;
  tree?: string;
  corr?: string;
  op: string;
};
function jobBody(j: JobHex): string {
  return (
    (j.http ?? "00") +
    (j.heap ?? opth()) +
    (j.log ?? "00") +
    (j.tree ?? opth()) +
    (j.corr ?? opth()) +
    j.op
  );
}
const invokeOp = (o: { source?: string; ms?: string } = {}) =>
  "00" + (o.source ?? strh("src")) + bytesh([1, 2]) + (o.ms ?? f64h(1500));
const wasmOp = (o: { sha?: string; ms?: string } = {}) =>
  "03" +
  bytesh([7]) +
  (o.sha ?? strh("e".repeat(64))) +
  u64h(1000) +
  u32h(65_536) +
  bytesh([5]) +
  (o.ms ?? f64h(250));
const BAD_STR = u32h(1) + "ff"; // a lone 0xff byte is never UTF-8
const jobFrame = (j: JobHex) => raw(TAGS.job, 0, jobBody(j));

type InvokeOp = Extract<ExternalJob["op"], { k: "invoke" }>;
type WasmOp = Extract<ExternalJob["op"], { k: "wasm-invoke" }>;
const INVOKE_OP: InvokeOp = { k: "invoke", source: "src", input: Uint8Array.of(1, 2), ms: 1500 };
const WASM_OP: WasmOp = {
  k: "wasm-invoke",
  artifact: Uint8Array.of(7),
  expectedSha256: "e".repeat(64),
  fuel: 1000,
  memoryBytes: 65_536,
  input: Uint8Array.of(5),
  ms: 250,
};
const INVOKE: ExternalJob = { http: false, log: false, op: INVOKE_OP };
const WASM: ExternalJob = { http: false, log: false, op: WASM_OP };
const FULL: ExternalJob = {
  http: true,
  heapBytes: 4096,
  log: true,
  tree: { token: "t", tenant: "anon", nested: true },
  correlationId: "req-1",
  op: INVOKE_OP,
};
const JOBS: Record<string, ExternalJob> = {
  "invoke minimal": INVOKE,
  "invoke full": FULL,
  "tree token only": { ...INVOKE, tree: { token: "t" } },
  "tree tenant, nested false": {
    ...INVOKE,
    tree: { token: "t", tenant: "0123456789abcdef", nested: false },
  },
  validate: { http: false, log: false, op: { k: "validate", source: "src" } },
  compile: {
    http: false,
    log: false,
    op: { k: "compile", component: Uint8Array.of(9, 8), recompile: true },
  },
  "wasm-invoke": WASM,
};

test("X1a.01 tags, ranges and caps are the spec's", () => {
  assert.equal(WIRE, 1);
  assert.deepEqual(TAGS, { hello: 0x41, refused: 0x42, job: 0xc1 });
  assert.deepEqual(REUSED, {
    call: FROM_CHILD.call,
    log: FROM_CHILD.log,
    done: FROM_CHILD.done,
    result: FROM_HOST.result,
  });
  assert.deepEqual(CAP, {
    hello: 32_768,
    refused: 64,
    log: 4_116,
    job: 67_108_864,
    call: 67_108_864,
    result: 67_108_864,
    done: 67_108_864,
  });
  assert.equal(MAX_JOB_MS, 2_147_483_647);
  assert.equal(MAX_CORRELATION_BYTES, 128);
  // Child-channel tags stay outside 0x40-0x4f and 0xc0-0xcf, so the two protocols cannot be confused.
  for (const t of [...Object.values(FROM_CHILD), ...Object.values(FROM_HOST)])
    assert.ok(t < 0x40 || (t > 0x4f && t < 0xc0) || t > 0xcf, "tag " + t);
  assert.deepEqual(
    [...REFUSED_REASONS],
    [
      "closed",
      "queue-full",
      "backoff",
      "child-start-failed",
      "operator",
      "bad-job",
      "parent-ended",
    ],
  );
});

test("X1a.02 the log cap is cutRaw's longest line plus the fixed fields", () => {
  const e = encodeLog({
    stream: "stderr",
    level: "error",
    line: cutRaw("a".repeat(4096) + "\u{1F600}").line,
  });
  assert.ok(e.ok);
  assert.equal(e.bytes.length, CAP.log);
});

test("X1a.03 golden bytes: hello, refused, each job case", () => {
  assert.equal(toHex(okBytes(encodeServerHello(HELLO))), toHex(frameBytes(0x41, 0, helloBody())));
  assert.equal(toHex(encodeRefused("closed")), norm("06000000 42 00000000 00"));
  assert.equal(toHex(encodeRefused("bad-job")), norm("06000000 42 00000000 05"));
  assert.equal(toHex(encodeRefused("backoff")), norm("06000000 42 00000000 02"));
  const gold: Record<string, string> = {
    "invoke minimal": jobBody({ op: invokeOp() }),
    "invoke full": jobBody({
      http: "01",
      heap: opth(u32h(4096)),
      log: "01",
      tree: opth(strh("t") + opth(strh("anon")) + opth("01")),
      corr: opth(strh("req-1")),
      op: invokeOp(),
    }),
    "tree token only": jobBody({ tree: opth(strh("t") + opth() + opth()), op: invokeOp() }),
    "tree tenant, nested false": jobBody({
      tree: opth(strh("t") + opth(strh("0123456789abcdef")) + opth("00")),
      op: invokeOp(),
    }),
    validate: jobBody({ op: "01" + strh("src") }),
    compile: jobBody({ op: "02" + bytesh([9, 8]) + "01" }),
    "wasm-invoke": jobBody({ op: wasmOp() }),
  };
  for (const [name, job] of Object.entries(JOBS))
    assert.equal(
      toHex(okBytes(encodeExternalJob(job))),
      toHex(frameBytes(0xc1, 0, gold[name] as string)),
      name,
    );
});

test("X1a.04 every record round-trips through the other half's selector", () => {
  for (const [name, job] of Object.entries(JOBS)) {
    const got = selectFromFront(unframe(okBytes(encodeExternalJob(job))), { k: "job" });
    assert.deepEqual(plain(got), plain({ k: "job", job }), name);
  }
  assert.deepEqual(plain(selectFromServer(unframe(okBytes(encodeServerHello(HELLO))))), {
    k: "hello",
    hello: plain(HELLO),
  });
  for (const reason of REFUSED_REASONS)
    assert.deepEqual(plain(selectFromServer(unframe(encodeRefused(reason)))), {
      k: "refused",
      reason,
    });
});

test("6d.R05 the hello takes the report of an operator's launcher, as test and as floor", async () => {
  const { containmentReport } = await import("../src/process/report.ts");
  for (const uncontained of [false, true]) {
    const options = checkProcessOptions({
      launcher: { argv: ["/usr/bin/env"] },
      trustedLauncher: true,
      uncontained,
    });
    const report = containmentReport(options, {
      reach: uncontained ? "floor" : "tested",
      dataLimitBytes: 1_073_741_824,
      control: { reachedBytes: 1 },
      growers: [{ reachedBytes: 1 }, { reachedBytes: 1 }],
      ended: { count: 3, slowestMs: 5 },
      host: { pid: 1, pidNamespace: "pid:[4026531836]", oomGroup: false },
    });
    const containment = {
      preset: report.preset,
      presetVersion: report.presetVersion,
      reach: report.reach,
      uncontained: report.uncontained,
      notContained: report.notContained,
    };
    assert.equal(containment.preset, "operator");
    assert.equal(containment.reach, uncontained ? "floor" : "test");
    assert.ok(containment.notContained?.length, "the lines are there");
    const sent = { ...HELLO, containment };
    assert.deepEqual(plain(selectFromServer(unframe(okBytes(encodeServerHello(sent))))), {
      k: "hello",
      hello: plain(sent),
    });
  }
});

test("X1a.05 the hello's wire is read alone first", () => {
  assert.deepEqual(plain(selectFromServer(raw(0x41, 0, u32h(2) + "ffffffff"))), {
    k: "wire",
    wire: 2,
  });
  assert.deepEqual(plain(selectFromServer(raw(0x41, 0, u32h(0)))), { k: "wire", wire: 0 });
});

test("X1a.06 hello string and list limits, at and over", () => {
  const withC = (c: Partial<ExecutorHello["containment"]>): ExecutorHello => ({
    ...HELLO,
    containment: { ...HELLO.containment, ...c },
  });
  const over: [string, HelloHex, ExecutorHello][] = [
    [
      "runnerVersion",
      { runnerVersion: strh("v".repeat(65)) },
      { ...HELLO, runnerVersion: "v".repeat(65) },
    ],
    [
      "presetVersion",
      { presetVersion: strh("v".repeat(65)) },
      withC({ presetVersion: "v".repeat(65) }),
    ],
    [
      "notContained count",
      { notContained: listh(Array.from({ length: 33 }, () => strh("x"))) },
      withC({ notContained: Array.from({ length: 33 }, () => "x") }),
    ],
    [
      "notContained item",
      { notContained: listh([strh("x".repeat(257))]) },
      withC({ notContained: ["x".repeat(257)] }),
    ],
  ];
  for (const [name, hex, h] of over) {
    assert.deepEqual(
      plain(selectFromServer(raw(0x41, 0, helloBody(hex)))),
      { k: "breach", why: "malformed" },
      name,
    );
    assert.deepEqual(encodeServerHello(h), { ok: false, why: "type" }, name);
  }
  const at: ExecutorHello = {
    ...HELLO,
    runnerVersion: "v".repeat(64),
    containment: {
      ...HELLO.containment,
      presetVersion: "v".repeat(64),
      notContained: Array.from({ length: 32 }, () => "x".repeat(256)),
    },
  };
  assert.deepEqual(plain(selectFromServer(unframe(okBytes(encodeServerHello(at))))), {
    k: "hello",
    hello: plain(at),
  });
});

test("X1a.07 ill-formed UTF-8 in any string field is bad-utf8", () => {
  const hello: [string, HelloHex][] = [
    ["runnerVersion", { runnerVersion: BAD_STR }],
    ["pin", { pin: BAD_STR }],
    ["integrityDigest", { integrityDigest: BAD_STR }],
    ["presetVersion", { presetVersion: BAD_STR }],
    ["notContained item", { notContained: listh([BAD_STR]) }],
  ];
  for (const [name, h] of hello)
    assert.deepEqual(
      plain(selectFromServer(raw(0x41, 0, helloBody(h)))),
      { k: "breach", why: "bad-utf8" },
      name,
    );
  const job: [string, JobHex][] = [
    ["source", { op: invokeOp({ source: BAD_STR }) }],
    ["tree.token", { tree: opth(BAD_STR + opth() + opth()), op: invokeOp() }],
    ["tree.tenant", { tree: opth(strh("t") + opth(BAD_STR) + opth()), op: invokeOp() }],
    ["correlationId", { corr: opth(BAD_STR), op: invokeOp() }],
    ["expectedSha256", { op: wasmOp({ sha: BAD_STR }) }],
  ];
  for (const [name, j] of job)
    assert.deepEqual(
      plain(selectFromFront(jobFrame(j), { k: "job" })),
      { k: "breach", why: "bad-utf8" },
      name,
    );
});

test("X1a.08 an unknown op is bad-job, left-over bytes are a breach", () => {
  for (const idx of ["04", "ff"])
    assert.deepEqual(
      plain(selectFromFront(jobFrame({ op: idx }), { k: "job" })),
      { k: "bad-job" },
      idx,
    );
  const extra = raw(0xc1, 0, jobBody({ op: invokeOp() }) + "00");
  assert.deepEqual(plain(selectFromFront(extra, { k: "job" })), { k: "breach", why: "bad-frame" });
  assert.deepEqual(plain(selectFromServer(raw(0x41, 0, helloBody() + "00"))), {
    k: "breach",
    why: "bad-frame",
  });
});

test("X1a.09 a job the server must refuse as bad-job, by checkJob and on the wire", () => {
  const cases = (n: number): [string, ExternalJob, JobHex][] => [
    [
      "invoke ms " + n,
      { ...INVOKE, op: { ...INVOKE_OP, ms: n } },
      { op: invokeOp({ ms: f64h(n) }) },
    ],
    ["wasm ms " + n, { ...WASM, op: { ...WASM_OP, ms: n } }, { op: wasmOp({ ms: f64h(n) }) }],
  ];
  for (const n of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])
    for (const [name, job, hex] of cases(n)) {
      assert.equal(checkJob(job), false, name);
      assert.deepEqual(plain(selectFromFront(jobFrame(hex), { k: "job" })), { k: "bad-job" }, name);
    }
  for (const n of [2_147_483_647, 0.5])
    for (const [name, job, hex] of cases(n)) {
      assert.equal(checkJob(job), true, name);
      assert.equal(selectFromFront(jobFrame(hex), { k: "job" }).k, "job", name);
    }
  const badTrees: [string, ExternalJob, string][] = [
    ["token empty", { ...INVOKE, tree: { token: "" } }, opth(strh("") + opth() + opth())],
    [
      "tenant uppercase",
      { ...INVOKE, tree: { token: "t", tenant: "ABC" } },
      opth(strh("t") + opth(strh("ABC")) + opth()),
    ],
  ];
  for (const [name, job, tree] of badTrees) {
    assert.equal(checkJob(job), false, name);
    assert.deepEqual(
      plain(selectFromFront(jobFrame({ tree, op: invokeOp() }), { k: "job" })),
      { k: "bad-job" },
      name,
    );
  }
  // A job's id is 1 to 128 characters of 0x21 to 0x7e, the pool's own rule, so no id the server takes ends a call there.
  const ids: [string, string, boolean][] = [
    ["128 bytes", "a".repeat(128), true],
    ["129 bytes", "a".repeat(129), false],
    ["empty", "", false],
    ["space", "a b", false],
    ["DEL", "a\x7f", false],
    ["non-ASCII", "\xe9", false],
    ["tilde and bang", "!~", true],
  ];
  for (const [name, id, good] of ids) {
    assert.equal(checkJob({ ...INVOKE, correlationId: id }), good, name);
    const got = selectFromFront(jobFrame({ corr: opth(strh(id)), op: invokeOp() }), { k: "job" });
    assert.equal(got.k, good ? "job" : "bad-job", name);
  }
});

test("X1a.10 each half takes only its own tags", () => {
  const iface = Object.keys(WIT_ARG_TYPES)[0] as string;
  const fn = Object.keys(WIT_ARG_TYPES[iface] as object)[0] as string;
  for (const t of [0x01, 0x02, 0x81, 0x82, 0xc1, 0x20, 0xa0, 0x43, 0x7f])
    assert.deepEqual(
      plain(selectFromServer(raw(t, 0, ""))),
      { k: "breach", why: "bad-frame-type" },
      "server side " + t,
    );
  const expects = [{ k: "job" } as const, { k: "result", id: 1, iface, fn } as const];
  for (const expect of expects)
    for (const t of [0x81, 0xa0, 0xa1, 0xa2, 0xa3, 0x03, 0x41, 0x7f])
      assert.deepEqual(
        plain(selectFromFront(raw(t, 1, ""), expect)),
        { k: "breach", why: "bad-frame-type" },
        "front side " + t,
      );
  assert.deepEqual(plain(selectFromFront(raw(0x82, 1, ""), { k: "job" })), {
    k: "breach",
    why: "bad-frame-type",
  });
  // The child's own channel must not accept a job of this wire.
  assert.equal(decodeFromHost(jobFrame({ op: invokeOp() }), { k: "first" }).k, "breach");
});

test("X1a.11 a result frame holds at most 65,536 list items", () => {
  const sel = (n: number) => {
    const r = encodeResult(
      1,
      { k: "ok", v: Array.from({ length: n }, () => "") },
      "identity",
      "roles",
    );
    assert.equal(r.fellBack, null);
    return selectFromFront(unframe(r.bytes), { k: "result", id: 1, iface: "identity", fn: "roles" })
      .k;
  };
  assert.equal(sel(65_536), "result");
  assert.equal(sel(65_537), "breach");
});

test("X1a.12 the pinned facts name exactly the fields that differ", () => {
  const c = HELLO.containment;
  const changes: [string, ExecutorHello][] = [
    ["wire", { ...HELLO, wire: 2 }],
    ["runnerVersion", { ...HELLO, runnerVersion: "9.9.9" }],
    ["transport", { ...HELLO, transport: "loopback" }],
    ["pin", { ...HELLO, pin: "q".repeat(64) }],
    ["integrityDigest", { ...HELLO, integrityDigest: "e".repeat(64) }],
    ["memoryLimitBytes", { ...HELLO, memoryLimitBytes: 1 }],
    ["maxMemoryBytes", { ...HELLO, maxMemoryBytes: 1 }],
    ["maxComponentBytes", { ...HELLO, maxComponentBytes: 1 }],
    ["maxOutputBytes", { ...HELLO, maxOutputBytes: 1 }],
    ["containment.preset", { ...HELLO, containment: { ...c, preset: "uid" } }],
    ["containment.reach", { ...HELLO, containment: { ...c, reach: "floor" } }],
    ["containment.uncontained", { ...HELLO, containment: { ...c, uncontained: true } }],
  ];
  const pinned = pinnedOf(HELLO);
  for (const [name, h] of changes) assert.deepEqual([...differingFields(pinned, h)], [name]);
  assert.deepEqual(
    [...differingFields(pinned, { ...HELLO, containment: { ...c, presetVersion: "9" } })],
    [],
  );
  assert.deepEqual(
    [...differingFields(pinned, { ...HELLO, containment: { ...c, notContained: ["x"] } })],
    [],
  );
  assert.deepEqual(
    [...differingFields(pinned, { ...HELLO, pin: "q".repeat(64), wire: 2 })],
    ["wire", "pin"],
  );
});

test("X1a.13 printableAscii replaces each code point outside 0x20 to 0x7e", () => {
  assert.equal(printableAscii("a\u{0}b\u{1F600}c ~"), "a?b?c ~");
  assert.equal(printableAscii("a\x7fb\x1fc"), "a?b?c"); // DEL and the control range end at the bounds
});

// Hand-written so the digest's input is reviewable here: sorted object keys at every level, arrays in order.
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  if (typeof v === "object" && v !== null)
    return (
      "{" +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonicalJson((v as Record<string, unknown>)[k]))
        .join(",") +
      "}"
    );
  return JSON.stringify(v);
}
// A change to the wire changes WIRE_SHAPE or the WIT tables and fails this test. Until a release ships the wire, re-pin
// row 1 in place; after that a change needs a new WIRE number with a new row (ADR 0042).
const GOLDEN: Record<number, string> = {
  1: "70ba97c5230a1351ac6df6faad8399bb9ab5e0280438c7a0308fc6122a80edf9",
};

test("X1a.14 the wire's shape digest is the golden for its version", () => {
  const digest = createHash("sha256")
    .update(canonicalJson([WIRE_SHAPE, WIT_ARG_TYPES, WIT_RESULT_TYPES, WIT_TYPES]))
    .digest("hex");
  assert.notEqual(GOLDEN[WIRE], "", `GOLDEN[${WIRE}] is empty; pin this digest: ${digest}`);
  assert.equal(digest, GOLDEN[WIRE]);
});

test("X1a.16 decoded records have a null prototype", () => {
  const job = selectFromFront(
    jobFrame({ tree: opth(strh("t") + opth() + opth()), op: invokeOp() }),
    { k: "job" },
  );
  assert.equal(job.k, "job");
  if (job.k !== "job") return;
  assert.equal(Object.getPrototypeOf(job.job), null, "job");
  assert.equal(Object.getPrototypeOf(job.job.op), null, "job.op");
  assert.equal(Object.getPrototypeOf(job.job.tree), null, "job.tree");
  const hello = selectFromServer(raw(0x41, 0, helloBody()));
  assert.equal(hello.k, "hello");
  if (hello.k !== "hello") return;
  assert.equal(Object.getPrototypeOf(hello.hello), null, "hello");
  assert.equal(Object.getPrototypeOf(hello.hello.containment), null, "hello.containment");
  const refused = selectFromServer(raw(0x42, 0, "00"));
  assert.equal(refused.k, "refused");
  assert.equal(Object.getPrototypeOf(refused), null, "refused");
});

test("X1a.17 a polluted Object.prototype does not give a decoded job a tree", () => {
  const proto = Object.prototype as Record<string, unknown>;
  // Built before the pollution: the helper reads optional fields off a plain object and would write the polluted ones.
  const frame = jobFrame({ op: invokeOp() });
  for (const [key, value] of [
    ["tree", { token: "evil" }],
    ["heapBytes", 1],
    ["correlationId", "evil"],
  ] as const) {
    proto[key] = value;
    try {
      const got = selectFromFront(frame, { k: "job" });
      assert.equal(got.k, "job", key);
      if (got.k !== "job") return;
      assert.equal(got.job[key], undefined, key);
      assert.equal(checkJob(got.job), true, key);
    } finally {
      delete proto[key];
    }
  }
});

test("X1a.18 a refused with an unknown reason or trailing bytes is a breach", () => {
  assert.deepEqual(plain(selectFromServer(raw(0x42, 0, "07"))), { k: "breach", why: "bad-frame" });
  assert.deepEqual(plain(selectFromServer(raw(0x42, 0, "ff"))), { k: "breach", why: "bad-frame" });
  assert.deepEqual(plain(selectFromServer(raw(0x42, 0, "0000"))), {
    k: "breach",
    why: "bad-frame",
  });
  assert.deepEqual(plain(selectFromServer(raw(0x42, 0, ""))), { k: "breach", why: "bad-frame" });
});

for (const [key, value] of [
  ["tree", { token: "evil", tenant: "anon" }],
  ["heapBytes", 1],
  ["correlationId", "evil"],
] as const)
  test(`X1a.17b an external job written without ${key} has none while Object.prototype has one`, () => {
    const clean = toHex(okBytes(encodeExternalJob(INVOKE)));
    assert.equal(
      polluted(key, value, () => toHex(okBytes(encodeExternalJob(INVOKE)))),
      clean,
    );
  });

for (const [key, value] of [
  ["tenant", "anon"],
  ["nested", true],
] as const)
  test(`X1a.17c a tree written without ${key} has none while Object.prototype has one`, () => {
    const job: ExternalJob = { ...INVOKE, tree: { token: "t" } };
    const clean = toHex(okBytes(encodeExternalJob(job)));
    assert.equal(
      polluted(key, value, () => toHex(okBytes(encodeExternalJob(job)))),
      clean,
    );
  });

// -1 is under every count, so an inherited limit would refuse even a frame with no list.
for (const [name, encode] of [
  ["hello", () => encodeServerHello(HELLO)],
  ["external job", () => encodeExternalJob(INVOKE)],
] as const)
  test(`X1a.17d the ${name} takes no inherited maxItems`, () => {
    const clean = toHex(okBytes(encode()));
    assert.equal(
      polluted("maxItems", -1, () => toHex(okBytes(encode()))),
      clean,
    );
  });

test("X1a.19 selector rejections: a nonzero id, the wrong expectation, a frame over its cap", () => {
  const iface = Object.keys(WIT_ARG_TYPES)[0] as string;
  const fn = Object.keys(WIT_ARG_TYPES[iface] as object)[0] as string;
  assert.deepEqual(plain(selectFromServer(raw(0x41, 5, helloBody()))), {
    k: "breach",
    why: "bad-frame",
  });
  assert.deepEqual(plain(selectFromServer(raw(0x42, 5, "00"))), { k: "breach", why: "bad-frame" });
  assert.deepEqual(
    plain(selectFromFront(raw(0xc1, 5, jobBody({ op: invokeOp() })), { k: "job" })),
    { k: "breach", why: "bad-frame" },
  );
  // A job where a result is expected is out of place; a result where a job is expected is too (X1a.10).
  assert.deepEqual(
    plain(selectFromFront(jobFrame({ op: invokeOp() }), { k: "result", id: 1, iface, fn })),
    { k: "breach", why: "bad-frame-type" },
  );
  // The cap counts the whole frame: header (9 bytes) plus body.
  const sized = (type: number, cap: number, over: number): RawFrame => ({
    type,
    id: 0,
    body: new Uint8Array(cap - 9 + over),
  });
  for (const [name, frame, pick] of [
    ["refused", sized(0x42, CAP.refused, 1), selectFromServer],
    ["hello", sized(0x41, CAP.hello, 1), selectFromServer],
    ["log", sized(0x04, CAP.log, 1), selectFromServer],
    ["job", sized(0xc1, CAP.job, 1), (x: RawFrame) => selectFromFront(x, { k: "job" })],
  ] as const)
    assert.deepEqual(plain(pick(frame)), { k: "breach", why: "over-cap" }, name);
});

// The caps are inclusive: a frame of exactly the cap passes the size check, so a > to >= change fails here. The hello
// body is filler, so it may breach on content, but never as over-cap; the job is a real invoke padded to the cap.
test("X1a.19b a hello and a job exactly at their caps are not over-cap", () => {
  const hello = selectFromServer({ type: 0x41, id: 0, body: new Uint8Array(CAP.hello - 9) });
  assert.notEqual((hello as { why?: string }).why, "over-cap");
  const probe = okBytes(
    encodeExternalJob({ ...INVOKE, op: { ...INVOKE_OP, input: new Uint8Array(0) } }),
  );
  const input = new Uint8Array(CAP.job - probe.length);
  const at = okBytes(encodeExternalJob({ ...INVOKE, op: { ...INVOKE_OP, input } }));
  assert.equal(at.length, CAP.job);
  const got = plain(selectFromFront(unframe(at), { k: "job" })) as { k: string };
  assert.equal(got.k, "job");
  const over = selectFromFront(
    { type: 0xc1, id: 0, body: new Uint8Array(CAP.job - 9 + 1) },
    { k: "job" },
  );
  assert.deepEqual(plain(over), { k: "breach", why: "over-cap" });
});

test("X1a.20 the pinned facts also compare auth", () => {
  const other = { ...HELLO, auth: "token" } as unknown as ExecutorHello;
  assert.deepEqual([...differingFields(pinnedOf(HELLO), other)], ["auth"]);
});

test("X1a.15 a fake pool satisfies the section 10 interface", () => {
  const pool = {
    containment: HELLO.containment,
    memoryLimitBytes: 1,
    maxOutputBytes: 1,
    maxProcesses: 1,
    maxQueue: 0,
    invoke: async () => ({ ok: true as const, value: new Uint8Array() }),
    validate: async () => ({ ok: true as const, value: undefined }),
    wasmVerbs: {
      maxComponentBytes: 1,
      maxMemoryBytes: 1,
      compile: async () => {
        throw new Error("unused");
      },
      invoke: async () => ({ ok: true as const, value: new Uint8Array() }),
    },
    close: async () => {},
  } satisfies ForwardingPool;
  assert.equal(pool.containment.preset, "bubblewrap");
});
