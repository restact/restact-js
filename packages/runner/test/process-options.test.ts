// Process executor options (ADR 0024 sections 1, 4 and 5; design note task 6a.2, and slice 7's task 7a). Pure: no
// process is spawned and no /proc file is read. The numbers in the test names are the note's (6a.O01 to 6a.O08) and the
// plan's (7a.01 on).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CHILD_BASE_BYTES,
  checkProcessOptions,
  MAX_PROCESSES,
  MEMORY_LIMIT,
  MIB,
  TASK_LIMIT,
  wasmClamp,
} from "../src/process/options.ts";
import { MAX_PROCESSES as UID_MAX_PROCESSES } from "../src/process/uid.ts";
import { importClosure } from "./helpers.ts";
import { polluted } from "./pollute.ts";
import { plain } from "./process-proof-helpers.ts";

const OPERATOR = { argv: ["/usr/local/bin/operator-launch"] };
const check = (o: unknown) => checkProcessOptions(o);
const messageOf = (o: unknown): string => {
  try {
    check(o);
  } catch (e) {
    return (e as Error).message;
  }
  assert.fail("checkProcessOptions did not throw");
};
const isType = (e: unknown) => e instanceof TypeError && !(e instanceof RangeError);
const isRange = (e: unknown) => e instanceof RangeError;

test("the limits are section 5's, in bytes", () => {
  assert.equal(MIB, 1_048_576);
  assert.deepEqual(MEMORY_LIMIT, { min: 896 * MIB, max: 2688 * MIB, default: 1024 * MIB });
  assert.deepEqual(TASK_LIMIT, { min: 16, max: 1024, default: 32 });
});

test("6a.O01 section 4's table gives each row its wrapper, reach mode and task limit", () => {
  const d = check({});
  assert.deepEqual(plain(d.wrapper), { k: "bubblewrap" });
  assert.equal(d.reach, "test");
  assert.equal(d.uncontained, false);
  assert.equal(d.trustedLauncher, false);
  assert.equal(d.taskLimit, 32);
  assert.equal(d.memoryLimitBytes, 1024 * MIB);

  const bare = check({ uncontained: true });
  assert.deepEqual(plain(bare.wrapper), { k: "none" });
  assert.equal(bare.reach, "skip");
  assert.equal(bare.uncontained, true);
  assert.equal(bare.taskLimit, undefined, "no task limit without a preset");

  const bwrap = check({ launcher: "bubblewrap" });
  assert.deepEqual(plain(bwrap.wrapper), { k: "bubblewrap" });
  assert.equal(bwrap.reach, "test");
  assert.equal(bwrap.taskLimit, 32);
  const bwrapSkip = check({ launcher: "bubblewrap", uncontained: true });
  assert.deepEqual(plain(bwrapSkip.wrapper), { k: "bubblewrap" });
  assert.equal(bwrapSkip.reach, "skip");
  assert.equal(bwrapSkip.taskLimit, 32, "a preset applies, so the task limit stays");

  const uid = check({ launcher: "uid", uidBase: 100000 });
  assert.deepEqual(plain(uid.wrapper), { k: "uid", uidBase: 100000 });
  assert.equal(uid.reach, "test");
  assert.equal(uid.taskLimit, 32);
  assert.equal(check({ launcher: "uid", uidBase: 100000, uncontained: true }).reach, "skip");

  const op = check({ launcher: OPERATOR, trustedLauncher: true });
  assert.equal(op.wrapper.k, "operator");
  assert.equal(typeof (op.wrapper as { launcher: unknown }).launcher, "object");
  assert.equal(op.reach, "test");
  assert.equal(op.trustedLauncher, true);
  assert.equal(op.taskLimit, undefined, "the operator's argv sets its own limits");
  const floor = check({ launcher: OPERATOR, trustedLauncher: true, uncontained: true });
  assert.equal(floor.wrapper.k, "operator");
  assert.equal(floor.reach, "floor");
});

test("6a.O02 any other combination is a TypeError", () => {
  const bad: [string, unknown][] = [
    ["an argv without trustedLauncher", { launcher: OPERATOR }],
    ["an argv with trustedLauncher false", { launcher: OPERATOR, trustedLauncher: false }],
    ["trustedLauncher without an argv", { trustedLauncher: true }],
    ["trustedLauncher with bubblewrap", { launcher: "bubblewrap", trustedLauncher: true }],
    ["trustedLauncher with uid", { launcher: "uid", uidBase: 1, trustedLauncher: true }],
    ["launcher null", { launcher: null }],
    ["launcher []", { launcher: [] }],
    ["launcher {}", { launcher: {}, trustedLauncher: true }],
    ["an empty argv", { launcher: { argv: [] }, trustedLauncher: true }],
    ["a string argv", { launcher: { argv: "x" }, trustedLauncher: true }],
    ["an unknown name", { launcher: "other" }],
    ["a preset name in another case", { launcher: "Bubblewrap" }],
  ];
  for (const [name, o] of bad) assert.throws(() => check(o), isType, name);
});

test("6a.O03 uncontained and trustedLauncher take a boolean or undefined", () => {
  for (const key of ["uncontained", "trustedLauncher"]) {
    for (const v of [0, 1, "true", "", null, {}, []]) {
      // A truthy string must never turn a check off: only a boolean does.
      const o = key === "trustedLauncher" ? { launcher: OPERATOR, [key]: v } : { [key]: v };
      assert.throws(() => check(o), isType, `${key}: ${JSON.stringify(v)}`);
    }
  }
  const u = check({ uncontained: undefined, trustedLauncher: undefined });
  assert.equal(u.uncontained, false);
  assert.equal(u.trustedLauncher, false);
  assert.equal(u.reach, "test");
});

test("6a.O04 taskLimit is a whole number from 16 to 1024, with a preset only", () => {
  assert.equal(check({ taskLimit: 16 }).taskLimit, 16);
  assert.equal(check({ taskLimit: 1024 }).taskLimit, 1024);
  assert.equal(check({ taskLimit: undefined }).taskLimit, 32);
  assert.equal(check({ launcher: "uid", uidBase: 5, taskLimit: 100 }).taskLimit, 100);
  for (const v of [15, 1025, 16.5, Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
    assert.throws(() => check({ taskLimit: v }), isRange, String(v));
  }
  for (const v of ["32", 32n, null, {}, true]) {
    assert.throws(() => check({ taskLimit: v }), isType, String(v));
  }
  // Without a preset no task limit exists, so any value is a TypeError, a valid one too.
  for (const v of [16, 32, 1024, 0, "x"]) {
    assert.throws(() => check({ uncontained: true, taskLimit: v }), isType, `bare ${v}`);
    assert.throws(
      () => check({ launcher: OPERATOR, trustedLauncher: true, taskLimit: v }),
      isType,
      `operator ${v}`,
    );
    assert.throws(
      () => check({ launcher: OPERATOR, trustedLauncher: true, uncontained: true, taskLimit: v }),
      isType,
      `floor ${v}`,
    );
  }
});

test("6a.O05 memoryLimitBytes is a whole number from 896 to 2688 MiB, 1024 by default", () => {
  assert.equal(check({}).memoryLimitBytes, 1024 * MIB);
  assert.equal(check({ memoryLimitBytes: 896 * MIB }).memoryLimitBytes, 896 * MIB);
  assert.equal(check({ memoryLimitBytes: 2688 * MIB }).memoryLimitBytes, 2688 * MIB);
  assert.equal(
    check({ uncontained: true, memoryLimitBytes: 900 * MIB }).memoryLimitBytes,
    900 * MIB,
  );
  for (const v of [
    895 * MIB,
    896 * MIB - 1,
    2688 * MIB + 1,
    2689 * MIB,
    384 * MIB,
    1.5,
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    assert.throws(() => check({ memoryLimitBytes: v }), isRange, String(v));
  }
  for (const v of ["512", null, 512n * BigInt(MIB), {}]) {
    assert.throws(() => check({ memoryLimitBytes: v }), isType, String(v));
  }
});

test("6a.O05 an out-of-range memoryLimitBytes is refused with the range in MiB, and the value", () => {
  const m = messageOf({ memoryLimitBytes: 895 * MIB });
  assert.ok(m.includes("memoryLimitBytes"), m);
  assert.ok(m.includes("896 MiB to 2688 MiB"), m);
  assert.ok(m.includes(String(895 * MIB)), m);
  assert.ok(messageOf({ memoryLimitBytes: 2689 * MIB }).includes("896 MiB to 2688 MiB"));
});

test("6a.O06 uidBase is required by uid and a TypeError elsewhere", () => {
  const without: [string, object][] = [
    ["absent", {}],
    ["bubblewrap", { launcher: "bubblewrap" }],
    ["bare uncontained", { uncontained: true }],
    ["operator", { launcher: OPERATOR, trustedLauncher: true }],
  ];
  for (const [name, o] of without) {
    for (const v of [100000, 0, null]) {
      assert.throws(() => check({ ...o, uidBase: v }), isType, `${name} ${v}`);
    }
  }
  assert.throws(() => check({ launcher: "uid" }), isType, "uid without uidBase");
  assert.throws(() => check({ launcher: "uid", uidBase: "100000" }), isType, "a string");
  for (const v of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => check({ launcher: "uid", uidBase: v }), isRange, String(v));
  }
  assert.equal(check({ launcher: "uid", uidBase: 1 }).wrapper.k, "uid");
});

test("6a.O08 a getter runs once, a throwing getter is a TypeError naming it, and only the two classes leave", () => {
  const reads: Record<string, number> = {};
  const o: Record<string, unknown> = {};
  const values: Record<string, unknown> = {
    launcher: "uid",
    uidBase: 100000,
    trustedLauncher: false,
    uncontained: false,
    taskLimit: 20,
    memoryLimitBytes: 1000 * MIB,
  };
  for (const [k, v] of Object.entries(values)) {
    Object.defineProperty(o, k, {
      enumerable: true,
      get() {
        reads[k] = (reads[k] ?? 0) + 1;
        return v;
      },
    });
  }
  const r = check(o);
  assert.deepEqual(reads, {
    launcher: 1,
    uidBase: 1,
    trustedLauncher: 1,
    uncontained: 1,
    taskLimit: 1,
    memoryLimitBytes: 1,
  });
  assert.equal(r.taskLimit, 20);
  assert.equal(r.memoryLimitBytes, 1000 * MIB);

  for (const k of Object.keys(values)) {
    for (const thrown of [new Error("boom"), "boom", { weird: true }]) {
      const bad = { ...values };
      Object.defineProperty(bad, k, {
        enumerable: true,
        get() {
          throw thrown;
        },
      });
      assert.throws(
        () => check(bad),
        (e: unknown) => isType(e) && (e as Error).message.includes(k),
        `a throwing ${k}`,
      );
    }
  }

  // An unknown key is ignored: a getter on one that throws is never an error here.
  const noisy: Record<string, unknown> = {};
  for (const k of ["extra", "forwarding", "__forwarding", "rawLog"]) {
    Object.defineProperty(noisy, k, {
      enumerable: true,
      get() {
        throw new Error(`read ${k}`);
      },
    });
  }
  assert.deepEqual(check(noisy), check({}));

  const hostile: unknown[] = [
    "options",
    42,
    Symbol("o"),
    () => 1,
    [],
    new Proxy(
      {},
      {
        get() {
          throw new Error("trap");
        },
        ownKeys() {
          throw new Error("trap");
        },
        has() {
          throw new Error("trap");
        },
      },
    ),
    { launcher: Symbol("l") },
    { memoryLimitBytes: Symbol("m") },
    { taskLimit: Object.create(null) },
  ];
  for (const h of hostile) {
    try {
      check(h);
    } catch (e) {
      assert.ok(isType(e) || isRange(e), `only TypeError or RangeError leave: ${String(e)}`);
    }
  }
  assert.throws(() => check(null), isType);
  assert.throws(() => check("options"), isType);
});

// How the errors are put together follows question 1's recommendation: options first, every bad option named in
// one error. A different ruling changes this group only.
describe("6a.O07 one error names every bad option", () => {
  test("a type error anywhere makes the error a TypeError, and it names each bad option", () => {
    const m = messageOf({ taskLimit: 15, memoryLimitBytes: "512" });
    assert.ok(m.includes("taskLimit"), m);
    assert.ok(m.includes("memoryLimitBytes"), m);
    assert.throws(() => check({ taskLimit: 15, memoryLimitBytes: "512" }), isType);
    assert.throws(() => check({ uncontained: "yes", taskLimit: 15 }), isType);
  });

  test("range errors alone make a RangeError that names each bad option", () => {
    const o = { taskLimit: 15, memoryLimitBytes: 1 };
    assert.throws(() => check(o), isRange);
    const m = messageOf(o);
    assert.ok(m.includes("taskLimit") && m.includes("memoryLimitBytes"), m);
    assert.ok(!m.includes("uidBase"), "a good option is not named");
  });

  test("the names come in one fixed order, whatever order the keys were written in", () => {
    const a = messageOf({
      memoryLimitBytes: 1,
      taskLimit: 15,
      uncontained: "x",
      trustedLauncher: 1,
    });
    const b = messageOf({
      trustedLauncher: 1,
      uncontained: "x",
      taskLimit: 15,
      memoryLimitBytes: 1,
    });
    assert.equal(a, b);
    // Section 4's column order, then memoryLimitBytes.
    const at = (s: string) => a.indexOf(s);
    assert.ok(at("trustedLauncher") >= 0 && at("uncontained") >= 0 && at("taskLimit") >= 0, a);
    assert.ok(at("trustedLauncher") < at("uncontained"), a);
    assert.ok(at("uncontained") < at("taskLimit"), a);
    assert.ok(at("taskLimit") < at("memoryLimitBytes"), a);
  });
});

test("an inherited property sets no option, an opt-out least of all", () => {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = [
    "uncontained",
    "trustedLauncher",
    "launcher",
    "uidBase",
    "taskLimit",
    "memoryLimitBytes",
  ];
  try {
    proto.uncontained = true;
    proto.trustedLauncher = true;
    proto.launcher = "uid";
    proto.uidBase = 1;
    proto.taskLimit = 99;
    proto.memoryLimitBytes = 900 * MIB;
    const r = check({});
    assert.equal(r.uncontained, false);
    assert.equal(r.trustedLauncher, false);
    assert.equal(r.reach, "test");
    assert.deepEqual(plain(r.wrapper), { k: "bubblewrap" });
    assert.equal(r.taskLimit, 32);
    assert.equal(r.memoryLimitBytes, 1024 * MIB);
  } finally {
    for (const k of keys) delete proto[k];
  }
});

// Section 4's column order is launcher, trustedLauncher, uncontained, taskLimit, uidBase; memoryLimitBytes follows.
test("6a.O07b every bad option is named in section 4's order, whatever order the keys were written in", () => {
  const bad = {
    launcher: "other",
    uidBase: 5,
    trustedLauncher: 1,
    uncontained: "x",
    taskLimit: 15,
    memoryLimitBytes: 1,
  };
  const reversed = Object.fromEntries(Object.entries(bad).reverse());
  const m = messageOf(bad);
  assert.equal(messageOf(reversed), m);
  const order = [
    "launcher",
    "trustedLauncher",
    "uncontained",
    "taskLimit",
    "uidBase",
    "memoryLimitBytes",
  ];
  const at = order.map((k) => m.search(new RegExp(`(^|[ ;])${k}: `)));
  for (const [i, k] of order.entries()) assert.ok((at[i] as number) >= 0, `${k} is named: ${m}`);
  assert.deepEqual(
    [...at].sort((a, b) => a - b),
    at,
    `the names come in section 4's order: ${m}`,
  );
});

describe("6a.O22 a hostile launcher.argv is a TypeError naming launcher, and nothing else leaves", () => {
  const revoked = (target: object) => {
    const { proxy, revoke } = Proxy.revocable(target, {});
    revoke();
    return proxy;
  };
  const lengthThrows = new Proxy(["/usr/local/bin/operator-launch"], {
    get(t, k, r) {
      if (k === "length") throw new Error("length trap");
      return Reflect.get(t, k, r);
    },
  });
  const entryGetter = ["/usr/local/bin/operator-launch"];
  Object.defineProperty(entryGetter, 0, {
    get() {
      throw new Error("entry trap");
    },
  });
  const argvGetter = {};
  Object.defineProperty(argvGetter, "argv", {
    enumerable: true,
    get() {
      throw new Error("argv trap");
    },
  });
  // A hole is not an entry: the array is sparse (index 1 was never set).
  // biome-ignore lint/suspicious/noSparseArray: the hole is the point
  const hole = ["/usr/local/bin/operator-launch", , "--flag"];
  const cases: [string, unknown][] = [
    ["a Proxy whose length getter throws", { argv: lengthThrows }],
    ["a revoked Proxy as argv", { argv: revoked([]) }],
    ["a revoked Proxy as the launcher", revoked({ argv: ["x"] })],
    ["an array with a hole", { argv: hole }],
    ["a non-array with length", { argv: { length: 1, 0: "/usr/local/bin/operator-launch" } }],
    ["an entry that is not a string", { argv: ["/usr/local/bin/operator-launch", 7] }],
    ["an entry that is null", { argv: [null] }],
    ["an entry that is an object", { argv: [{}] }],
    ["an entry whose getter throws", { argv: entryGetter }],
    ["an argv getter that throws", argvGetter],
  ];
  for (const [name, launcher] of cases) {
    for (const trusted of [true, false]) {
      test(`${name}, trustedLauncher ${trusted}`, () => {
        let thrown: unknown;
        try {
          check({ launcher, trustedLauncher: trusted });
        } catch (e) {
          thrown = e;
        }
        assert.ok(thrown !== undefined, "checkProcessOptions did not throw");
        assert.ok(isType(thrown), `a TypeError, not ${Object.prototype.toString.call(thrown)}`);
        const m = (thrown as Error).message;
        assert.ok(m.startsWith("restact:"), m);
        assert.ok(m.includes("launcher"), m);
      });
    }
  }
});

describe("6a.O23 the checked options are frozen", () => {
  const variants: [string, unknown][] = [
    ["bubblewrap", {}],
    ["uid", { launcher: "uid", uidBase: 100000 }],
    ["none", { uncontained: true }],
    ["operator", { launcher: OPERATOR, trustedLauncher: true }],
  ];
  for (const [name, o] of variants) {
    test(name, () => {
      const r = check(o);
      assert.ok(Object.isFrozen(r));
      assert.ok(Object.isFrozen(r.wrapper));
      // A write must fail loudly (modules are strict) and leave the value as it was.
      const before = JSON.stringify(r.wrapper);
      assert.throws(() => {
        (r as { uncontained: boolean }).uncontained = !r.uncontained;
      }, TypeError);
      assert.throws(() => {
        (r.wrapper as { k: string }).k = "none";
      }, TypeError);
      assert.equal(JSON.stringify(r.wrapper), before);
    });
  }
});

// Slice 7's options (task 7a). The message texts are the plan's; the ranges are the maintainer's ruling of 2026-12-17
// (https://github.com/restact/restact-js/issues/247#issuecomment-7816222482), written as literals so a changed constant cannot move them unseen.
const U = { uncontained: true } as const;
const fields = (o: unknown) => check(o) as unknown as Record<string, unknown>;

describe("slice 7 options", () => {
  test("7a.01 defaults", () => {
    const d = fields(U);
    assert.equal(d.size, 2);
    assert.equal(d.maxProcesses, 9);
    assert.equal(d.maxQueue, 64);
    assert.equal(d.maxQueuedBytes, 268435456);
    assert.equal(d.maxRunningPerKey, 1);
    assert.equal(d.wasmMaxMemoryBytes, 67108864);
    for (const k of ["maxTicks", "onLog", "onEvent"]) assert.equal(d[k], undefined, k);
    assert.equal(fields({ ...U, size: 5 }).maxRunningPerKey, 4);
    assert.equal(fields({ ...U, size: 1 }).maxRunningPerKey, 1);
    // size's default is min(2, maxProcesses), so a pool of one process is valid without naming size.
    const one = fields({ ...U, maxProcesses: 1 });
    assert.equal(one.size, 1);
    assert.equal(one.maxRunningPerKey, 1);
  });

  test("7a.02 size", () => {
    for (const size of [0, 1.5]) assert.throws(() => check({ ...U, size }), isRange);
    assert.throws(() => check({ ...U, size: 10 }), isRange);
    assert.ok(
      messageOf({ ...U, size: 10 }).includes(
        "size: must be a whole number from 1 to maxProcesses (9), not 10",
      ),
    );
    assert.throws(() => check({ ...U, size: "2" }), isType);
    assert.ok(messageOf({ ...U, size: "2" }).includes("size: must be a number, not string"));
    assert.equal(fields({ ...U, size: 12, maxProcesses: 12 }).size, 12);
  });

  test("7a.03 maxProcesses", () => {
    assert.equal(MAX_PROCESSES, 1024);
    for (const maxProcesses of [0, 1025])
      assert.throws(() => check({ ...U, maxProcesses }), isRange);
    assert.ok(
      messageOf({ ...U, maxProcesses: 1025 }).includes(
        "maxProcesses: must be a whole number from 1 to 1024, not 1025",
      ),
    );
    // The upper bound is the same for every preset.
    for (const o of [U, { launcher: "bubblewrap" }, { launcher: "uid", uidBase: 300000 }]) {
      assert.equal(fields({ ...o, maxProcesses: 1024 }).maxProcesses, 1024);
    }
  });

  // The startup proof runs two processes at once, each under its own uid (#857).
  const UID = { launcher: "uid", uidBase: 300000 } as const;

  test("7a.03 maxProcesses 1 is refused with the uid preset, saying 2 is the least and why", () => {
    for (const o of [UID, { ...UID, uncontained: true }]) {
      assert.throws(() => check({ ...o, maxProcesses: 1 }), isRange);
      const m = messageOf({ ...o, maxProcesses: 1 });
      assert.ok(m.startsWith("restact: invalid process options: maxProcesses: "), m);
      assert.ok(m.endsWith("."), m);
      assert.equal(m.match(/maxProcesses:/g)?.length, 1, "one problem: " + m);
      assert.match(m, /from 2 to 1024\b/);
      assert.match(m, /uid preset/);
      assert.match(m, /startup proof/);
      assert.match(m, /(two|2) processes at once/);
      assert.match(m, /own uid/);
    }
  });

  test("7a.03 the uid refusal is collected with the other problems, in option order", () => {
    const o = { ...UID, maxQueue: -1, maxProcesses: 1 };
    assert.throws(() => check(o), isRange);
    const m = messageOf(o);
    assert.ok(m.indexOf("maxProcesses: ") >= 0, m);
    assert.ok(m.indexOf("maxProcesses: ") < m.indexOf("maxQueue: "), m);
    assert.throws(() => check({ ...o, onLog: 1 }), isType);
    assert.match(messageOf({ ...o, onLog: 1 }), /maxProcesses: /);
  });

  test("7a.03 the uid preset takes 2 and the default; the other presets take 1", () => {
    assert.equal(fields(UID).maxProcesses, 9);
    assert.equal(fields({ ...UID, maxProcesses: 2 }).maxProcesses, 2);
    for (const o of [{}, { launcher: "bubblewrap" }, U])
      assert.equal(fields({ ...o, maxProcesses: 1 }).maxProcesses, 1, JSON.stringify(o));
  });

  test("7a.03 a bad maxProcesses under uid gives one problem, not two", () => {
    for (const maxProcesses of [0, -1, 1.5, 1025, "1"]) {
      const m = messageOf({ ...UID, maxProcesses });
      assert.equal(m.match(/maxProcesses:/g)?.length, 1, m);
    }
    // A named size is judged against the default bound, not against the refused figure.
    for (const maxProcesses of [0, 1]) {
      const m = messageOf({ ...UID, maxProcesses, size: 2 });
      assert.equal(m.match(/maxProcesses:/g)?.length, 1, m);
      assert.doesNotMatch(m, /size:/);
    }
  });

  // One range under uid: a figure the text names must be one the checker takes.
  test("7a.03 every bad maxProcesses under uid names the one range, 2 to 1024", () => {
    for (const maxProcesses of [0, -1, 1, 1.5, 1025]) {
      assert.throws(() => check({ ...UID, maxProcesses }), isRange);
      const m = messageOf({ ...UID, maxProcesses });
      assert.ok(m.includes("from 2 to 1024"), String(maxProcesses) + ": " + m);
      assert.doesNotMatch(m, /from 1 to 1024/);
    }
  });

  test("7a.03 the bubblewrap preset and no preset keep the range 1 to 1024", () => {
    for (const o of [{}, { launcher: "bubblewrap" }, U]) {
      for (const maxProcesses of [0, 1025]) {
        const m = messageOf({ ...o, maxProcesses });
        assert.ok(m.includes("from 1 to 1024"), JSON.stringify(o) + ": " + m);
        assert.doesNotMatch(m, /from 2 to/);
      }
    }
  });

  test("7a.04 maxQueue", () => {
    for (const maxQueue of [-1, 4097]) assert.throws(() => check({ ...U, maxQueue }), isRange);
    assert.ok(messageOf({ ...U, maxQueue: 4097 }).includes("from 0 to 4096"));
    assert.equal(fields({ ...U, maxQueue: 4096 }).maxQueue, 4096);
    assert.equal(fields({ ...U, maxQueue: 0 }).maxQueue, 0);
  });

  test("7a.05 maxQueuedBytes", () => {
    for (const maxQueuedBytes of [16777215, 2 ** 53]) {
      assert.throws(() => check({ ...U, maxQueuedBytes }), isRange);
      assert.ok(messageOf({ ...U, maxQueuedBytes }).includes("from 16777216 to 9007199254740991"));
    }
    assert.equal(fields({ ...U, maxQueuedBytes: 16777216 }).maxQueuedBytes, 16777216);
  });

  test("7a.06 maxRunningPerKey", () => {
    assert.throws(() => check({ ...U, maxRunningPerKey: "1" }), isType);
    for (const maxRunningPerKey of [0, 3])
      assert.throws(() => check({ ...U, maxRunningPerKey }), isRange);
    assert.ok(
      messageOf({ ...U, maxRunningPerKey: 3 }).includes(
        "maxRunningPerKey: must be a whole number from 1 to size (2), not 3",
      ),
    );
    assert.equal(fields({ ...U, maxRunningPerKey: 2 }).maxRunningPerKey, 2);
  });

  test("7a.07 maxTicks", () => {
    assert.throws(() => check({ ...U, maxTicks: "5" }), isType);
    for (const maxTicks of [0, 1.5, 2 ** 53]) {
      assert.throws(() => check({ ...U, maxTicks }), isRange);
      assert.ok(
        messageOf({ ...U, maxTicks }).includes(
          "maxTicks: must be a whole number from 1 to 9007199254740991",
        ),
      );
    }
    assert.equal(fields({ ...U, maxTicks: 1 }).maxTicks, 1);
  });

  test("7a.08 the clamp", () => {
    assert.equal(CHILD_BASE_BYTES, 768 * MIB);
    const cases: [number, number][] = [
      [939524096, 33554432],
      [939524097, 33554432],
      [939720704, 33554432], // 896 MiB plus 192 KiB: one wasm page short of the next step
      [1048576000, 60817408],
      [1073741824, 67108864],
      [1207959552, 100663296],
      [2818572288, 503316480],
    ];
    for (const [limit, want] of cases) {
      const got = wasmClamp(limit);
      assert.equal(got, want, String(limit));
      assert.equal(got % 65536, 0);
    }
  });

  test("7a.09 wasmMaxMemoryBytes", () => {
    assert.equal(fields({ ...U, wasmMaxMemoryBytes: 65536 }).wasmMaxMemoryBytes, 65536);
    assert.equal(fields({ ...U, wasmMaxMemoryBytes: 67108864 }).wasmMaxMemoryBytes, 67108864);
    assert.throws(() => check({ ...U, wasmMaxMemoryBytes: 67174400 }), isRange);
    assert.equal(
      messageOf({ ...U, wasmMaxMemoryBytes: 67174400 }).includes(
        "wasmMaxMemoryBytes: 67174400 needs a memoryLimitBytes of at least 1025 MiB (768 MiB plus four times it); at 1024 MiB it can be at most 67108864",
      ),
      true,
    );
    // The clamp follows memoryLimitBytes at both ends of its range.
    assert.equal(fields({ ...U, memoryLimitBytes: 896 * MIB }).wasmMaxMemoryBytes, 33554432);
    assert.equal(fields({ ...U, memoryLimitBytes: 2688 * MIB }).wasmMaxMemoryBytes, 503316480);
    const low = { ...U, memoryLimitBytes: 896 * MIB, wasmMaxMemoryBytes: 67108864 };
    assert.throws(() => check(low), isRange);
    assert.ok(
      messageOf(low).includes(
        "wasmMaxMemoryBytes: 67108864 needs a memoryLimitBytes of at least 1024 MiB (768 MiB plus four times it); at 896 MiB it can be at most 33554432",
      ),
    );
    // A limit that is not a whole number of MiB is named in bytes, not rounded into a wrong MiB figure.
    const odd = { ...U, memoryLimitBytes: 1073741825, wasmMaxMemoryBytes: 67174400 };
    assert.throws(() => check(odd), isRange);
    const oddText = messageOf(odd);
    assert.ok(oddText.includes("at 1073741825 bytes it can be at most 67108864"), oddText);
    assert.equal(oddText.includes("MiB it can be at most"), false, oddText);
    assert.throws(() => check({ ...U, wasmMaxMemoryBytes: 65535 }), isRange);
    assert.ok(messageOf({ ...U, wasmMaxMemoryBytes: 65535 }).includes("from 65536 to 536870912"));
    assert.throws(() => check({ ...U, wasmMaxMemoryBytes: "x" }), isType);
  });

  test("7a.09 a ceiling no memoryLimitBytes in the range can give", () => {
    const top = { ...U, memoryLimitBytes: 2688 * MIB, wasmMaxMemoryBytes: 503316480 };
    assert.equal(fields(top).wasmMaxMemoryBytes, 503316480);
    // The last figure a limit can give still names that limit.
    assert.ok(
      messageOf({ ...U, wasmMaxMemoryBytes: 503316480 }).includes(
        "wasmMaxMemoryBytes: 503316480 needs a memoryLimitBytes of at least 2688 MiB (768 MiB plus four times it); at 1024 MiB it can be at most 67108864",
      ),
    );
    for (const limit of [1024 * MIB, 2688 * MIB]) {
      for (const want of [503316480 + 65536, 536870912]) {
        const o = { ...U, memoryLimitBytes: limit, wasmMaxMemoryBytes: want };
        const label = `${want} at ${limit}`;
        assert.throws(() => check(o), isRange, label);
        const text = messageOf(o);
        assert.ok(text.includes("wasmMaxMemoryBytes: "), text);
        assert.ok(text.includes("at most 503316480"), text);
        // Advice to set a limit the pool refuses would be a dead end.
        for (const [, mib] of text.matchAll(/(\d+) MiB/g)) assert.ok(Number(mib) <= 2688, text);
      }
    }
  });

  test("7a.10 onLog and onEvent", () => {
    for (const k of ["onLog", "onEvent"]) {
      assert.throws(() => check({ ...U, [k]: "x" }), isType);
      assert.ok(messageOf({ ...U, [k]: "x" }).includes(`${k}: must be a function, not string`));
      const fn = () => undefined;
      assert.equal(fields({ ...U, [k]: fn })[k], fn);
    }
  });

  test("7a.11 one error names every bad option, in order", () => {
    const bad = { ...U, onLog: 1, size: 0, maxQueue: -1, memoryLimitBytes: 1, maxProcesses: 0 };
    const m = messageOf(bad);
    assert.ok(m.startsWith("restact: invalid process options: "));
    // ORDER puts memoryLimitBytes before the pool's options.
    const names = ["memoryLimitBytes", "size", "maxProcesses", "maxQueue", "onLog"];
    const at: number[] = names.map((n) => m.indexOf(`${n}: `));
    for (const i of at) assert.ok(i >= 0, m);
    assert.deepEqual(
      [...at].sort((a, b) => a - b),
      at,
      m,
    );
    assert.throws(() => check(bad), isType);
  });

  test("7a.12 own properties, each read once", () => {
    const d = fields(Object.assign(Object.create({ size: 0, maxRunningPerKey: 99 }), U));
    assert.equal(d.size, 2);
    assert.equal(d.maxRunningPerKey, 1);

    let reads = 0;
    const counted: Record<string, unknown> = { ...U };
    Object.defineProperty(counted, "maxProcesses", {
      enumerable: true,
      get() {
        reads++;
        return 9;
      },
    });
    check(counted);
    assert.equal(reads, 1);

    const throwing: Record<string, unknown> = { ...U };
    Object.defineProperty(throwing, "maxProcesses", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    assert.throws(() => check(throwing), isType);
    assert.ok(messageOf(throwing).includes("maxProcesses: reading it threw"));
  });

  test("7a.13 the uid range's slot bound is maxProcesses' (#555)", () => {
    const o = { launcher: "uid", uidBase: 300000, maxProcesses: 1025 };
    assert.throws(() => check(o), isRange);
    assert.ok(
      messageOf(o).includes("maxProcesses: must be a whole number from 2 to 1024, not 1025"),
    );
    assert.equal(UID_MAX_PROCESSES, 1024);
    assert.equal(MAX_PROCESSES, UID_MAX_PROCESSES, "one constant, re-exported");
  });

  test("7a.14 only the sixteen options are read", () => {
    const seen = new Set<string>();
    const note = (k: string | symbol) => {
      if (typeof k === "string") seen.add(k);
    };
    const proxy = new Proxy(
      {},
      {
        get(t, k, r) {
          note(k);
          return Reflect.get(t, k, r);
        },
        has(t, k) {
          note(k);
          return Reflect.has(t, k);
        },
        getOwnPropertyDescriptor(t, k) {
          note(k);
          return Reflect.getOwnPropertyDescriptor(t, k);
        },
      },
    );
    check(proxy);
    assert.deepEqual([...seen].sort(), [
      "launcher",
      "maxProcesses",
      "maxQueue",
      "maxQueuedBytes",
      "maxRunningPerKey",
      "maxTicks",
      "memoryLimitBytes",
      "onEvent",
      "onLog",
      "precompile",
      "size",
      "taskLimit",
      "trustedLauncher",
      "uidBase",
      "uncontained",
      "wasmMaxMemoryBytes",
    ]);
  });

  test("7a.15 forwarding, __forwarding and rawLog are not options, own or inherited", () => {
    const names = ["forwarding", "__forwarding", "rawLog"];
    const traps: Record<string, unknown> = {};
    for (const k of names) {
      Object.defineProperty(traps, k, {
        enumerable: true,
        get() {
          throw new Error(`read ${k}`);
        },
      });
    }
    assert.deepEqual(check(Object.assign(traps, U)), check(U));
    const proto = Object.prototype as Record<string, unknown>;
    try {
      for (const k of names) proto[k] = true;
      const r = check(U) as unknown as Record<string, unknown>;
      for (const k of names) assert.equal(Object.hasOwn(r, k), false, k);
    } finally {
      for (const k of names) delete proto[k];
    }
  });

  test("7a.16 the checker's import closure is a leaf set with no runner, scheduler or gen glue", () => {
    // The external front imports this module; pulling the scheduler in would load the runner and about 2 MB of gen/.
    const { files } = importClosure("src/process/options.ts");
    assert.deepEqual(files, [
      "src/frame.ts",
      "src/limits.ts",
      "src/process/options.ts",
      "src/process/uid.ts",
      "src/wasmFrame.ts",
    ]);
    // The leaf that holds MIN_QUEUED_BYTES imports nothing.
    assert.deepEqual(importClosure("src/limits.ts").files, ["src/limits.ts"]);
    for (const banned of ["load.ts", "runner.ts", "wasm.ts", "scheduler.ts", "stubs.ts"])
      assert.equal(files.includes(`src/${banned}`), false, banned);
    assert.equal(
      files.some((f) => f.startsWith("gen/")),
      false,
    );
  });
});

// ---- 6d.O: an operator's launcher is read once, copied and frozen (ADR 0024 sections 4 and 7, slice 6d, task 2) -------

type AnyLauncher = Record<string, unknown> & {
  argv: string[];
  end?: string[];
  env: Record<string, string>;
  node?: string;
  root?: string;
};
const launcherOf = (launcher: unknown): AnyLauncher =>
  (check({ launcher, trustedLauncher: true }).wrapper as unknown as { launcher: AnyLauncher })
    .launcher;
const thrownBy = (launcher: unknown): unknown => {
  try {
    check({ launcher, trustedLauncher: true });
  } catch (e) {
    return e;
  }
  return undefined;
};
// A TypeError that says which launcher and which member, so the operator knows what to change.
const namesMember = (e: unknown, member: string, what: string): string => {
  assert.ok(e !== undefined, what + ": checkProcessOptions did not throw");
  assert.ok(isType(e), what + ": not a TypeError: " + String(e));
  const m = (e as Error).message;
  assert.match(m, /launcher/, what);
  assert.match(m, new RegExp("\\b" + member + "\\b"), what + ": " + m);
  return m;
};
const full = () => ({
  argv: ["/usr/bin/wrap", "--name={id}"],
  end: ["/usr/bin/wrap-end", "{id}"],
  env: { WRAP_HOME: "/var/lib/wrap", EMPTY: "" } as Record<string, string>,
  node: "/opt/in/node",
  root: "/opt/in/runner",
});

test("6d.O01 a launcher with all five members gives equal, frozen copies that a later write does not reach", () => {
  const given = full();
  const got = launcherOf(given);
  const want = full();
  assert.deepEqual([...got.argv], want.argv);
  assert.deepEqual([...(got.end ?? [])], want.end);
  assert.deepEqual({ ...got.env }, want.env);
  assert.equal(got.node, want.node);
  assert.equal(got.root, want.root);
  assert.equal(Object.getPrototypeOf(got.env), null, "env has no prototype");
  for (const [name, v] of [
    ["launcher", got],
    ["argv", got.argv],
    ["end", got.end],
    ["env", got.env],
  ] as const) {
    assert.ok(Object.isFrozen(v), name + " is frozen");
  }
  given.argv[0] = "/changed";
  given.argv.push("more");
  given.end[0] = "/changed";
  given.env.WRAP_HOME = "/changed";
  given.env.LATER = "x";
  given.node = "/changed";
  given.root = "/changed";
  assert.deepEqual([...got.argv], want.argv);
  assert.deepEqual([...(got.end ?? [])], want.end);
  assert.deepEqual({ ...got.env }, want.env);
  assert.equal(got.node, want.node);
  assert.equal(got.root, want.root);

  const bare = launcherOf({ argv: ["/usr/bin/wrap"] });
  assert.deepEqual(Object.keys(bare.env), [], "env is empty when absent");
  assert.equal(Object.getPrototypeOf(bare.env), null);
  assert.equal(bare.end, undefined);
  assert.equal(bare.node, undefined);
  assert.equal(bare.root, undefined);
});

describe("6d.O02 each bad value is a TypeError naming launcher and the member", () => {
  const A = "/usr/bin/wrap";
  const E = "/usr/bin/wrap-end";
  const rows: [string, "argv" | "end" | "env" | "node" | "root", unknown][] = [
    ["an empty argv", "argv", []],
    ["a string argv", "argv", "x"],
    ["an argv entry that is not a string", "argv", [A, 7]],
    ["a NUL in an argv word", "argv", [A, "a\0b"]],
    ["a NUL in the first argv word", "argv", [A + "\0"]],
    ["a relative first argv word", "argv", ["wrap"]],
    ["a first argv word starting with ./", "argv", ["./wrap"]],
    ["an empty first argv word", "argv", [""]],
    ["an empty end", "end", []],
    ["a string end", "end", "x"],
    ["end null", "end", null],
    ["an end entry that is not a string", "end", [E, 5, "{id}"]],
    ["a NUL in an end word", "end", [E, "{id}\0"]],
    ["a relative first end word", "end", ["wrap-end", "{id}"]],
    // The launcher's file is read before {id} is replaced, so the first word is one fixed path.
    ["an argv with {id} in its first word", "argv", ["/opt/{id}/wrap", "--as", "{id}"]],
    ["an end with {id} in its first word", "end", ["/opt/{id}/end", "{id}"]],
    ["an end without {id}", "end", [E, "--all"]],
    ["an end with a pattern in place of {id}", "end", [E, "{ID}", "{i d}", "*"]],
    ["env null", "env", null],
    ["env an array", "env", []],
    ["env a string", "env", "A=1"],
    ["an env value that is a number", "env", { A: 1 }],
    ["an env value that is undefined", "env", { A: undefined }],
    ["a NUL in an env value", "env", { A: "a\0" }],
    ["an empty env name", "env", { "": "v" }],
    ["an env name with =", "env", { "A=B": "v" }],
    ["an env name with NUL", "env", { "A\0": "v" }],
    ...(["node", "root"] as const).flatMap((m) =>
      (
        [
          ["a number", 5],
          ["empty", ""],
          ["relative", "opt/x"],
          ["with an empty segment", "/opt//x"],
          ["with a . segment", "/opt/./x"],
          ["with a .. segment", "/opt/../x"],
          ["with a final /", "/opt/x/"],
          ["with a space", "/opt/a x"],
          ["with a tab", "/opt/a\tx"],
          ["with a newline", "/opt/a\nx"],
          ["with a backslash", "/opt/a\\x"],
          ["with a NUL", "/opt/x\0"],
        ] as const
      ).map(([what, v]): [string, "node" | "root", unknown] => [m + " " + what, m, v]),
    ),
  ];
  for (const [what, member, value] of rows) {
    test(what, () => {
      namesMember(thrownBy({ argv: [A], [member]: value }), member, what);
    });
  }
  // The rows above pass on any refusal of the member; this holds which rule answered.
  test("the message of {id} in a first word names the rule", () => {
    for (const member of ["argv", "end"] as const) {
      const e = thrownBy({ argv: [A], [member]: ["/opt/{id}/x", "{id}"] });
      const said = `${member} must not hold {id} in its first word`;
      assert.ok((e as Error | undefined)?.message.includes(said), member + ": " + String(e));
    }
  });
  // The control of the table: the nearest valid forms pass, an unknown member included.
  test("the valid neighbours of the rows pass", () => {
    assert.equal(thrownBy({ argv: [A, ""] }), undefined, "an empty later argv word");
    assert.equal(thrownBy({ argv: [A], end: [E, "--name=x-{id}"] }), undefined);
    assert.equal(thrownBy({ argv: [A, "{id}", "--n={id}"], end: [E, "{id}"] }), undefined);
    assert.equal(thrownBy({ argv: [A], env: { A: "" }, node: "/n", root: "/r..x/.y" }), undefined);
    assert.equal(thrownBy({ argv: [A], unknown: 1 }), undefined, "an unknown member is ignored");
  });
});

test("6d.O03 a bad env value is told by its name, and no message holds the value", () => {
  const rows: [string, object, string][] = [
    ["a NUL", { env: { DB_PASSWORD: "s3cret\0" } }, "DB_PASSWORD"],
    ["an array", { env: { DB_PASSWORD: ["s3cret"] } }, "DB_PASSWORD"],
    ["an object", { env: { DB_PASSWORD: { v: "s3cret" } } }, "DB_PASSWORD"],
    ["a bad name", { env: { "DB=PASSWORD": "s3cret" } }, "DB"],
    ["another member is bad", { env: { DB_PASSWORD: "s3cret" }, root: "rel" }, "root"],
  ];
  for (const [what, over, name] of rows) {
    const e = thrownBy({ argv: ["/usr/bin/wrap"], ...over });
    assert.ok(e !== undefined && isType(e), what + ": not a TypeError: " + String(e));
    const m = (e as Error).message;
    assert.ok(m.includes(name), what + " names " + name + ": " + m);
    assert.equal(m.includes("s3cret"), false, what + " prints the value: " + m);
  }
});

describe("6d.O04 each member is read once, a throwing read is a TypeError, and prototypes are not read", () => {
  // Every get by name, so a second read is a count of 2 and a member never read is absent.
  const counted = <T extends object>(t: T, counts: Map<string, number>, at: string): T =>
    new Proxy(t, {
      get(o, k, r) {
        const key = at + "." + String(k);
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return Reflect.get(o, k, r);
      },
    });

  test("one read of each member and of each entry", () => {
    const counts = new Map<string, number>();
    const f = full();
    const got = launcherOf(
      counted(
        {
          argv: counted(f.argv, counts, "argv"),
          end: counted(f.end, counts, "end"),
          env: counted(f.env, counts, "env"),
          node: f.node,
          root: f.root,
        },
        counts,
        "launcher",
      ),
    );
    for (const k of [
      ...["argv", "end", "env", "node", "root"].map((m) => "launcher." + m),
      "argv.0",
      "argv.1",
      "end.0",
      "end.1",
      "env.WRAP_HOME",
      "env.EMPTY",
    ]) {
      assert.equal(counts.get(k), 1, "reads of " + k);
    }
    assert.deepEqual([...got.argv], full().argv);
  });

  const trap = (o: object, key: string): object =>
    Object.defineProperty(o, key, {
      enumerable: true,
      get() {
        throw new Error("trap");
      },
    });
  const A = ["/usr/bin/wrap"];
  const rows: [string, "argv" | "end" | "env" | "node" | "root", () => object][] = [
    ["argv", "argv", () => trap({}, "argv")],
    ["end", "end", () => trap({ argv: A }, "end")],
    ["env", "env", () => trap({ argv: A }, "env")],
    ["node", "node", () => trap({ argv: A }, "node")],
    ["root", "root", () => trap({ argv: A }, "root")],
    ["an end entry", "end", () => ({ argv: A, end: trap(["/e", "{id}"], "1") })],
    ["an env entry", "env", () => ({ argv: A, env: trap({}, "TOKEN") })],
  ];
  for (const [what, member, make] of rows) {
    test(`a getter of ${what} that throws`, () => {
      namesMember(thrownBy(make()), member, what);
    });
  }

  test("a member on the launcher's prototype, and a name on env's, is not read", () => {
    const own = Object.assign(
      Object.create({ end: ["/e", "{id}"], env: { LEAK: "1" }, node: "/n", root: "/r" }),
      { argv: ["/usr/bin/wrap"] },
    );
    const got = launcherOf(own);
    assert.equal(got.end, undefined);
    assert.deepEqual(Object.keys(got.env), []);
    assert.equal(got.env.LEAK, undefined);
    assert.equal(got.node, undefined);
    assert.equal(got.root, undefined);
    const env = Object.assign(Object.create({ LEAK: "1" }), { OWN: "2" });
    const copy = launcherOf({ argv: ["/usr/bin/wrap"], env }).env;
    assert.deepEqual(Object.keys(copy), ["OWN"]);
    assert.equal(copy.LEAK, undefined);
  });
});

test("6d.O05 section 4's table: every combination of launcher, trustedLauncher and uncontained", () => {
  const argv = { argv: ["/usr/bin/wrap"] };
  // [launcher options, trustedLauncher, uncontained, wrapper and reach; absent is a TypeError]
  const table: [string, object, boolean, boolean, [string, string]?][] = [
    ["none", {}, false, false, ["bubblewrap", "test"]],
    ["none", {}, false, true, ["none", "skip"]],
    ["none", {}, true, false],
    ["none", {}, true, true],
    ["bubblewrap", { launcher: "bubblewrap" }, false, false, ["bubblewrap", "test"]],
    ["bubblewrap", { launcher: "bubblewrap" }, false, true, ["bubblewrap", "skip"]],
    ["bubblewrap", { launcher: "bubblewrap" }, true, false],
    ["bubblewrap", { launcher: "bubblewrap" }, true, true],
    ["uid", { launcher: "uid", uidBase: 100000 }, false, false, ["uid", "test"]],
    ["uid", { launcher: "uid", uidBase: 100000 }, false, true, ["uid", "skip"]],
    ["uid", { launcher: "uid", uidBase: 100000 }, true, false],
    ["uid", { launcher: "uid", uidBase: 100000 }, true, true],
    ["argv", { launcher: argv }, false, false],
    ["argv", { launcher: argv }, false, true],
    ["argv", { launcher: argv }, true, false, ["operator", "test"]],
    ["argv", { launcher: argv }, true, true, ["operator", "floor"]],
  ];
  assert.equal(table.length, 16);
  for (const [name, o, trustedLauncher, uncontained, want] of table) {
    const what = `${name}, trustedLauncher ${trustedLauncher}, uncontained ${uncontained}`;
    const given = { ...o, trustedLauncher, uncontained };
    if (want === undefined) {
      assert.throws(() => check(given), isType, what);
      continue;
    }
    const r = check(given);
    assert.deepEqual([r.wrapper.k, r.reach], want, what);
  }
  for (const uncontained of [false, true]) {
    for (const beside of [{ taskLimit: 32 }, { uidBase: 100000 }]) {
      assert.throws(
        () => check({ launcher: argv, trustedLauncher: true, uncontained, ...beside }),
        isType,
        JSON.stringify(beside) + " beside an argv",
      );
    }
  }
});

// Every member the launcher may carry, as a polluted Object.prototype would supply it.
const PROTO_MEMBERS: [string, unknown][] = [
  ["node", "/polluted/node"],
  ["root", "/polluted/root"],
  ["end", ["/polluted/end", "{id}"]],
  ["env", { POLLUTED: "1" }],
];
const underProto = <T>(members: [string, unknown][], f: () => T): T =>
  members.reduceRight<() => T>(
    (g, [name, v]) =>
      () =>
        polluted(name, v, g),
    f,
  )();

test("6d.O06 a member the launcher does not have is not taken from Object.prototype", () => {
  // Read while polluted: an inherited member is gone again once the name is taken off.
  const seen = underProto(PROTO_MEMBERS, () => {
    const got = launcherOf({ argv: ["/usr/bin/wrap"] });
    return { end: got.end, node: got.node, root: got.root, env: Object.keys(got.env) };
  });
  assert.deepEqual(seen, { end: undefined, node: undefined, root: undefined, env: [] });
});

test("6d.O06 a launcher with no argv of its own is refused though Object.prototype has one", () => {
  const e = underProto([["argv", ["/polluted/argv"]]], () => thrownBy({}));
  namesMember(e, "argv", "an inherited argv");
});

// An env name can be a mistaken NAME=value entry or carry a line break, so a message cuts it and quotes it.
describe("6d.O07 what a message shows of an env name", () => {
  const messageFor = (env: Record<string, unknown>): string =>
    namesMember(thrownBy({ argv: ["/usr/bin/wrap"], env }), "env", JSON.stringify(env));
  const rows: [string, string, unknown, string][] = [
    ["NUL", "AB\0s3cret", "x", "AB"],
    ["NUL before =", "AB\0s3cret=x", "x", "AB"],
    ["= before NUL", "AB=s3cret\0x", "x", "AB"],
    ["a line break and =", "A\nB=s3cret", "x", "A\nB"],
    ["a line break, bad value", "A\nFix: B", 5, "A\nFix: B"],
    ["a carriage return, bad value", "A\rB", 5, "A\rB"],
    ["a plain name, bad value", "TOKEN", 5, "TOKEN"],
    ["a plain name, NUL in the value", "TOKEN", "s3cret\0", "TOKEN"],
  ];
  for (const [what, name, value, shown] of rows) {
    test(what, () => {
      const m = messageFor({ [name]: value });
      assert.ok(
        m.includes(JSON.stringify(shown)),
        "the name, quoted as JSON: " + JSON.stringify(m),
      );
      assert.doesNotMatch(m, /s3cret/, what);
      assert.doesNotMatch(m, /[\0\r\n]/, what);
    });
  }

  test("a NAME=value entry with an empty value shows the name alone", () => {
    const m = messageFor({ "DB_PASSWORD=s3cret": "" });
    assert.match(m, /"DB_PASSWORD"/);
    assert.doesNotMatch(m, /s3cret/);
  });
});

// A Map or a Date has no own names, so it would pass as an empty env and the variables meant for it would be lost.
describe("6d.O08 env is a plain object", () => {
  const rows: [string, () => unknown][] = [
    ["a Map", () => new Map([["TOKEN", "x"]])],
    ["a Set", () => new Set(["TOKEN"])],
    ["a Date", () => new Date(0)],
    ["an object with its own tag", () => ({ [Symbol.toStringTag]: "Secrets", TOKEN: "x" })],
  ];
  for (const [what, make] of rows) {
    test(what + " is a TypeError naming env", () => {
      namesMember(thrownBy({ argv: ["/usr/bin/wrap"], env: make() }), "env", what);
    });
  }

  test("an object with no prototype is accepted", () => {
    const env = Object.assign(Object.create(null) as Record<string, string>, { TOKEN: "x" });
    assert.deepEqual({ ...launcherOf({ argv: ["/usr/bin/wrap"], env }).env }, { TOKEN: "x" });
  });
});
