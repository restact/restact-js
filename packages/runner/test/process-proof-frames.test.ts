// Task 6a.3: the proof frames of the process executor (ADR 0024 sections 3 and 6). The host sends a probe where a job
// would go (tags 0xA0 to 0xA3) and a canary answers with a report (tags 0x20 to 0x22). A canary is the same hostile child
// as any other, so every report is decoded as untrusted input. Every golden is hand-written hex from the layout, never
// the encoder's own output; test 5.24's goldens and test 5.34 stay as they are, since the report tags belong to a
// separate proof channel and the ordinary channels keep refusing them. All tests are pure: no process, no worker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { test } from "node:test";
import {
  createChildChannel,
  createHostChannel,
  createProofChannel,
  type ProofChannel,
} from "../src/process/channel.ts";
import {
  decodeFromChild,
  decodeFromHost,
  decodeReport,
  type Encoded,
  encodeProbe,
  encodeReport,
  MAX_LIST_ITEMS,
  PROOF_FROM_CHILD,
  PROOF_FROM_HOST,
  PROOF_MAX_FRAME_BYTES,
  PROOF_MAX_ITEMS,
  PROOF_NAME_BYTES,
  PROOF_TEXT_BYTES,
  PROTOCOL_VERSION,
  type Probe,
  type RawFrame,
  type Report,
} from "../src/process/frames.ts";
import {
  arrayBufferGrowth,
  cat,
  DIGEST,
  doneBytes,
  frameBytes,
  genString,
  genValue,
  getCall,
  helloFrame,
  hex,
  listh,
  logFrame,
  norm,
  PIN,
  plain,
  prng,
  type Rng,
  raw,
  splitRandom,
  strh,
  toHex,
  u32h,
  u64h,
  unframe,
} from "./process-helpers.ts";

type Res = Record<string, unknown>;
const res = (x: unknown) => plain(x) as Res;
const more = { k: "more" };
const breach = (why: string) => ({ k: "breach", why });
const proof = (l: { maxFrameBytes?: number; maxItems?: number } = {}) =>
  createProofChannel({ pin: PIN, integrity: DIGEST, ...l });
// A proof channel that has taken a valid hello and has no probe outstanding.
function ready(l: { maxFrameBytes?: number; maxItems?: number } = {}) {
  const ch = proof(l);
  ch.push(helloFrame());
  assert.deepEqual(res(ch.next()), { k: "ready", pid: 1234 });
  return ch;
}
// The channel records its own expectation: probe(p) sets the one report kind that answers p, and a loop has no answer.
type Want = Report["k"] | "none";
const PROBE_FOR: Record<Want, Probe> = {
  grown: { k: "grow", stopBytes: 1 },
  pong: { k: "ping" },
  state: { k: "report", fds: [3] },
  none: { k: "loop" },
};
function ask<C extends { probe(p: Probe): { ok: boolean } }>(ch: C, want: Want): C {
  const e = ch.probe(PROBE_FOR[want]);
  assert.equal(e.ok, true, "the probe for " + want + " was refused: " + JSON.stringify(e));
  return ch;
}
const readyFor = (want: Want, l: { maxFrameBytes?: number; maxItems?: number } = {}) =>
  ask(ready(l), want);
const bytesOf = (e: Encoded | { ok: false; why: string }): string => {
  assert.equal(e.ok, true, "the encoder refused: " + JSON.stringify(e));
  return toHex((e as { bytes: Uint8Array }).bytes);
};

// Bodies by hand. A bool and an fd record's open flag are one byte; u64h writes the 8 bytes of a safe integer.
const fdsHex = (recs: readonly (readonly [number, number])[]) =>
  listh(recs.map(([fd, open]) => u32h(fd) + "0" + open));
const envHex = (names: readonly string[]) => listh(names.map(strh));
const stateBody = (
  env: readonly string[],
  fds: readonly (readonly [number, number])[],
  limits: string,
) => envHex(env) + fdsHex(fds) + strh(limits);
const rawState = (bodyHex: string) => raw(0x22, 0, bodyHex);

// 576 MiB = 0x24000000 and 256 MiB = 0x10000000, both little-endian over 8 bytes.
const PROBES: readonly [string, string, Probe][] = [
  ["grow 576 MiB", "0d000000 a0 00000000 0000002400000000", { k: "grow", stopBytes: 603_979_776 }],
  ["grow 2^53-1", "0d000000 a0 00000000 ffffffffffff1f00", { k: "grow", stopBytes: 2 ** 53 - 1 }],
  ["grow 0", "0d000000 a0 00000000 0000000000000000", { k: "grow", stopBytes: 0 }],
  ["ping", "05000000 a1 00000000", { k: "ping" }],
  ["loop", "05000000 a2 00000000", { k: "loop" }],
  ["report [3]", "0d000000 a3 00000000 01000000 03000000", { k: "report", fds: [3] }],
  ["report []", "09000000 a3 00000000 00000000", { k: "report", fds: [] }],
  [
    "report [0, 2^32-1]",
    "11000000 a3 00000000 02000000 00000000 ffffffff",
    { k: "report", fds: [0, 4_294_967_295] },
  ],
];
const LIMITS_TEXT = "core 0\n"; // 63 6f 72 65 20 30 0a
const REPORTS: readonly [string, string, Report][] = [
  [
    "grown refused",
    "0e000000 20 00000000 0000002400000000 01",
    { k: "grown", reachedBytes: 603_979_776, refused: true },
  ],
  [
    "grown not refused, zero bytes",
    "0e000000 20 00000000 0000000000000000 00",
    { k: "grown", reachedBytes: 0, refused: false },
  ],
  [
    "grown at 2^53-1",
    "0e000000 20 00000000 ffffffffffff1f00 01",
    { k: "grown", reachedBytes: 2 ** 53 - 1, refused: true },
  ],
  ["pong", "0d000000 21 00000000 0000001000000000", { k: "pong", heldBytes: 268_435_456 }],
  [
    "state, no env, fd 3 closed",
    // env count 0 | fd count 1, fd 3, open 0 | 7 bytes "core 0\n"
    "1d000000 22 00000000 00000000 01000000 03000000 00 07000000 636f72652030 0a",
    { k: "state", env: [], fds: [{ fd: 3, open: false }], limits: LIMITS_TEXT },
  ],
  [
    "state, two names and two fds, empty limits",
    // "HOME", "é" (c3 a9) | (3 open), (4 closed) | empty text
    "29000000 22 00000000 02000000 04000000 484f4d45 02000000 c3a9 02000000 03000000 01 04000000 00 00000000",
    {
      k: "state",
      env: ["HOME", "é"],
      fds: [
        { fd: 3, open: true },
        { fd: 4, open: false },
      ],
      limits: "",
    },
  ],
];
const KIND_OF_TAG: Record<number, Report["k"]> = { 32: "grown", 33: "pong", 34: "state" };
const rawOf = (h: string) => unframe(hex(h));
const goldenBytes = (rows: readonly (readonly [string, string, unknown])[], i: number) =>
  hex(rows[i]?.[1] as string);

test("6a.F01 golden bytes: grow, ping, loop, report, grown, pong and state, written and read as exact hex", () => {
  for (const [name, h, probe] of PROBES) {
    assert.equal(bytesOf(encodeProbe(probe)), norm(h), "encode " + name);
    assert.deepEqual(
      res(decodeFromHost(rawOf(h), { k: "probe" })),
      { k: "probe", probe },
      "decode " + name,
    );
  }
  for (const [name, h, report] of REPORTS) {
    assert.equal(bytesOf(encodeReport(report)), norm(h), "encode " + name);
    const f = rawOf(h);
    assert.deepEqual(
      res(decodeReport(f, KIND_OF_TAG[f.type] as Report["k"])),
      { k: "report", r: report },
      "decode " + name,
    );
  }
});

test("6a.F01 a probe or a report cut short, or with a byte left after the last field, is bad-frame", () => {
  for (const [name, h] of PROBES) {
    const f = rawOf(h);
    for (let n = 0; n < f.body.length; n++)
      assert.deepEqual(
        res(decodeFromHost({ ...f, body: f.body.slice(0, n) }, { k: "probe" })),
        breach("bad-frame"),
        name + " cut to " + n,
      );
    assert.deepEqual(
      res(decodeFromHost({ ...f, body: cat(f.body, hex("00")) }, { k: "probe" })),
      breach("bad-frame"),
      name + " with a byte left",
    );
  }
  for (const [name, h] of REPORTS) {
    const f = rawOf(h);
    const kind = KIND_OF_TAG[f.type] as Report["k"];
    for (let n = 0; n < f.body.length; n++)
      assert.deepEqual(
        res(decodeReport({ ...f, body: f.body.slice(0, n) }, kind)),
        breach("bad-frame"),
        name + " cut to " + n,
      );
    assert.deepEqual(
      res(decodeReport({ ...f, body: cat(f.body, hex("00")) }, kind)),
      breach("bad-frame"),
      name + " with a byte left",
    );
  }
});

test("6a.F02 the tag maps, the caps and the version; the rest of both ranges stays reserved", () => {
  assert.deepEqual(PROOF_FROM_HOST, { grow: 0xa0, ping: 0xa1, loop: 0xa2, report: 0xa3 });
  assert.deepEqual(PROOF_FROM_CHILD, { grown: 0x20, pong: 0x21, state: 0x22 });
  assert.equal(PROOF_TEXT_BYTES, 4096);
  assert.equal(PROOF_MAX_ITEMS, 64);
  assert.equal(PROTOCOL_VERSION, 1);
  // The maintainer's ruling of 2026-12-02: 65,536 list items across one frame from a child.
  assert.equal(MAX_LIST_ITEMS, 65_536);

  const reservedChild = Array.from({ length: 0x2f - 0x23 + 1 }, (_, i) => 0x23 + i);
  const reservedHost = Array.from({ length: 0xaf - 0xa4 + 1 }, (_, i) => 0xa4 + i);
  for (const tag of reservedChild) {
    assert.deepEqual(
      res(decodeFromChild(raw(tag, 0, ""))),
      breach("bad-frame-type"),
      "child " + tag,
    );
    for (const kind of ["grown", "pong", "state"] as const)
      assert.deepEqual(
        res(decodeReport(raw(tag, 0, ""), kind)),
        breach("bad-frame-type"),
        "report " + tag + " as " + kind,
      );
    const ch = readyFor("pong");
    ch.push(frameBytes(tag, 0, ""));
    assert.deepEqual(res(ch.next()), breach("bad-frame-type"), "channel " + tag);
  }
  for (const tag of reservedHost)
    for (const expect of [{ k: "first" }, { k: "probe" }, { k: "job" }] as const)
      assert.deepEqual(
        res(decodeFromHost(raw(tag, 0, ""), expect)),
        breach("bad-frame-type"),
        "host " + tag + " expecting " + expect.k,
      );
});

test("6a.F03 a job session is unchanged: the ordinary decoder and host channel refuse every report tag, and no probe tag", () => {
  for (const [name, h] of REPORTS)
    assert.deepEqual(
      res(decodeFromChild(rawOf(h))),
      breach("bad-frame-type"),
      "decodeFromChild " + name,
    );
  for (const tag of [0x20, 0x21, 0x22, 0xa0, 0xa1, 0xa2, 0xa3])
    assert.deepEqual(res(decodeFromChild(raw(tag, 0, ""))), breach("bad-frame-type"), "tag " + tag);

  for (const [name, h] of REPORTS) {
    const after = createHostChannel({ pin: PIN, integrity: DIGEST });
    after.push(helloFrame());
    assert.equal(res(after.next()).k, "ready");
    after.push(hex(h));
    assert.deepEqual(res(after.next()), breach("bad-frame-type"), "after the hello, " + name);

    const before = createHostChannel({ pin: PIN, integrity: DIGEST });
    before.push(hex(h));
    assert.deepEqual(
      res(before.next()),
      { k: "not-started", why: "bad-frame-type" },
      "before the hello, " + name,
    );
  }
  // The driver's channel never decodes a probe: a probe frame from a child is out of place, and it has no way to write one.
  for (const [name, h] of PROBES) {
    const ch = createHostChannel({ pin: PIN, integrity: DIGEST });
    ch.push(helloFrame());
    ch.next();
    ch.push(hex(h));
    assert.deepEqual(res(ch.next()), breach("bad-frame-type"), "probe from a child, " + name);
  }
  const driver = createHostChannel({ pin: PIN, integrity: DIGEST }) as unknown as Res;
  assert.equal(typeof driver.probe, "undefined", "the driver's channel writes no probe");
});

test("6a.F04 the proof channel: a matching hello is ready, and a differing hello or a fault before it is not-started as in 5.50 to 5.53", () => {
  const ok = proof();
  ok.push(helloFrame({ pid: 4321 }));
  assert.deepEqual(res(ok.next()), { k: "ready", pid: 4321 });
  assert.deepEqual(res(ok.next()), more);

  const lengthOnly = (len: number) => hex(u32h(len));
  const cases: [string, Uint8Array, string][] = [
    ["version", helloFrame({ version: 2 }), "protocol-version"],
    ["pin", helloFrame({ pin: "pin-2" }), "runner-pin"],
    ["digest", helloFrame({ integrity: "cd".repeat(32) }), "integrity-digest"],
    [
      "version with an unknown layout",
      frameBytes(0x01, 0, u32h(9) + "ffffffff7f"),
      "protocol-version",
    ],
    ["an error frame, integrity", frameBytes(0x02, 0, "00"), "gen-hash"],
    ["an error frame, setup", frameBytes(0x02, 0, "01"), "child-setup"],
    ["a hello with a non-zero id", helloFrame({ id: 1 }), "bad-frame"],
    [
      "a hello whose pin is not UTF-8",
      frameBytes(0x01, 0, u32h(1) + u32h(1) + "02000000 c080" + strh(DIGEST)),
      "bad-utf8",
    ],
    ["a hello cut short", frameBytes(0x01, 0, u32h(1) + u32h(1) + strh(PIN)), "bad-frame"],
    ["a length below 5", cat(lengthOnly(3), new Uint8Array(16)), "bad-frame"],
    ["an unknown tag", frameBytes(0x00, 0, ""), "bad-frame-type"],
    ["a declared length over the cap", lengthOnly(67_108_861), "over-cap"],
    ["a declared length of 0xFFFFFFFF", lengthOnly(0xffffffff), "over-cap"],
    // A canary that sends a report or anything else before its hello has not started.
    ["a report first", goldenBytes(REPORTS, 3), "bad-frame-type"],
    ["a log first", logFrame(), "bad-frame-type"],
    ["a call first", getCall(), "bad-frame-type"],
    ["a done first", doneBytes(), "bad-frame-type"],
    ["a probe first", goldenBytes(PROBES, 3), "bad-frame-type"],
  ];
  for (const [name, bytes, why] of cases) {
    const ch = proof();
    ch.push(bytes);
    assert.deepEqual(res(ch.next()), { k: "not-started", why }, name);
    // The result is terminal.
    assert.deepEqual(res(ch.next()), { k: "not-started", why }, name + " again");
  }
  // A frame over the channel's own cap before the hello.
  const small = proof({ maxFrameBytes: 16 });
  small.push(helloFrame());
  assert.deepEqual(res(small.next()), { k: "not-started", why: "over-cap" });
});

test("6a.F05 after the hello each expected report decodes, and every other frame is a breach", () => {
  for (const [name, h, report] of REPORTS) {
    const kind = report.k;
    const ch = readyFor(kind);
    ch.push(hex(h));
    assert.deepEqual(res(ch.next()), { k: "report", r: report }, name);
    assert.deepEqual(res(ch.next()), more, name + " then nothing");

    // Another kind than the one the host waits for.
    for (const other of ["grown", "pong", "state"] as const) {
      if (other === kind) continue;
      const w = readyFor(other);
      w.push(hex(h));
      assert.deepEqual(res(w.next()), breach("bad-frame-type"), name + " expected as " + other);
    }
    // A non-zero id on a report is a desync, not data.
    const f = rawOf(h);
    const withId = readyFor(kind);
    withId.push(frameBytes(f.type, 1, toHex(f.body)));
    assert.deepEqual(res(withId.next()), breach("bad-frame"), name + " with id 1");
  }

  // Frames of the job path, of the other direction, and a second hello or an error, from a canary.
  const others: [string, Uint8Array][] = [
    ["a call", getCall()],
    ["a log", logFrame()],
    ["a done", doneBytes()],
    ["a second hello", helloFrame()],
    ["an error", frameBytes(0x02, 0, "01")],
    ["a job", frameBytes(0x81, 0, "")],
    ["a result", frameBytes(0x82, 0, "03")],
    ["a probe", goldenBytes(PROBES, 3)],
  ];
  for (const [name, bytes] of others)
    for (const kind of ["grown", "pong", "state", "none"] as const) {
      const ch = readyFor(kind);
      ch.push(bytes);
      assert.deepEqual(res(ch.next()), breach("bad-frame-type"), name + " expecting " + kind);
    }
});

test("6a.F05 after a loop, nothing is expected: silence is more, and any frame at all is a breach", () => {
  const silent = readyFor("none");
  assert.deepEqual(res(silent.next()), more);
  assert.deepEqual(res(silent.next()), more);
  for (const [name, h] of REPORTS) {
    const ch = readyFor("none");
    ch.push(hex(h));
    assert.deepEqual(res(ch.next()), breach("bad-frame-type"), name);
  }
  // Even a frame of the right shape arriving a byte at a time.
  const slow = readyFor("none");
  for (const b of goldenBytes(REPORTS, 3)) slow.push(Uint8Array.of(b));
  assert.deepEqual(res(slow.next()), breach("bad-frame-type"));
});

test("6a.F05 two reports in one write are read in order, and a breach is terminal and releases the reader", () => {
  // Each report answers its own probe, so the second probe goes out after the first answer was taken.
  const ch = readyFor("grown");
  ch.push(cat(goldenBytes(REPORTS, 0), goldenBytes(REPORTS, 3)));
  assert.deepEqual(res(ch.next()), { k: "report", r: REPORTS[0]?.[2] });
  ask(ch, "pong");
  assert.deepEqual(res(ch.next()), { k: "report", r: REPORTS[3]?.[2] });

  const bad = readyFor("pong");
  bad.push(cat(logFrame(), goldenBytes(REPORTS, 3)));
  assert.deepEqual(res(bad.next()), breach("bad-frame-type"));
  assert.equal(bad.buffered, 0);
  assert.equal(bad.allocated, 0);
  bad.push(goldenBytes(REPORTS, 3));
  assert.deepEqual(res(bad.next()), breach("bad-frame-type"), "a later frame changes nothing");
  assert.equal(bad.buffered, 0);
  assert.equal(bad.allocated, 0);
});

// The state frame's own limits (a canary's state frame is capped beyond the frame cap).
const names = (n: number) => Array.from({ length: n }, (_, i) => "N" + i);
const recs = (n: number) => Array.from({ length: n }, (_, i) => [i, i % 2] as const);
test("6a.F06 state limits: 64 env names, 64 fd records and 4,096 bytes of text decode, one more of each is bad-frame", () => {
  const read = (body: string) => decodeReport(rawState(body), "state");
  const at = read(stateBody(names(64), recs(64), "a".repeat(4096)));
  assert.equal(at.k, "report");
  if (at.k === "report" && at.r.k === "state") {
    assert.equal(at.r.env.length, 64);
    assert.equal(at.r.fds.length, 64);
    assert.equal(at.r.limits.length, 4096);
  }
  const bad: [string, string][] = [
    ["65 env names", stateBody(names(65), [], "")],
    ["65 fd records", stateBody([], recs(65), "")],
    ["4,097 bytes of text", stateBody([], [], "a".repeat(4097))],
    // The cap counts bytes: 2,048 two-byte characters fit, 2,049 do not.
    ["2,049 two-byte characters", stateBody([], [], "é".repeat(2049))],
    ["an fd open byte of 2", envHex([]) + "01000000" + "03000000" + "02" + strh("")],
    ["an fd open byte of 255", envHex([]) + "01000000" + "03000000" + "ff" + strh("")],
  ];
  for (const [name, body] of bad) assert.deepEqual(res(read(body)), breach("bad-frame"), name);
  assert.equal(read(stateBody([], [], "é".repeat(2048))).k, "report");

  // The same limits through the channel.
  for (const [name, body] of bad) {
    const ch = readyFor("state");
    ch.push(frameBytes(0x22, 0, body));
    assert.deepEqual(res(ch.next()), breach("bad-frame"), "channel, " + name);
  }
});

test("6a.F06 a count that the bytes present cannot hold is bad-frame, with nothing sized from it", () => {
  const lies: [string, string][] = [
    ["env count 0xFFFFFFFF and no bytes", "ffffffff"],
    ["env count 5 with two names", "05000000" + strh("a") + strh("b")],
    ["env count 1 and a name longer than the body", "01000000" + "ffffff7f" + "6161"],
    ["fd count 0xFFFFFFFF", envHex([]) + "ffffffff"],
    ["fd count 3 with two records", envHex([]) + "03000000" + u32h(3) + "00" + u32h(4) + "01"],
    ["a text longer than the body", envHex([]) + fdsHex([]) + "ffffffff" + "61"],
    ["a text of 0xFFFFFFFF bytes", envHex([]) + fdsHex([]) + "ffffffff"],
  ];
  for (const [name, body] of lies)
    assert.deepEqual(res(decodeReport(rawState(body), "state")), breach("bad-frame"), name);
  // A count over 64 is refused from the count alone, so the frame's item cap (65,536) never gets to speak: bad-frame.
  assert.deepEqual(
    res(decodeReport(rawState(stateBody(names(65_537), [], "")), "state")),
    breach("bad-frame"),
    "65,537 names",
  );
  assert.deepEqual(
    res(decodeReport(rawState(stateBody([], recs(65_537), "")), "state")),
    breach("bad-frame"),
    "65,537 records",
  );
});

test("6a.F06 numeric fields at and past their limits: 2^53-1 and 2^32-1 decode, 2^53 and 0xFF..FF are bad-frame", () => {
  const atMax = decodeReport(rawState(stateBody([], [[0xffffffff, 1]], "")), "state");
  assert.deepEqual(res(atMax), {
    k: "report",
    r: { k: "state", env: [], fds: [{ fd: 4_294_967_295, open: true }], limits: "" },
  });
  const tooBig = [
    ["2^53", u64h(2n ** 53n)],
    ["2^53+1", u64h(2n ** 53n + 1n)],
    ["2^63", u64h(2n ** 63n)],
    ["2^64-1", u64h(2n ** 64n - 1n)],
  ] as const;
  for (const [name, n] of tooBig) {
    assert.deepEqual(
      res(decodeReport(raw(0x20, 0, n + "01"), "grown")),
      breach("bad-frame"),
      "grown reachedBytes " + name,
    );
    assert.deepEqual(
      res(decodeReport(raw(0x21, 0, n), "pong")),
      breach("bad-frame"),
      "pong " + name,
    );
    assert.deepEqual(
      res(decodeFromHost(raw(0xa0, 0, n), { k: "probe" })),
      breach("bad-frame"),
      "grow " + name,
    );
  }
  assert.deepEqual(res(decodeReport(raw(0x21, 0, u64h(2n ** 53n - 1n)), "pong")), {
    k: "report",
    r: { k: "pong", heldBytes: 2 ** 53 - 1 },
  });
  // A bool is 0 or 1 and nothing else.
  for (const b of ["02", "7f", "ff"])
    assert.deepEqual(
      res(decodeReport(raw(0x20, 0, u64h(1) + b), "grown")),
      breach("bad-frame"),
      "refused byte " + b,
    );
});

test("6a.F06 a string that is not UTF-8 is bad-utf8, a byte order mark survives, and a lone surrogate encodes as U+FFFD", () => {
  const badText: [string, string][] = [
    ["an overlong NUL", "02000000 c080"],
    ["a surrogate half", "03000000 eda080"],
    ["a cut sequence", "02000000 e282"],
    ["a byte that never occurs", "01000000 ff"],
    ["above U+10FFFF", "04000000 f4908080"],
  ];
  for (const [name, text] of badText) {
    assert.deepEqual(
      res(decodeReport(rawState("01000000" + text + fdsHex([]) + strh("")), "state")),
      breach("bad-utf8"),
      "env name, " + name,
    );
    assert.deepEqual(
      res(decodeReport(rawState(envHex([]) + fdsHex([]) + text), "state")),
      breach("bad-utf8"),
      "limits, " + name,
    );
  }
  const bom = decodeReport(rawState("01000000 04000000 efbbbf41" + fdsHex([]) + strh("")), "state");
  assert.deepEqual(res(bom), {
    k: "report",
    r: { k: "state", env: [String.fromCharCode(0xfeff) + "A"], fds: [], limits: "" },
  });
  // The encoder writes a lone surrogate as U+FFFD (ef bf bd), as slice 5's strings do.
  const lone = encodeReport({
    k: "state",
    env: [String.fromCharCode(0xd800)],
    fds: [],
    limits: "",
  });
  assert.equal(
    bytesOf(lone),
    norm("18000000 22 00000000 01000000 03000000 efbfbd 00000000 00000000"),
  );
});

test("6a.F06 a decoded report is built only from the table: null prototypes, exactly its keys, nothing a child names", () => {
  const keysOf = (x: object) => Object.keys(x).sort();
  const before = Object.getOwnPropertyNames(Object.prototype).join(",");
  // Env names that are Object.prototype's own names must stay strings in an array.
  const hostile = ["__proto__", "constructor", "toString", "hasOwnProperty", "polluted"];
  const body = stateBody(hostile, [[3, 0]], "__proto__: x");
  const direct = decodeReport(rawState(body), "state");
  assert.equal(direct.k, "report");
  const ch = readyFor("state");
  ch.push(frameBytes(0x22, 0, body));
  const viaChannel = ch.next();
  assert.equal(viaChannel.k, "report");
  for (const d of [direct, viaChannel]) {
    const r = (d as { r: Report & { k: "state" } }).r;
    assert.equal(Object.getPrototypeOf(r), null, "the report");
    assert.deepEqual(keysOf(r), ["env", "fds", "k", "limits"]);
    assert.deepEqual([...r.env], hostile);
    assert.equal(r.fds.length, 1);
    for (const fd of r.fds) {
      assert.equal(Object.getPrototypeOf(fd), null, "an fd record");
      assert.deepEqual(keysOf(fd), ["fd", "open"]);
    }
  }
  const grown = (decodeReport(rawOf(REPORTS[0]?.[1] as string), "grown") as { r: object }).r;
  assert.equal(Object.getPrototypeOf(grown), null);
  assert.deepEqual(keysOf(grown), ["k", "reachedBytes", "refused"]);
  const pong = (decodeReport(rawOf(REPORTS[3]?.[1] as string), "pong") as { r: object }).r;
  assert.equal(Object.getPrototypeOf(pong), null);
  assert.deepEqual(keysOf(pong), ["heldBytes", "k"]);
  assert.equal(Object.getOwnPropertyNames(Object.prototype).join(","), before);
  assert.equal(({} as Res).polluted, undefined);
});

test("6a.F06 the list-item cap applies across a report's lists: at the cap decodes, one over is over-cap", () => {
  // 3 names and 2 fds are 5 items in one frame; the real cap is 65,536 and a test lowers it.
  const body = stateBody(names(3), recs(2), "");
  assert.equal(decodeReport(rawState(body), "state", { maxItems: 5 }).k, "report");
  assert.deepEqual(res(decodeReport(rawState(body), "state", { maxItems: 4 })), { k: "over-cap" });
  assert.deepEqual(
    res(decodeReport(rawState(stateBody(names(2), recs(3), "")), "state", { maxItems: 4 })),
    { k: "over-cap" },
    "the count runs across both lists",
  );
  // A canary at the real limits stays far under the real cap.
  const worst = decodeReport(rawState(stateBody(names(64), recs(64), "")), "state");
  assert.equal(worst.k, "report");
  assert.ok(64 + 64 < MAX_LIST_ITEMS);
});

test("6a.F06 a report over the frame cap is refused before its fields are read, and a frame at the cap is read", () => {
  // The hello is 94 bytes whole and the cap covers it, so the cap is 94 and the state frames are 94 and 95 bytes whole.
  const hello = helloFrame().length;
  assert.equal(hello, 94);
  const stateOf = (limits: string): [Uint8Array, Report] => [
    frameBytes(0x22, 0, stateBody([], [[3, 0]], limits)),
    { k: "state", env: [], fds: [{ fd: 3, open: false }], limits },
  ];
  const [state, stateReport] = stateOf("a".repeat(68));
  assert.equal(state.length, 94);
  const exact = readyFor("state", { maxFrameBytes: 94 });
  exact.push(state);
  assert.deepEqual(res(exact.next()), { k: "report", r: stateReport });

  // After the hello the proof channel has no over-cap result, so an oversize report is a breach.
  const over = readyFor("state", { maxFrameBytes: 94 });
  over.push(stateOf("a".repeat(69))[0]);
  assert.deepEqual(res(over.next()), breach("bad-frame"));
  assert.equal(over.buffered, 0);
  assert.equal(over.allocated, 0);

  // Declared lengths only: the channel allocates nothing for bytes that never arrive.
  for (const len of [67_108_861, 0xffffffff]) {
    const ch = readyFor("state");
    ch.push(hex(u32h(len)));
    assert.deepEqual(res(ch.next()), breach("bad-frame"), "declared " + len);
    assert.equal(ch.allocated, 0);
  }
  // Under "none" an oversize frame is a breach too.
  const none = readyFor("none", { maxFrameBytes: 94 });
  none.push(stateOf("a".repeat(69))[0]);
  assert.equal(res(none.next()).k, "breach");
});

// An invalid UTF-8 name that opens a list, then valid names after it. 0xC0 0x80 is an overlong NUL.
const badFirstName = (count: number) =>
  u32h(count) + "02000000 c080" + Array.from({ length: count - 1 }, () => strh("a")).join("");
const BAD_UTF8 = breach("bad-utf8");

const names65 = () => rawState(badFirstName(65) + fdsHex([]) + strh(""));
const recs65 = () =>
  rawState(envHex([]) + listh(recs(65).map(([fd, o]) => `${u32h(fd)}0${o}`)) + strh(""));
const text4097 = () => rawState(`${envHex([])}${fdsHex([])}${u32h(4097)}${"61".repeat(4096)}ff`);
// Each frame goes through the decoder and through the proof channel, which must say the same and hold nothing after.
function bothSay(f: RawFrame, why: string, label: string, l: { maxItems?: number } = {}) {
  assert.deepEqual(res(decodeReport(f, "state", l)), breach(why), "decoder, " + label);
  const ch = readyFor("state", l);
  ch.push(frameBytes(0x22, 0, toHex(f.body)));
  assert.deepEqual(res(ch.next()), breach(why), "channel, " + label);
  assert.equal(ch.buffered, 0, label);
  assert.equal(ch.allocated, 0, label);
}

test("6a.F11 65 names whose first is not UTF-8 is bad-frame from the count, never bad-utf8", () => {
  // The same list at 64 reaches the first name, so the fixture is bad UTF-8 by itself.
  assert.deepEqual(
    res(decodeReport(rawState(badFirstName(64) + fdsHex([]) + strh("")), "state")),
    BAD_UTF8,
    "control: 64 names",
  );
  bothSay(names65(), "bad-frame", "65 names");
  bothSay(names65(), "bad-frame", "65 names, item cap 4", { maxItems: 4 });
});

test("6a.F11 a 4,097-byte limits text with one bad byte is bad-frame from the length, never bad-utf8", () => {
  const text4096 = rawState(`${envHex([])}${fdsHex([])}${u32h(4096)}${"61".repeat(4095)}ff`);
  assert.deepEqual(res(decodeReport(text4096, "state")), BAD_UTF8, "control: 4,096 bytes");
  bothSay(text4097(), "bad-frame", "4,097 bytes");
});

test("6a.F11 65 descriptor records are bad-frame from the count, with or without the records present", () => {
  bothSay(recs65(), "bad-frame", "65 records");
  bothSay(recs65(), "bad-frame", "65 records, item cap 4", { maxItems: 4 });
  bothSay(rawState(envHex([]) + u32h(65)), "bad-frame", "65 records, none present");
});

test("6a.F11 a count of 0xFFFFFFFF in a short body is bad-frame and allocates nothing", () => {
  const bodies: [string, string][] = [
    ["names", "ffffffff"],
    ["records", envHex([]) + "ffffffff"],
    ["text", envHex([]) + fdsHex([]) + "ffffffff"],
  ];
  // The frames are built before the measured region; the loop count is fixed (50 passes of 3 bodies).
  const frames = bodies.map(([name, h]) => [name, rawState(h)] as const);
  const growth = arrayBufferGrowth(() => {
    for (let i = 0; i < 50; i++)
      for (const [name, f] of frames)
        assert.deepEqual(res(decodeReport(f, "state")), breach("bad-frame"), name);
  });
  assert.ok(growth < 1024 * 1024, "arrayBuffers grew by " + growth + " bytes");
});

test("6a.F11 the item cap is exact: under the report's total it is over-cap and nothing else, and 64 names with 64 records decode by default", () => {
  const body = stateBody(names(3), recs(2), "x"); // 5 items
  for (const maxItems of [0, 1, 2, 3, 4])
    assert.deepEqual(
      res(decodeReport(rawState(body), "state", { maxItems })),
      { k: "over-cap" },
      "maxItems " + maxItems,
    );
  assert.equal(decodeReport(rawState(body), "state", { maxItems: 5 }).k, "report");
  const full = decodeReport(rawState(stateBody(names(64), recs(64), "")), "state");
  assert.equal(full.k, "report");
  assert.equal((full as unknown as { r: { env: string[]; fds: unknown[] } }).r.env.length, 64);
  assert.equal((full as unknown as { r: { env: string[]; fds: unknown[] } }).r.fds.length, 64);
});

test("6a.F12 an over-cap report reaches the channel as breach bad-frame, releases the reader, and repeats", () => {
  const ch = readyFor("state", { maxItems: 4 });
  ch.push(frameBytes(0x22, 0, stateBody(names(3), recs(2), "")));
  assert.deepEqual(res(ch.next()), breach("bad-frame"));
  assert.equal(ch.buffered, 0);
  assert.equal(ch.allocated, 0);
  assert.deepEqual(res(ch.next()), breach("bad-frame"), "the result repeats");
  ch.push(frameBytes(0x22, 0, stateBody([], [], "")));
  assert.deepEqual(res(ch.next()), breach("bad-frame"), "a later frame changes nothing");
});

test("6a.F13 one probe gets one answer of the kind it asks for; anything else is bad-frame-type", () => {
  // A pong before any ping.
  const early = ready();
  early.push(goldenBytes(REPORTS, 3));
  assert.deepEqual(res(early.next()), breach("bad-frame-type"), "a pong with no probe");
  for (const [name, h] of REPORTS) {
    const ch = ready();
    ch.push(hex(h));
    assert.deepEqual(res(ch.next()), breach("bad-frame-type"), "no probe, " + name);
  }
  // A pong sent in answer to a state probe is the wrong kind.
  const wrong = readyFor("state");
  wrong.push(goldenBytes(REPORTS, 3));
  assert.deepEqual(res(wrong.next()), breach("bad-frame-type"), "a pong for a state probe");

  // Two state reports in one write: the first is the answer, the second a breach.
  const state = goldenBytes(REPORTS, 4);
  const twice = readyFor("state");
  twice.push(cat(state, state));
  assert.deepEqual(res(twice.next()), { k: "report", r: REPORTS[4]?.[2] });
  assert.deepEqual(res(twice.next()), breach("bad-frame-type"), "the second report");
  assert.equal(twice.buffered, 0);

  // A report that arrives after the answer was taken.
  const late = readyFor("pong");
  late.push(goldenBytes(REPORTS, 3));
  assert.deepEqual(res(late.next()), { k: "report", r: REPORTS[3]?.[2] });
  assert.deepEqual(res(late.next()), more);
  late.push(goldenBytes(REPORTS, 3));
  assert.deepEqual(res(late.next()), breach("bad-frame-type"), "a pong after the answer");
  assert.deepEqual(res(late.next()), breach("bad-frame-type"), "terminal");
});

test("6a.F13 a probe while an answer is outstanding is refused with why outstanding and writes nothing", () => {
  for (const first of ["grown", "pong", "state"] as const) {
    const ch = readyFor(first);
    for (const want of ["grown", "pong", "state", "none"] as const)
      assert.deepEqual(
        ch.probe(PROBE_FOR[want]),
        { ok: false, why: "outstanding" },
        "a " + want + " probe while " + first + " is outstanding",
      );
    // The refused probes changed nothing: the one outstanding answer still decodes.
    const answer = REPORTS.find(([, , r]) => r.k === first) as (typeof REPORTS)[number];
    ch.push(hex(answer[1]));
    assert.deepEqual(res(ch.next()), { k: "report", r: answer[2] }, first);
    // With the answer taken, a probe goes out again.
    assert.equal(ch.probe(PROBE_FOR.pong).ok, true, "a probe after the answer of " + first);
  }
});

test("6a.F13 a probe with no answer leaves the channel expecting none, and a probe the encoder refuses leaves nothing outstanding", () => {
  const looped = ready();
  assert.equal(looped.probe({ k: "loop" }).ok, true);
  assert.deepEqual(res(looped.next()), more, "silence after a loop");
  looped.push(goldenBytes(REPORTS, 3));
  assert.deepEqual(res(looped.next()), breach("bad-frame-type"), "any report after a loop");

  // A refused probe sets no expectation: the pong that follows is out of place, and a valid probe is accepted.
  const refused = ready();
  assert.deepEqual(refused.probe({ k: "grow", stopBytes: -1 }), { ok: false, why: "type" });
  assert.equal(refused.probe({ k: "ping" }).ok, true, "no answer was left outstanding");
  const stray = ready();
  assert.deepEqual(stray.probe({ k: "grow", stopBytes: -1 }), { ok: false, why: "type" });
  stray.push(goldenBytes(REPORTS, 3));
  assert.deepEqual(res(stray.next()), breach("bad-frame-type"), "a pong after a refused probe");
});

test("6a.F14 encodeReport cuts a state report to 64 names, 64 records and 4,096 bytes of text on a character boundary", () => {
  const env = Array.from({ length: 70 }, (_, i) => "V" + i);
  const fds = Array.from({ length: 70 }, (_, i) => ({ fd: i, open: i % 2 === 0 }));
  // "é" is 2 bytes at 4,095 and 4,096, so a cut at byte 4,096 would split it; the whole text is 5,000 bytes.
  const straddle = "a".repeat(4095) + "é" + "b".repeat(903);
  assert.equal(new TextEncoder().encode(straddle).length, 5000);
  const e = encodeReport({ k: "state", env, fds, limits: straddle });
  assert.equal(e.ok, true, "the encoder refused: " + JSON.stringify(e));
  const f = unframe((e as { bytes: Uint8Array }).bytes);
  const d = decodeReport(f, "state");
  assert.equal(d.k, "report", "the host reads the frame: " + JSON.stringify(d));
  const r = (d as { r: Report & { k: "state" } }).r;
  assert.deepEqual([...r.env], env.slice(0, 64));
  assert.deepEqual(
    r.fds.map((x) => ({ ...x })),
    fds.slice(0, 64),
  );
  assert.equal(r.limits, "a".repeat(4095), "the cut is before the character that straddles");
  assert.ok(new TextEncoder().encode(r.limits).length <= 4096);

  // Two-byte characters all the way: the cut lands exactly on a boundary at 4,096 bytes.
  const twoByte = encodeReport({ k: "state", env: [], fds: [], limits: "é".repeat(2500) });
  const t = decodeReport(unframe((twoByte as { bytes: Uint8Array }).bytes), "state");
  assert.equal((t as { r: { limits: string } }).r.limits, "é".repeat(2048));

  // Under the caps nothing is cut: 64 names, 64 records and 4,096 bytes survive whole.
  const whole: Report = {
    k: "state",
    env: env.slice(0, 64),
    fds: fds.slice(0, 64),
    limits: "c".repeat(4096),
  };
  const w = decodeReport(unframe(bytesFor(encodeReport(whole))), "state");
  assert.deepEqual(res(w), { k: "report", r: res(whole) });

  // The honest canary's frame goes through the proof channel as a report, not a protocol fault.
  const ch = readyFor("state");
  ch.push((e as { bytes: Uint8Array }).bytes);
  assert.equal(res(ch.next()).k, "report");
});
const bytesFor = (e: Encoded) => {
  assert.equal(e.ok, true);
  return (e as { bytes: Uint8Array }).bytes;
};

test("6a.F07 the child side: first takes a job or a probe, probe takes only a probe, job refuses a probe", () => {
  const job = frameBytes(
    0x81,
    0,
    "00" + strh("x") + "00" + "00" + "00" + "00" + "0000000000000000" + "00" + "00",
  );
  const plainJob = { k: "job", job: { kind: "run", source: "x", http: false, log: false, ms: 0 } };
  for (const [name, h, probe] of PROBES) {
    const first = createChildChannel();
    first.push(hex(h));
    assert.deepEqual(res(first.next({ k: "first" })), { k: "probe", probe }, "first, " + name);

    const only = createChildChannel();
    only.push(hex(h));
    assert.deepEqual(res(only.next({ k: "probe" })), { k: "probe", probe }, "probe, " + name);

    // With a job expected a probe is a tag out of place, as 5.56's anything-else.
    const wrong = createChildChannel();
    wrong.push(hex(h));
    assert.deepEqual(
      res(wrong.next({ k: "job" })),
      { k: "fail", why: "bad-frame-type" },
      "job, " + name,
    );
    const result = createChildChannel();
    result.push(hex(h));
    assert.deepEqual(
      res(result.next({ k: "result", id: 1, iface: "object", fn: "get" })),
      { k: "fail", why: "bad-frame-type" },
      "result, " + name,
    );
  }
  const jobFirst = createChildChannel();
  jobFirst.push(job);
  assert.deepEqual(res(jobFirst.next({ k: "first" })), plainJob);
  const jobAsProbe = createChildChannel();
  jobAsProbe.push(job);
  assert.deepEqual(res(jobAsProbe.next({ k: "probe" })), { k: "fail", why: "unexpected" });
  const jobAsJob = createChildChannel();
  jobAsJob.push(job);
  assert.deepEqual(res(jobAsJob.next({ k: "job" })), plainJob);
  // A result is neither a job nor a probe.
  for (const expect of [{ k: "first" }, { k: "probe" }] as const) {
    const ch = createChildChannel();
    ch.push(frameBytes(0x82, 3, "03"));
    assert.deepEqual(
      res(ch.next(expect)),
      { k: "fail", why: "unexpected" },
      "result as " + expect.k,
    );
  }
  // The child's reader hands over nothing before a whole frame has arrived.
  const none = createChildChannel();
  assert.deepEqual(res(none.next({ k: "first" })), more);
});

test("6a.F07 a malformed probe is a fail with its kind, and the result is terminal", () => {
  const cases: [string, Uint8Array, string][] = [
    ["a ping with a non-zero id", frameBytes(0xa1, 1, ""), "bad-frame"],
    ["a loop with a body byte", frameBytes(0xa2, 0, "00"), "bad-frame"],
    ["a grow with 7 bytes", frameBytes(0xa0, 0, "00000000000000"), "bad-frame"],
    ["a grow past 2^53-1", frameBytes(0xa0, 0, u64h(2n ** 53n)), "bad-frame"],
    ["a report with a count the bytes cannot hold", frameBytes(0xa3, 0, "ffffffff"), "bad-frame"],
    [
      "a report with a byte left over",
      frameBytes(0xa3, 0, "01000000" + u32h(3) + "00"),
      "bad-frame",
    ],
  ];
  for (const [name, bytes, why] of cases) {
    const ch = createChildChannel();
    ch.push(bytes);
    assert.deepEqual(res(ch.next({ k: "first" })), { k: "fail", why }, name);
    ch.push(goldenBytes(PROBES, 3));
    assert.deepEqual(res(ch.next({ k: "first" })), { k: "fail", why }, name + " stays failed");
    assert.equal(ch.buffered, 0);
    assert.equal(ch.allocated, 0);
  }
});

test("6a.F08 encoders refuse what does not fit with why type, never throw, and respect the cap", () => {
  const type = { ok: false, why: "type" };
  assert.deepEqual(encodeProbe({ k: "grow", stopBytes: 2 ** 53 }), type, "a stop over 2^53-1");
  assert.equal(encodeProbe({ k: "grow", stopBytes: 2 ** 53 - 1 }).ok, true);
  assert.deepEqual(encodeProbe({ k: "grow", stopBytes: -1 }), type, "a negative stop");
  assert.deepEqual(encodeProbe({ k: "grow", stopBytes: 1.5 }), type, "a fractional stop");
  assert.deepEqual(encodeProbe({ k: "grow", stopBytes: Number.NaN }), type, "NaN");
  assert.deepEqual(encodeProbe({ k: "report", fds: [-1] }), type, "a negative fd");
  assert.deepEqual(encodeProbe({ k: "report", fds: [2 ** 32] }), type, "an fd over 2^32-1");
  assert.equal(encodeProbe({ k: "report", fds: [2 ** 32 - 1] }).ok, true);
  assert.deepEqual(
    encodeReport({ k: "state", env: [7 as unknown as string], fds: [], limits: "" }),
    type,
    "a non-string env name",
  );
  assert.deepEqual(
    encodeReport({ k: "state", env: [], fds: [{ fd: 2 ** 32, open: true }], limits: "" }),
    type,
    "an fd record over 2^32-1",
  );
  assert.deepEqual(encodeReport({ k: "pong", heldBytes: -1 }), type, "a negative held size");
  assert.deepEqual(encodeReport({ k: "grown", reachedBytes: 1, refused: 1 as never }), type);
  assert.deepEqual(encodeProbe({ k: "unknown" } as never), type, "an unknown probe");
  assert.deepEqual(encodeReport({ k: "unknown" } as never), type, "an unknown report");
  assert.deepEqual(encodeReport(null as never), type, "a null report");
  const trap = {
    k: "pong",
    get heldBytes(): number {
      throw new Error("getter");
    },
  };
  assert.deepEqual(encodeReport(trap as never), type, "a throwing getter");

  const eight: Probe = { k: "report", fds: [3, 4, 5, 6, 7, 8, 9, 10] };
  assert.deepEqual(encodeProbe(eight, { maxFrameBytes: 16 }), { ok: false, why: "over-cap" });
  assert.equal(encodeProbe(eight, { maxFrameBytes: 45 }).ok, true, "45 bytes is the whole frame");
  assert.deepEqual(encodeProbe(eight, { maxFrameBytes: 44 }), { ok: false, why: "over-cap" });
  assert.equal(encodeProbe({ k: "ping" }, { maxFrameBytes: 16 }).ok, true);

  // The proof channel writes the same bytes, under its own cap.
  const ch = proof();
  assert.equal(bytesOf(ch.probe({ k: "ping" })), norm("05000000 a1 00000000"));
  assert.deepEqual(proof({ maxFrameBytes: 16 }).probe(eight), { ok: false, why: "over-cap" });
});

// The generators draw only what the encoders accept, and keep every frame under 4 KiB.
function genProbe(r: Rng): Probe {
  switch (r.int(4)) {
    case 0:
      return { k: "grow", stopBytes: genValue({ k: "safe" }, r) as number };
    case 1:
      return { k: "ping" };
    case 2:
      return { k: "loop" };
    default:
      return { k: "report", fds: Array.from({ length: r.int(9) }, () => r.int(2 ** 32)) };
  }
}
function genReport(r: Rng): Report {
  switch (r.int(3)) {
    case 0:
      return { k: "grown", reachedBytes: genValue({ k: "safe" }, r) as number, refused: r.bool() };
    case 1:
      return { k: "pong", heldBytes: genValue({ k: "safe" }, r) as number };
    default:
      return {
        k: "state",
        env: Array.from({ length: r.int(9) }, () => genString(r)),
        fds: Array.from({ length: r.int(9) }, () => ({ fd: r.int(2 ** 32), open: r.bool() })),
        limits: genString(r),
      };
  }
}
function mutate(b: Uint8Array, r: Rng): Uint8Array {
  const out = Array.from(b);
  switch (r.int(6)) {
    case 0:
      out[r.int(out.length)] = (out[r.int(out.length)] as number) ^ (1 << r.int(8));
      break;
    case 1:
      out[r.int(out.length)] = r.int(256);
      break;
    case 2:
      return b.slice(0, r.int(b.length));
    case 3:
      for (let n = 1 + r.int(8); n > 0; n--) out.push(r.int(256));
      break;
    case 4:
      out.splice(r.int(out.length), 1);
      break;
    default: {
      const v = new DataView(new ArrayBuffer(4));
      v.setUint32(0, r.pick([0, 4, 5, b.length - 3, b.length - 5, r.int(2 ** 32)]), true);
      for (let i = 0; i < 4; i++) out[i] = v.getUint8(i);
    }
  }
  return Uint8Array.from(out);
}
const CODEC = ["bad-frame", "bad-frame-type", "bad-utf8"];
const KINDS = ["grown", "pong", "state"] as const;

// Pushes chunks and reads until more or a terminal result. A report or a probe is not terminal, so it collects.
function drain(
  push: (c: Uint8Array) => void,
  next: () => unknown,
  chunks: readonly Uint8Array[],
  terminal: (x: Res) => boolean,
): Res[] {
  const seen: Res[] = [];
  for (const c of chunks) {
    push(c);
    for (let guard = 0; guard < 32; guard++) {
      const x = res(next());
      seen.push(x);
      if (x.k === "more" || terminal(x)) break;
    }
  }
  return seen;
}
const results = (seen: Res[]) => seen.filter((x) => x.k !== "more");

test("6a.F09 round trip: 2,000 random probes and reports in chunks of 1 to 64 bytes through the matching channel (seed 0x5EED0611)", () => {
  const r = prng(0x5eed0611);
  for (let i = 0; i < 2000; i++) {
    if (r.bool()) {
      const p = genProbe(r);
      const e = encodeProbe(p);
      assert.equal(e.ok, true, "iteration " + i + " " + JSON.stringify(p));
      const bytes = (e as { bytes: Uint8Array }).bytes;
      assert.ok(bytes.length < 4096);
      const ch = createChildChannel();
      const seen = drain(
        (c) => ch.push(c),
        () => ch.next({ k: "first" }),
        splitRandom(bytes, r, 64),
        (x) => x.k !== "probe",
      );
      assert.deepEqual(
        results(seen),
        [{ k: "probe", probe: res(p) }],
        "iteration " + i + " probe " + toHex(bytes.slice(0, 24)),
      );
    } else {
      const rep = genReport(r);
      const e = encodeReport(rep);
      assert.equal(e.ok, true, "iteration " + i + " " + JSON.stringify(rep));
      const bytes = (e as { bytes: Uint8Array }).bytes;
      assert.ok(bytes.length < 4096);
      const ch = readyFor(rep.k);
      const seen = drain(
        (c) => ch.push(c),
        () => ch.next(),
        splitRandom(bytes, r, 64),
        (x) => x.k !== "report",
      );
      assert.deepEqual(
        results(seen),
        [{ k: "report", r: res(rep) }],
        "iteration " + i + " report " + toHex(bytes.slice(0, 24)),
      );
    }
  }
});

test("6a.F09 mutations: 2,000 mutated probes and reports in random chunks never throw and stay in the fixed result sets (seed 0x5EED0612)", () => {
  const r = prng(0x5eed0612);
  for (let i = 0; i < 2000; i++) {
    const toChild = r.bool();
    const probe = toChild ? genProbe(r) : undefined;
    const report = toChild ? undefined : genReport(r);
    const e = probe ? encodeProbe(probe) : encodeReport(report as Report);
    assert.equal(e.ok, true);
    const valid = (e as { bytes: Uint8Array }).bytes;
    assert.ok(valid.length < 4096, "frames stay under 4 KiB");
    // One in four is unmutated, so the fuzz keeps a control that must get through.
    const control = r.int(4) === 0;
    const bytes = control ? valid : mutate(valid, r);
    const label =
      "iteration " +
      i +
      " (" +
      (toChild ? "probe" : "report") +
      ", " +
      toHex(bytes.slice(0, 24)) +
      ")";
    const chunks = splitRandom(bytes, r, 64);
    if (toChild) {
      const ch = createChildChannel();
      const expect = control
        ? r.pick([{ k: "first" }, { k: "probe" }] as const)
        : r.pick([
            { k: "first" },
            { k: "probe" },
            { k: "job" },
            { k: "result", id: 1, iface: "object", fn: "get" },
          ] as const);
      const seen = drain(
        (c) => ch.push(c),
        () => ch.next(expect),
        chunks,
        (x) => x.k === "fail",
      );
      for (const x of seen) {
        assert.ok(["more", "job", "probe", "result", "fail"].includes(x.k as string), label);
        if (x.k === "fail")
          assert.ok(
            [...CODEC, "over-cap", "unexpected"].includes(x.why as string),
            label + " " + JSON.stringify(x),
          );
      }
      const last = seen[seen.length - 1] as Res | undefined; // a mutation can leave no bytes to push
      if (last?.k === "fail") {
        assert.equal(ch.buffered, 0, label);
        assert.equal(ch.allocated, 0, label);
        assert.deepEqual(res(ch.next(expect)), last, label);
      }
      if (control) assert.deepEqual(results(seen), [{ k: "probe", probe: res(probe) }], label);
    } else {
      const expect = control ? (report as Report).k : r.pick([...KINDS, "none"] as const);
      const ch = readyFor(expect);
      const seen = drain(
        (c) => ch.push(c),
        () => ch.next(),
        chunks,
        (x) => x.k === "breach",
      );
      for (const x of seen) {
        assert.ok(["more", "report", "breach"].includes(x.k as string), label);
        if (x.k === "breach")
          assert.ok(CODEC.includes(x.why as string), label + " " + JSON.stringify(x));
      }
      const last = seen[seen.length - 1] as Res | undefined;
      if (last?.k === "breach") {
        assert.equal(ch.buffered, 0, label);
        assert.equal(ch.allocated, 0, label);
        assert.deepEqual(res(ch.next()), last, label);
      }
      if (control) assert.deepEqual(results(seen), [{ k: "report", r: res(report) }], label);
    }
  }
});

// The proof channel's own frame cap, the env name cap and the closed state.
const HEADER_BYTES = 9; // the reader's fixed header: length, type and id
const CLOSED = { ok: false, why: "closed" };

// The first bytes of a frame of totalBytes whole, with filler after them: a declared length that is refused on the length
// never needs the rest.
const declared = (totalBytes: number, type: number, sent = 0): Uint8Array =>
  cat(
    hex(u32h(totalBytes - 4) + type.toString(16).padStart(2, "0") + u32h(0)),
    new Uint8Array(sent),
  );
// A state frame whose env list is the given raw name entries (each already a u32 length and its bytes).
const stateWith = (entries: readonly string[]): Uint8Array =>
  frameBytes(0x22, 0, listh(entries) + fdsHex([]) + strh(""));
const nameEntry = (bytesHex: string): string => u32h(bytesHex.length / 2) + bytesHex;

test("6a.F15 the proof channel's constants: a frame is at most 32,768 bytes and an env name 256", () => {
  assert.equal(PROOF_MAX_FRAME_BYTES, 32_768);
  assert.equal(PROOF_NAME_BYTES, 256);
  // The largest honest state report fits: 9 + 4 + 64 x (4 + 256) + 4 + 64 x 5 + 4 + 4,096.
  assert.equal(9 + 4 + 64 * (4 + 256) + 4 + 64 * 5 + 4 + 4096, 21_077);
});

test("6a.F15 a name over 256 bytes is bad-frame from its length, before its bytes are decoded", () => {
  // 257 bytes, the first an invalid byte: the length decides, never bad-utf8.
  const bad257 = nameEntry("ff" + "61".repeat(256));
  const ch = readyFor("state");
  ch.push(stateWith([bad257]));
  assert.deepEqual(res(ch.next()), breach("bad-frame"));
  // The same through the decoder.
  assert.deepEqual(res(decodeReport(unframe(stateWith([bad257])), "state")), breach("bad-frame"));
  // A later name is held to the cap too, and a declared length alone is enough.
  const later = readyFor("state");
  later.push(stateWith([nameEntry("61"), nameEntry("61".repeat(257))]));
  assert.deepEqual(res(later.next()), breach("bad-frame"), "the second name is 257 bytes");
  const declaredOnly = readyFor("state");
  declaredOnly.push(frameBytes(0x22, 0, u32h(1) + u32h(257)));
  assert.deepEqual(res(declaredOnly.next()), breach("bad-frame"), "257 declared, none present");
  // 64 names of 16,000 bytes (a 1,024,277-byte frame) never reaches the decoder.
  const big = readyFor("state");
  big.push(declared(1_024_277, 0x22, 100));
  assert.deepEqual(res(big.next()), breach("bad-frame"));
  assert.equal(big.allocated, 0);
});

test("6a.F15 a name of exactly 256 bytes decodes, and its invalid byte is still bad-utf8", () => {
  const exact = "b".repeat(256);
  const ch = readyFor("state");
  ch.push(stateWith([nameEntry(toHex(new TextEncoder().encode(exact)))]));
  assert.deepEqual(res(ch.next()), {
    k: "report",
    r: { k: "state", env: [exact], fds: [], limits: "" },
  });
  const bad = readyFor("state");
  bad.push(stateWith([nameEntry("ff" + "61".repeat(255))]));
  assert.deepEqual(res(bad.next()), breach("bad-utf8"));
  // The honest maximum: 64 names of 256 bytes is a 21,077-byte frame and a report.
  const full = Array.from({ length: 64 }, (_, i) => String(i).padStart(2, "0") + "c".repeat(254));
  const max = readyFor("state");
  const e = encodeReport({
    k: "state",
    env: full,
    fds: recs(64).map(([fd, o]) => ({ fd, open: o === 1 })),
    limits: "d".repeat(4096),
  });
  assert.equal(bytesFor(e).length, 21_077);
  max.push(bytesFor(e));
  assert.equal(res(max.next()).k, "report");
});

test("6a.F15 before the hello a frame over 32,768 bytes is not-started over-cap, and one at the cap is read", () => {
  // A hello of exactly 32,768 bytes with a different pin is read as a hello: runner-pin, not over-cap.
  const pad = 32_768 - helloFrame().length + PIN.length;
  const atCap = helloFrame({ pin: "p".repeat(pad) });
  assert.equal(atCap.length, 32_768);
  const exact = proof();
  exact.push(atCap);
  assert.deepEqual(res(exact.next()), { k: "not-started", why: "runner-pin" });

  const over = helloFrame({ pin: "p".repeat(pad + 1) });
  assert.equal(over.length, 32_769);
  const real = proof();
  real.push(over);
  assert.deepEqual(res(real.next()), { k: "not-started", why: "over-cap" }, "real bytes");
  assert.equal(real.allocated, 0);
  const lengthOnly = proof();
  lengthOnly.push(declared(32_769, 0x01));
  assert.deepEqual(res(lengthOnly.next()), { k: "not-started", why: "over-cap" }, "declared only");
  // A hello whose pin is 900 KB is never held.
  const huge = proof();
  huge.push(declared(900_100, 0x01, 100));
  assert.deepEqual(res(huge.next()), { k: "not-started", why: "over-cap" });
  assert.equal(huge.allocated, 0);
});

test("6a.F15 after the hello a frame over 32,768 bytes is breach bad-frame, and one at the cap is read", () => {
  // A pong while a report is due: read at the cap (bad-frame-type), refused on its length one byte over (bad-frame).
  const atCap = frameBytes(0x21, 0, "00".repeat(32_768 - HEADER_BYTES));
  assert.equal(atCap.length, 32_768);
  const exact = readyFor("state");
  exact.push(atCap);
  assert.deepEqual(res(exact.next()), breach("bad-frame-type"), "at the cap");
  for (const want of ["grown", "pong", "state", "none"] as const) {
    const real = readyFor(want);
    real.push(frameBytes(0x21, 0, "00".repeat(32_769 - HEADER_BYTES)));
    assert.deepEqual(res(real.next()), breach("bad-frame"), "real bytes, " + want);
    assert.equal(real.allocated, 0);
    const lengthOnly = readyFor(want);
    lengthOnly.push(declared(32_769, 0x21));
    assert.deepEqual(res(lengthOnly.next()), breach("bad-frame"), "declared, " + want);
    assert.equal(lengthOnly.buffered, 0);
  }
  // A pong with 900,008 bytes after its value holds nothing.
  const pong = readyFor("pong");
  pong.push(declared(900_017, 0x21, 100));
  assert.deepEqual(res(pong.next()), breach("bad-frame"));
  assert.equal(pong.allocated, 0);
});

test("6a.F15 allocated never exceeds the frame cap plus the reader's header, in chunks of 1,000 bytes", () => {
  // At most 33 chunks per frame; the stream stops being read at the breach.
  for (const bytes of [
    frameBytes(0x21, 0, "00".repeat(32_768 - HEADER_BYTES)),
    frameBytes(0x21, 0, "00".repeat(40_000 - HEADER_BYTES)),
  ]) {
    const ch = readyFor("state");
    let top = 0;
    for (let at = 0; at < bytes.length; at += 1000) {
      ch.push(bytes.subarray(at, at + 1000));
      top = Math.max(top, ch.allocated);
      while (res(ch.next()).k === "report");
    }
    assert.ok(
      top <= PROOF_MAX_FRAME_BYTES + HEADER_BYTES,
      "allocated " + top + " for a " + bytes.length + "-byte frame",
    );
    assert.equal(ch.allocated, 0, "the breach releases the reader");
  }
});

test("6a.F15 a list over the item cap is over-cap from the name count", () => {
  const f = unframe(stateWith([nameEntry("61"), nameEntry("61"), nameEntry("61")]));
  assert.deepEqual(res(decodeReport(f, "state", { maxItems: 2 })), { k: "over-cap" });
});

test("6a.F15 a Limits above the cap is clamped on the proof channel: 1 MiB still refuses a 40,000-byte frame", () => {
  const frame = (type: number) => frameBytes(type, 0, "00".repeat(40_000 - HEADER_BYTES));
  const hello = proof({ maxFrameBytes: 1 << 20 });
  hello.push(frame(0x01));
  assert.deepEqual(res(hello.next()), { k: "not-started", why: "over-cap" }, "before the hello");
  const after = readyFor("state", { maxFrameBytes: 1 << 20 });
  after.push(frame(0x22));
  assert.deepEqual(res(after.next()), breach("bad-frame"), "after the hello");
  const huge = readyFor("state", { maxFrameBytes: 0xffffffff });
  huge.push(declared(1_024_277, 0x22, 100));
  assert.deepEqual(res(huge.next()), breach("bad-frame"), "the largest limit");
  const nan = proof({ maxFrameBytes: Number.NaN });
  nan.push(frame(0x01));
  assert.deepEqual(res(nan.next()), { k: "not-started", why: "over-cap" }, "NaN keeps the cap");
  // A lower limit still lowers it.
  const low = proof({ maxFrameBytes: 16 });
  low.push(helloFrame());
  assert.deepEqual(res(low.next()), { k: "not-started", why: "over-cap" });
});

test("6a.F15 encodeReport cuts a 300-byte name to 256 bytes on a character boundary, and the host accepts it", () => {
  // The two-byte "é" starts at byte 255, so a cut at 256 would split it.
  const name = "a".repeat(255) + "é" + "b".repeat(43);
  assert.equal(new TextEncoder().encode(name).length, 300);
  const e = encodeReport({ k: "state", env: [name, "ok"], fds: [], limits: "" });
  const d = decodeReport(unframe(bytesFor(e)), "state");
  assert.deepEqual(res(d), {
    k: "report",
    r: { k: "state", env: ["a".repeat(255), "ok"], fds: [], limits: "" },
  });
  // Whole characters survive up to the cap: 128 two-byte characters are exactly 256 bytes.
  const two = "é".repeat(150);
  const t = decodeReport(
    unframe(bytesFor(encodeReport({ k: "state", env: [two], fds: [], limits: "" }))),
    "state",
  );
  assert.deepEqual(res(t), {
    k: "report",
    r: { k: "state", env: ["é".repeat(128)], fds: [], limits: "" },
  });
  // Through the channel: 64 names of 300 bytes is a report, never a fault.
  const ch = readyFor("state");
  ch.push(
    bytesFor(
      encodeReport({
        k: "state",
        env: Array.from({ length: 64 }, () => name),
        fds: [],
        limits: "",
      }),
    ),
  );
  assert.equal(res(ch.next()).k, "report");
});

test("6a.F16 a probe after the session ended is closed and writes nothing", () => {
  const ended: [string, () => ProofChannel][] = [
    [
      "a start error",
      () => {
        const ch = proof();
        ch.push(frameBytes(0x02, 0, "01"));
        assert.deepEqual(res(ch.next()), { k: "not-started", why: "child-setup" });
        return ch;
      },
    ],
    [
      "a pin mismatch",
      () => {
        const ch = proof();
        ch.push(helloFrame({ pin: "pin-2" }));
        assert.deepEqual(res(ch.next()), { k: "not-started", why: "runner-pin" });
        return ch;
      },
    ],
    [
      "an over-cap hello",
      () => {
        const ch = proof();
        ch.push(declared(32_769, 0x01));
        assert.deepEqual(res(ch.next()), { k: "not-started", why: "over-cap" });
        return ch;
      },
    ],
    [
      "a breach with no answer outstanding",
      () => {
        const ch = ready();
        ch.push(goldenBytes(REPORTS, 3));
        assert.deepEqual(res(ch.next()), breach("bad-frame-type"));
        return ch;
      },
    ],
    [
      "a breach with an answer outstanding",
      () => {
        const ch = readyFor("pong");
        ch.push(logFrame());
        assert.deepEqual(res(ch.next()), breach("bad-frame-type"));
        return ch;
      },
    ],
  ];
  for (const [name, make] of ended)
    for (const want of ["grown", "pong", "state", "none"] as const) {
      const ch = make();
      assert.deepEqual(ch.probe(PROBE_FOR[want]), CLOSED, name + ", a " + want + " probe");
      // The refusal holds nothing: the reader stays released.
      assert.equal(ch.allocated, 0, name);
    }
});

test("6a.F16 a probe sent before the hello, then a start error or a refused hello, is closed and not outstanding", () => {
  for (const [name, bytes] of [
    ["a start error", frameBytes(0x02, 0, "00")],
    ["a pin mismatch", helloFrame({ pin: "pin-2" })],
    ["a digest mismatch", helloFrame({ integrity: "cd".repeat(32) })],
  ] as const) {
    const ch = proof();
    assert.equal(ch.probe({ k: "ping" }).ok, true, name + ", the probe before the hello");
    assert.deepEqual(
      ch.probe({ k: "ping" }),
      { ok: false, why: "outstanding" },
      name + " before it ends",
    );
    ch.push(bytes);
    assert.equal(res(ch.next()).k, "not-started", name);
    assert.deepEqual(ch.probe({ k: "ping" }), CLOSED, name);
  }
});

test("6a.F16 after a loop probe the session takes no further probe, and a pong is a breach", () => {
  const ch = ready();
  assert.equal(ch.probe({ k: "loop" }).ok, true);
  for (const want of ["grown", "pong", "state", "none"] as const)
    assert.deepEqual(ch.probe(PROBE_FOR[want]), CLOSED, "a " + want + " probe after a loop");
  assert.deepEqual(res(ch.next()), more, "a loop's answer is silence");
  ch.push(goldenBytes(REPORTS, 3));
  assert.deepEqual(res(ch.next()), breach("bad-frame-type"), "a pong after a loop");
  assert.deepEqual(ch.probe({ k: "ping" }), CLOSED, "and still closed after the breach");

  // A loop sent before the hello closes the session the same way.
  const early = proof();
  assert.equal(early.probe({ k: "loop" }).ok, true);
  assert.deepEqual(early.probe({ k: "ping" }), CLOSED);
  early.push(helloFrame());
  assert.deepEqual(res(early.next()), { k: "ready", pid: 1234 });
  assert.deepEqual(early.probe({ k: "ping" }), CLOSED, "after the hello too");
});

test("6a.F16 an open session still takes a probe after an answer, and a refused probe does not close it", () => {
  const ch = readyFor("pong");
  ch.push(goldenBytes(REPORTS, 3));
  assert.equal(res(ch.next()).k, "report");
  assert.deepEqual(ch.probe({ k: "grow", stopBytes: -1 }), { ok: false, why: "type" });
  assert.equal(ch.probe({ k: "ping" }).ok, true);
});

test("6a.F17 a limits text over 4,096 bytes that starts with U+FEFF is cut to a prefix of itself", () => {
  const text = "﻿" + "a".repeat(5000);
  const d = decodeReport(
    unframe(bytesFor(encodeReport({ k: "state", env: [], fds: [], limits: text }))),
    "state",
  );
  const limits = (d as { r: { limits: string } }).r.limits;
  assert.ok(text.startsWith(limits), "the cut text is a prefix of the original");
  assert.equal(limits.charCodeAt(0), 0xfeff, "the byte order mark is kept");
  assert.equal(new TextEncoder().encode(limits).length, 4096);
});

// Checked by the compiler: the proof channel's probe may refuse with "outstanding" or "closed", and the encoders'
// Encoded refuses with neither. A missing or extra key is a type error in this file.
type Refusal<T> = T extends { ok: false; why: infer W } ? W : never;
const encoderRefusals: Record<Refusal<Encoded>, true> = { "over-cap": true, type: true };
const probeRefusals: Record<Refusal<ReturnType<ProofChannel["probe"]>>, true> = {
  "over-cap": true,
  type: true,
  outstanding: true,
  closed: true,
};
test("6a.F18 Encoded refuses with over-cap or type only, and the proof channel's probe adds outstanding and closed", () => {
  assert.deepEqual(Object.keys(encoderRefusals), ["over-cap", "type"]);
  assert.equal(Object.keys(probeRefusals).length, 4);
  const r = ready().probe({ k: "ping" });
  if (!r.ok) assert.ok(r.why === "outstanding" || r.why === "closed");
  const looped = ready();
  looped.probe({ k: "loop" });
  assert.deepEqual(looped.probe({ k: "ping" }), CLOSED);
});

// The same scan 5.08 runs over src/process, narrowed to the two modules these frames and channels live in.
const IMPORT = /(?:^|\n)[ \t]*(?:import|export)(\s+type)?\s[^;]*?from\s*["']([^"']+)["']/g;
test("6a.F10 frames.ts and channel.ts import no node: module, and dispatch.ts and runner.ts only as types", () => {
  const builtins = new Set(builtinModules);
  for (const f of ["frames.ts", "channel.ts"]) {
    const text = readFileSync(new URL("../src/process/" + f, import.meta.url), "utf8");
    const imports = [...text.matchAll(IMPORT)].map((m) => ({
      typeOnly: m[1] !== undefined,
      spec: m[2] as string,
    }));
    assert.ok(imports.length > 0, f + " has imports to scan");
    for (const i of imports) {
      assert.ok(!i.spec.startsWith("node:") && !builtins.has(i.spec), f + " imports " + i.spec);
      if (/(^|\/)(dispatch|runner)\.ts$/.test(i.spec))
        assert.ok(i.typeOnly, f + " must import " + i.spec + " with import type");
    }
  }
});
