// The executor server's option check (ADR 0042 section 10, plan Task 12). Each test name carries an X4a1 number.
// Texts the plan quotes are pinned exactly; where it names only the class and the option, the test pins those.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as serverOptions from "../src/node/external/options.ts";
import { checkServerOptions, SERVER_LIMITS } from "../src/node/external/options.ts";
import * as processOptions from "../src/process/options.ts";

const PREFIX = "restact: invalid executor server options: ";
const SOCK = "/run/restact/executor.sock";
const LOOP = { host: "127.0.0.1", port: 0 } as const;

type Caught = { name: string; message: string };
const caught = (o: unknown): Caught => {
  try {
    checkServerOptions(o);
  } catch (e) {
    assert.ok(e instanceof Error, "an Error, got " + String(e));
    assert.ok(e.message.startsWith("restact: "), "own text, got " + e.message);
    return { name: e.constructor.name, message: e.message };
  }
  assert.fail("did not throw");
};
const expectErr = (o: unknown, cls: "TypeError" | "RangeError", problems: string) => {
  const c = caught(o);
  assert.equal(c.message, PREFIX + problems + ".");
  assert.equal(c.name, cls);
};
const expectOpt = (o: unknown, cls: "TypeError" | "RangeError", option: RegExp) => {
  const c = caught(o);
  assert.equal(c.name, cls);
  assert.match(c.message, option);
  assert.ok(c.message.startsWith(PREFIX));
};

type PoolLimits = { readonly maxProcesses: number; readonly maxQueue: number };
type Limits = (
  given: number | undefined,
  pool: PoolLimits,
) => { maxConnections: number; acceptCap: number };
// Read off the namespace inside each test, so a missing export fails only the tests that need it.
const connectionLimits: Limits = (given, pool) => {
  const f = (serverOptions as Record<string, unknown>).connectionLimits;
  assert.equal(typeof f, "function", "options.ts must export connectionLimits");
  return (f as Limits)(given, pool);
};
const limitsRefuse = (given: number | undefined, pool: PoolLimits, problem: string) =>
  assert.throws(
    () => connectionLimits(given, pool),
    (e: unknown) => {
      assert.ok(e instanceof Error, "an Error, got " + String(e));
      assert.equal(e.message, PREFIX + problem + ".");
      assert.equal(e.constructor.name, "RangeError");
      return true;
    },
  );

describe("X4a1.00 POOL_DEFAULTS and SERVER_LIMITS", () => {
  test("ADR 0024's pool defaults are exported from process/options", () => {
    assert.deepEqual((processOptions as Record<string, unknown>).POOL_DEFAULTS, {
      maxProcesses: 9,
      maxQueue: 64,
    });
  });
  test("the server's limits", () => {
    assert.deepEqual(SERVER_LIMITS, {
      slack: 64,
      maxConnections: 4_096,
      defaultBufferedBytes: 268_435_456,
      minBufferedBytes: 16_777_216,
    });
  });
});

describe("X4a1.01 valid options", () => {
  test("a socketPath with defaults", () => {
    const c = checkServerOptions({ socketPath: SOCK });
    assert.deepEqual(c.listen, { k: "unix", path: SOCK });
    assert.equal(c.maxBufferedBytes, 268_435_456);
    assert.equal(c.trustedLocalUsers, false);
    assert.equal(c.onEvent, undefined);
  });
  test("loopback with the statement", () => {
    const c = checkServerOptions({
      loopback: { host: "::1", port: 0 },
      trustedLocalUsers: true,
    });
    assert.deepEqual(c.listen, { k: "loopback", host: "::1", port: 0 });
    assert.equal(c.trustedLocalUsers, true);
  });
  test("the pool object and onEvent pass through", () => {
    const pool = { maxProcesses: 4, maxQueue: 8 };
    const onEvent = () => undefined;
    const c = checkServerOptions({ socketPath: SOCK, pool, onEvent });
    assert.equal(c.pool, pool);
    assert.equal(c.onEvent, onEvent);
  });
  test("maxConnections not given is absent, and there is no accept cap yet", () => {
    const c = checkServerOptions({ socketPath: SOCK });
    assert.equal(Object.hasOwn(c, "maxConnections"), false);
    assert.equal(Object.hasOwn(c, "acceptCap"), false);
  });
  test("the pool's maxProcesses and maxQueue are never read", () => {
    const reads = { maxProcesses: 0, maxQueue: 0 };
    const pool = {
      get maxProcesses() {
        reads.maxProcesses++;
        return 4;
      },
      get maxQueue() {
        reads.maxQueue++;
        return 8;
      },
    };
    checkServerOptions({ socketPath: SOCK, pool, maxConnections: 100 });
    assert.deepEqual(reads, { maxProcesses: 0, maxQueue: 0 });
  });
  test("an unreadable pool.maxProcesses is the pool's to report", () => {
    const pool = {
      get maxProcesses(): number {
        throw new Error("boom");
      },
    };
    assert.equal(checkServerOptions({ socketPath: SOCK, pool }).pool, pool);
  });
  test("a maxConnections under every floor is left to connectionLimits", () => {
    assert.equal(checkServerOptions({ socketPath: SOCK, maxConnections: 1 }).maxConnections, 1);
  });
  test("the edges pass", () => {
    assert.equal(checkServerOptions({ socketPath: SOCK, maxConnections: 73 }).maxConnections, 73);
    assert.equal(
      checkServerOptions({ socketPath: SOCK, maxConnections: 4_096 }).maxConnections,
      4_096,
    );
    assert.equal(
      checkServerOptions({ socketPath: SOCK, maxBufferedBytes: 16_777_216 }).maxBufferedBytes,
      16_777_216,
    );
    assert.equal(
      checkServerOptions({ socketPath: SOCK, maxBufferedBytes: Number.MAX_SAFE_INTEGER })
        .maxBufferedBytes,
      Number.MAX_SAFE_INTEGER,
    );
  });
  test("a 107-byte path passes", () => {
    const path = "/" + "a".repeat(106);
    assert.equal(Buffer.byteLength(path), 107);
    assert.deepEqual(checkServerOptions({ socketPath: path }).listen, { k: "unix", path });
  });
});

describe("X4a1.02 socketPath and loopback", () => {
  test("neither", () => {
    expectErr({}, "TypeError", "socketPath: set exactly one of socketPath and loopback");
  });
  test("both", () => {
    expectErr(
      { socketPath: SOCK, loopback: LOOP, trustedLocalUsers: true },
      "TypeError",
      "socketPath: set exactly one of socketPath and loopback",
    );
  });
  test("socketPath not a string", () => {
    expectOpt({ socketPath: 1 }, "TypeError", /socketPath: /);
  });
  for (const bad of ["rel/x.sock", "\x00abstract", ""]) {
    test("socketPath " + JSON.stringify(bad) + " is not absolute", () => {
      expectErr(
        { socketPath: bad },
        "TypeError",
        "socketPath: must be an absolute path; an abstract name has no permissions",
      );
    });
  }
  test("108 bytes is too long", () => {
    expectErr(
      { socketPath: "/" + "a".repeat(107) },
      "RangeError",
      "socketPath: must be at most 107 bytes (it is 108)",
    );
  });
  test("the limit counts UTF-8 bytes, not characters", () => {
    // 54 two-byte characters plus the slash is 109 bytes.
    expectErr(
      { socketPath: "/" + "\xe9".repeat(54) },
      "RangeError",
      "socketPath: must be at most 107 bytes (it is 109)",
    );
  });
  for (const host of ["0.0.0.0", "localhost", "::", 1]) {
    test("loopback host " + String(host), () => {
      expectOpt({ loopback: { host, port: 0 }, trustedLocalUsers: true }, "TypeError", /loopback/);
    });
  }
  for (const port of [-1, 65_536, 1.5]) {
    test("loopback port " + String(port), () => {
      expectOpt(
        { loopback: { host: "::1", port }, trustedLocalUsers: true },
        "RangeError",
        /loopback/,
      );
    });
  }
  test("loopback ports 0 and 65535 pass", () => {
    for (const port of [0, 65_535]) {
      checkServerOptions({ loopback: { host: "127.0.0.1", port }, trustedLocalUsers: true });
    }
  });
  test("loopback is not an object", () => {
    expectOpt({ loopback: 1, trustedLocalUsers: true }, "TypeError", /loopback/);
  });
  test("an inherited loopback host is not read", () => {
    const loopback = Object.create({ host: "::1" });
    loopback.port = 0;
    expectOpt({ loopback, trustedLocalUsers: true }, "TypeError", /loopback/);
  });
  test("loopback without the statement", () => {
    expectErr(
      { loopback: LOOP },
      "TypeError",
      "loopback: needs trustedLocalUsers: true; loopback is for development only",
    );
  });
  test("loopback with trustedLocalUsers false", () => {
    expectErr(
      { loopback: LOOP, trustedLocalUsers: false },
      "TypeError",
      "loopback: needs trustedLocalUsers: true; loopback is for development only",
    );
  });
  test("the statement without loopback", () => {
    expectErr(
      { socketPath: SOCK, trustedLocalUsers: true },
      "TypeError",
      "trustedLocalUsers: true is for loopback only",
    );
  });
  test("a truthy string never counts as the statement", () => {
    expectOpt({ loopback: LOOP, trustedLocalUsers: "yes" }, "TypeError", /trustedLocalUsers/);
  });
});

describe("X4a1.02 pool, maxConnections, maxBufferedBytes, onEvent", () => {
  test("pool not an object", () => {
    expectOpt({ socketPath: SOCK, pool: 1 }, "TypeError", /pool/);
  });
  test("pool.onLog", () => {
    expectErr(
      { socketPath: SOCK, pool: { onLog: () => undefined } },
      "TypeError",
      "pool.onLog: log lines go to the front, so the server takes none",
    );
  });
  test("pool.onEvent", () => {
    expectErr(
      { socketPath: SOCK, pool: { onEvent: () => undefined } },
      "TypeError",
      "pool.onEvent: set the server's onEvent, which receives the pool's events",
    );
  });
  test("maxConnections above 4096", () => {
    expectErr(
      { socketPath: SOCK, maxConnections: 4_097 },
      "RangeError",
      "maxConnections: must be at most 4096",
    );
  });
  test("maxConnections not a number", () => {
    expectOpt({ socketPath: SOCK, maxConnections: "1" }, "TypeError", /maxConnections: /);
    expectOpt({ socketPath: SOCK, maxConnections: 100.5 }, "RangeError", /maxConnections: /);
  });
  for (const v of [16_777_215, 2 ** 53]) {
    test("maxBufferedBytes " + String(v), () => {
      expectOpt({ socketPath: SOCK, maxBufferedBytes: v }, "RangeError", /maxBufferedBytes: /);
    });
  }
  test("maxBufferedBytes not a number", () => {
    expectOpt({ socketPath: SOCK, maxBufferedBytes: "big" }, "TypeError", /maxBufferedBytes: /);
  });
  test("onEvent not a function", () => {
    expectOpt({ socketPath: SOCK, onEvent: 1 }, "TypeError", /onEvent: /);
  });
});

describe("X4a1.05 connectionLimits: the floor, the default and the accept cap", () => {
  const DEFAULTS = { maxProcesses: 9, maxQueue: 64 };
  test("the default is floor + 64, the accept cap twice it", () => {
    assert.deepEqual(connectionLimits(undefined, DEFAULTS), {
      maxConnections: 137,
      acceptCap: 274,
    });
    assert.deepEqual(connectionLimits(undefined, { maxProcesses: 4, maxQueue: 8 }), {
      maxConnections: 76,
      acceptCap: 152,
    });
  });
  test("a given value at the floor passes, one under refuses", () => {
    assert.deepEqual(connectionLimits(73, DEFAULTS), { maxConnections: 73, acceptCap: 146 });
    limitsRefuse(
      72,
      DEFAULTS,
      "maxConnections: must be at least maxProcesses + maxQueue (9 + 64 = 73)",
    );
    limitsRefuse(
      11,
      { maxProcesses: 4, maxQueue: 8 },
      "maxConnections: must be at least maxProcesses + maxQueue (4 + 8 = 12)",
    );
  });
  test("maxQueue 0 makes the floor maxProcesses", () => {
    const pool = { maxProcesses: 4, maxQueue: 0 };
    assert.equal(connectionLimits(undefined, pool).maxConnections, 68);
    assert.equal(connectionLimits(4, pool).maxConnections, 4);
    limitsRefuse(3, pool, "maxConnections: must be at least maxProcesses + maxQueue (4 + 0 = 4)");
  });
  test("a default of 4096 passes, 4097 refuses and names the three ways out", () => {
    assert.deepEqual(connectionLimits(undefined, { maxProcesses: 4_000, maxQueue: 32 }), {
      maxConnections: 4_096,
      acceptCap: 8_192,
    });
    limitsRefuse(
      undefined,
      { maxProcesses: 4_000, maxQueue: 33 },
      "maxConnections: its default maxProcesses + maxQueue + 64 (4097) passes 4096: set maxConnections, maxProcesses or maxQueue",
    );
  });
  test("a floor of 4096 passes with an explicit 4096", () => {
    assert.deepEqual(connectionLimits(4_096, { maxProcesses: 4_000, maxQueue: 96 }), {
      maxConnections: 4_096,
      acceptCap: 8_192,
    });
  });
  test("a floor of 4097 refuses with the floor text, given or not", () => {
    for (const given of [undefined, 4_096]) {
      limitsRefuse(
        given,
        { maxProcesses: 4_000, maxQueue: 97 },
        "maxConnections: maxProcesses + maxQueue (4097) passes 4096",
      );
    }
  });
  test("each pool value is read once", () => {
    for (const given of [undefined, 100]) {
      const reads = { maxProcesses: 0, maxQueue: 0 };
      connectionLimits(given, {
        get maxProcesses() {
          reads.maxProcesses++;
          return 4;
        },
        get maxQueue() {
          reads.maxQueue++;
          return 8;
        },
      });
      assert.deepEqual(reads, { maxProcesses: 1, maxQueue: 1 });
    }
  });
});

describe("X4a1.03 one error names every problem, in the fixed order", () => {
  test("keys written in reverse order are reported in the plan's order", () => {
    const c = caught({
      onEvent: 1,
      maxBufferedBytes: 5,
      pool: { onLog: () => undefined },
      socketPath: "rel/x.sock",
    });
    assert.equal(c.name, "TypeError");
    const at = ["socketPath:", "pool.onLog:", "maxBufferedBytes:", "onEvent:"].map((k) =>
      c.message.indexOf(k),
    );
    assert.ok(
      at.every((i) => i > 0),
      c.message,
    );
    assert.deepEqual(
      [...at].sort((a, b) => a - b),
      at,
      c.message,
    );
    assert.ok(c.message.endsWith("."));
    assert.ok(c.message.includes("; "));
  });
  test("a range-only set is a RangeError, and any type problem makes it a TypeError", () => {
    assert.equal(
      caught({ socketPath: SOCK, maxConnections: 4_097, maxBufferedBytes: 5 }).name,
      "RangeError",
    );
    assert.equal(caught({ socketPath: SOCK, maxConnections: 4_097, onEvent: 1 }).name, "TypeError");
  });
  test("loopback and trustedLocalUsers come before pool and maxConnections", () => {
    const c = caught({ loopback: LOOP, maxConnections: 4_097 });
    assert.ok(c.message.indexOf("loopback:") < c.message.indexOf("maxConnections:"), c.message);
  });
});

describe("X4a1.04 hostile options", () => {
  test("inherited options are not read", () => {
    const o = Object.create({ socketPath: SOCK });
    expectErr(o, "TypeError", "socketPath: set exactly one of socketPath and loopback");
  });
  test("an inherited trustedLocalUsers is not read", () => {
    const o = Object.create({ trustedLocalUsers: true });
    o.loopback = LOOP;
    expectErr(
      o,
      "TypeError",
      "loopback: needs trustedLocalUsers: true; loopback is for development only",
    );
  });
  test("a throwing getter is reading it threw", () => {
    const o: Record<string, unknown> = { socketPath: SOCK };
    let reads = 0;
    Object.defineProperty(o, "maxBufferedBytes", {
      enumerable: true,
      get() {
        reads++;
        throw new Error("boom");
      },
    });
    expectErr(o, "TypeError", "maxBufferedBytes: reading it threw");
    // Each option is read once.
    assert.equal(reads, 1);
  });
  test("a revoked Proxy is a restact TypeError", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    assert.throws(
      () => checkServerOptions(proxy),
      (e: unknown) => e instanceof TypeError && e.message.startsWith("restact: "),
    );
  });
  test("a revoked Proxy as pool is a problem, not a crash", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expectOpt({ socketPath: SOCK, pool: proxy }, "TypeError", /pool/);
  });
  test("a non-object is a restact TypeError", () => {
    for (const o of [null, undefined, 1, "x"]) {
      assert.throws(
        () => checkServerOptions(o),
        (e: unknown) => e instanceof TypeError && e.message.startsWith("restact: "),
      );
    }
  });
});
