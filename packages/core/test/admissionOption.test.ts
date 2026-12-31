// The `admission` createCore option (ADR 0036 sections 7 and 8, R1, R2, R12): on by default, `false` turns it off, whole
// numbers only, the figures' floor and the rule that a share fits the server's total. What the defaults are is read
// off what a core does with them; the startup refusals say what an option may be.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CoreOptions } from "../src/index.ts";
import {
  adm,
  arig,
  MiB,
  okVerb,
  okVerbPublic,
  post,
  refusedRoot,
  until,
} from "./admission.helpers.ts";
import { makeCore } from "./helpers.ts";

const mk = (admission: unknown) => makeCore({ admission } as unknown as Partial<CoreOptions>);
const refused = (admission: unknown, kind: ErrorConstructor) =>
  assert.throws(
    () => mk(admission),
    (e: unknown) => e instanceof kind,
  );

// Calls held at once from one caller (or from the anonymous bucket) before the next is refused.
async function capacity(over: Parameters<typeof arig>[0], as: string | null, n = 12) {
  const r = arig(over);
  await okVerbPublic(r);
  const calls = Array.from({ length: n }, () => post(r, "k:v", as));
  // Wait for the runner to hold what it will hold, then count what was refused at once.
  await until(() => r.stub.h.entered >= 8, "eight calls in the runner");
  await new Promise((f) => setTimeout(f, 100));
  const held = r.stub.h.entered;
  r.stub.h.release();
  const statuses = (await Promise.all(calls)).map((x) => x.status);
  return { held, statuses };
}

describe("the admission option: what it accepts", () => {
  it("is accepted absent, false, and as a whole object", () => {
    mk(undefined);
    mk(false);
    mk(adm());
  });

  it("takes the smallest figures: calls 1 and every byte figure at 16 MiB", () => {
    mk({
      maxBytes: 16 * MiB,
      caller: { calls: 1, bytes: 16 * MiB },
      anonymous: { calls: 1, bytes: 16 * MiB },
    });
  });

  for (const [name, value] of [
    ["a string", "yes"],
    ["a number", 8],
    ["null", null],
    ["an array", []],
  ] as const) {
    it(`${name} is a TypeError`, () => refused(value, TypeError));
  }

  const base = () => adm();
  type Mut = (o: Limits) => void;
  type Limits = ReturnType<typeof adm>;
  const bad: [string, Mut, ErrorConstructor][] = [
    ["maxBytes as a string", (o) => ((o as { maxBytes: unknown }).maxBytes = "256"), TypeError],
    ["caller as a string", (o) => ((o as { caller: unknown }).caller = "x"), TypeError],
    ["anonymous as null", (o) => ((o as { anonymous: unknown }).anonymous = null), TypeError],
    ["caller.calls as a string", (o) => ((o.caller as { calls: unknown }).calls = "8"), TypeError],
    [
      "anonymous.calls as a string",
      (o) => ((o.anonymous as { calls: unknown }).calls = "8"),
      TypeError,
    ],
    ["caller.bytes as a string", (o) => ((o.caller as { bytes: unknown }).bytes = "x"), TypeError],
    [
      "anonymous.bytes as a bigint",
      (o) => ((o.anonymous as { bytes: unknown }).bytes = 20n),
      TypeError,
    ],
    ["caller.calls 0", (o) => (o.caller.calls = 0), RangeError],
    ["caller.calls -1", (o) => (o.caller.calls = -1), RangeError],
    ["anonymous.calls 0", (o) => (o.anonymous.calls = 0), RangeError],
    ["caller.bytes below 16 MiB", (o) => (o.caller.bytes = 16 * MiB - 1), RangeError],
    ["anonymous.bytes below 16 MiB", (o) => (o.anonymous.bytes = 16 * MiB - 1), RangeError],
    ["maxBytes below 16 MiB", (o) => (o.maxBytes = 16 * MiB - 1), RangeError],
  ];
  for (const [name, mutate, kind] of bad) {
    it(`${name} is a ${kind.name}`, () => {
      const o = base();
      mutate(o);
      refused(o, kind);
    });
  }

  // A fraction, NaN or Infinity is not a whole number: either error says so.
  for (const v of [8.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    for (const [name, put] of [
      ["caller.calls", (o: Limits, x: number) => (o.caller.calls = x)],
      ["anonymous.calls", (o: Limits, x: number) => (o.anonymous.calls = x)],
      ["caller.bytes", (o: Limits, x: number) => (o.caller.bytes = x)],
      ["anonymous.bytes", (o: Limits, x: number) => (o.anonymous.bytes = x)],
      ["maxBytes", (o: Limits, x: number) => (o.maxBytes = x)],
    ] as const) {
      it(`${name} ${v} is refused`, () => {
        const o = base();
        put(o, v);
        assert.throws(
          () => mk(o),
          (e: unknown) => e instanceof TypeError || e instanceof RangeError,
        );
      });
    }
  }
});

describe("the admission option: a share fits the server's total (R12)", () => {
  it("a caller.bytes over maxBytes is a RangeError at createCore", () => {
    refused(
      { ...adm({ maxBytes: 32 * MiB }), caller: { calls: 8, bytes: 32 * MiB + 1 } },
      RangeError,
    );
  });

  it("an anonymous.bytes over maxBytes is a RangeError at createCore", () => {
    refused(
      { ...adm({ maxBytes: 32 * MiB }), anonymous: { calls: 8, bytes: 32 * MiB + 1 } },
      RangeError,
    );
  });

  it("a share equal to maxBytes is accepted", () => {
    mk(adm({ maxBytes: 32 * MiB, bytes: 32 * MiB }));
  });
});

describe("the admission option: the ruled defaults, on a core that names none of them", () => {
  it("a caller holds 8 calls at once and the ninth is 429 quota", async () => {
    const { held, statuses } = await capacity({}, "alice", 9);
    assert.equal(held, 8, "the runner held eight and no ninth");
    assert.deepEqual(
      statuses.filter((s) => s !== 200),
      [429],
    );
  });

  it("the anonymous bucket holds 8 calls at once and the ninth is 429 quota", async () => {
    const { held, statuses } = await capacity({}, null, 9);
    assert.equal(held, 8);
    assert.deepEqual(
      statuses.filter((s) => s !== 200),
      [429],
    );
  });

  it("a caller's byte share is 64 MiB: five calls of 11 MiB fit and the sixth is refused", async () => {
    const r = arig({});
    await okVerb(r);
    const body = () => new Uint8Array(11 * MiB);
    const held = Array.from({ length: 5 }, () => post(r, "k:v", "alice", body()));
    await until(() => r.stub.h.entered === 5, "five calls held");
    await refusedRoot(await post(r, "k:v", "alice", body()), 429, "quota");
    r.stub.h.release();
    for (const x of await Promise.all(held)) assert.equal(x.status, 200);
  });

  it("a partial option takes the ruled figure for what it leaves out (maxBytes 128 MiB, so a 64 MiB caller share fits)", () => {
    mk({ maxBytes: 128 * MiB });
    // The anonymous default is 128 MiB, so a total one byte under it is refused at startup.
    refused({ maxBytes: 128 * MiB - 1 }, RangeError);
  });
});

describe("the admission option: false and an open host", () => {
  it("false turns admission off: nine calls from one caller all run", async () => {
    const { held, statuses } = await capacity({ admission: false }, "alice", 9);
    assert.equal(held, 9);
    assert.ok(
      statuses.every((s) => s === 200),
      JSON.stringify(statuses),
    );
  });

  it("an open host (no principal provider configured) has no per-caller bucket: twelve anonymous calls all run (R2)", async () => {
    const { held, statuses } = await capacity({ admission: adm(), configured: false }, null, 12);
    assert.equal(held, 12);
    assert.ok(
      statuses.every((s) => s === 200),
      JSON.stringify(statuses),
    );
  });

  it("an open host still counts the server's total: a second 10 MiB call over a 16 MiB maxBytes is 503 unavailable", async () => {
    const r = arig({ admission: adm({ maxBytes: 16 * MiB, bytes: 16 * MiB }), configured: false });
    await okVerbPublic(r);
    const first = post(r, "k:v", null, new Uint8Array(10 * MiB));
    await until(() => r.stub.h.entered === 1, "the first call held");
    await refusedRoot(await post(r, "k:v", null, new Uint8Array(10 * MiB)), 503, "unavailable");
    r.stub.h.release();
    assert.equal((await first).status, 200);
  });
});
