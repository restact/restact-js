// The external front's option check (ADR 0042 section 10, plan Task 8). Each test name carries an X3a number.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { UPGRADE_URL, type UpgradeInit } from "../src/external/carrier.ts";
import { checkExternalOptions } from "../src/external/options.ts";
import { checkTenantKey } from "../src/workerd/slots.ts";

const waitUntil = () => {};
const KEY = "k".repeat(32);
const calls: unknown[][] = [];
const binding = {
  fetch: (...a: unknown[]) => {
    calls.push(a);
    return "answer";
  },
};
const PREFIX = "restact: invalid external executor options: ";
const msgOf = (o: unknown): string => {
  try {
    checkExternalOptions(o);
  } catch (e) {
    assert.ok(e instanceof TypeError, "a TypeError, got " + String(e));
    return e.message;
  }
  assert.fail("did not throw");
};

describe("X3a.10 a valid binding form", () => {
  test("the checked options", () => {
    const c = checkExternalOptions({ binding, waitUntil, tenantKey: KEY });
    assert.equal(c.form, "binding");
    assert.equal(c.where, "the binding");
    assert.equal(c.trustedLocalUsers, false);
    assert.equal(c.uncontained, false);
    assert.equal(c.tenantKey.length, 32);
    assert.equal(c.onEvent, undefined);
  });
  test("open reaches the binding's fetch with the upgrade URL and the init", () => {
    const c = checkExternalOptions({ binding, waitUntil, tenantKey: KEY });
    const init = {
      headers: { Upgrade: "websocket" },
      redirect: "manual",
      signal: new AbortController().signal,
    } as UpgradeInit;
    calls.length = 0;
    assert.equal(c.open(init), "answer");
    // The intercept must fire, or the assertions above prove nothing about the wiring.
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], [UPGRADE_URL, init]);
  });
  test("a trusted statement and onEvent pass through", () => {
    const onEvent = () => undefined;
    const c = checkExternalOptions({
      binding,
      waitUntil,
      tenantKey: KEY,
      trustedLocalUsers: true,
      uncontained: true,
      onEvent,
    });
    assert.equal(c.trustedLocalUsers, true);
    assert.equal(c.uncontained, true);
    assert.equal(c.onEvent, onEvent);
  });
  test("a Uint8Array key is copied", () => {
    const key = new Uint8Array(32).fill(7);
    const c = checkExternalOptions({ binding, waitUntil, tenantKey: key });
    key.fill(9);
    assert.deepEqual([...c.tenantKey], new Array(32).fill(7));
  });
  test("the string key is its UTF-8 bytes", () => {
    const c = checkExternalOptions({ binding, waitUntil, tenantKey: KEY });
    assert.deepEqual([...c.tenantKey], [...new TextEncoder().encode(KEY)]);
  });
});

const TENANT_ABSENT =
  "tenantKey: required. It is a secret of at least 32 bytes, a string or Uint8Array, that keys the tenant name the executor server sees. Make one from 32 random bytes (openssl rand -hex 32), pass it to the Worker as a secret binding, and give every front that reaches one executor server the same key";
const BINDING_SHAPE = "binding: must be a service binding: an object whose fetch is a function";
const rows: [string, unknown, string][] = [
  [
    "waitUntil absent",
    { binding, tenantKey: KEY },
    "waitUntil: pass the waitUntil function from cloudflare:workers",
  ],
  [
    "waitUntil invalid",
    { binding, tenantKey: KEY, waitUntil: true },
    "waitUntil: pass the waitUntil function from cloudflare:workers",
  ],
  [
    "neither binding nor url",
    { waitUntil, tenantKey: KEY },
    "binding: set exactly one of binding and url",
  ],
  ["binding {}", { binding: {}, waitUntil, tenantKey: KEY }, BINDING_SHAPE],
  [
    "binding with a non-function fetch",
    { binding: { fetch: 1 }, waitUntil, tenantKey: KEY },
    BINDING_SHAPE,
  ],
  ["binding null", { binding: null, waitUntil, tenantKey: KEY }, BINDING_SHAPE],
  [
    "url without trustedLocalUsers",
    { url: "http://127.0.0.1:8787", waitUntil, tenantKey: KEY },
    "url: needs trustedLocalUsers: true; the URL form is for development only",
  ],
  [
    "trustedLocalUsers not a boolean",
    { binding, waitUntil, tenantKey: KEY, trustedLocalUsers: "yes" },
    "trustedLocalUsers: must be a boolean",
  ],
  [
    "uncontained not a boolean",
    { binding, waitUntil, tenantKey: KEY, uncontained: 1 },
    "uncontained: must be a boolean",
  ],
  ["tenantKey absent", { binding, waitUntil }, TENANT_ABSENT],
  [
    "tenantKey of 31 bytes",
    { binding, waitUntil, tenantKey: "k".repeat(31) },
    "tenantKey: createExternalDriver: tenantKey must be a string or Uint8Array of at least 32 bytes",
  ],
  [
    "onEvent not a function",
    { binding, waitUntil, tenantKey: KEY, onEvent: "x" },
    "onEvent: must be a function",
  ],
  ...(["maxTicks", "wasmMaxMemoryBytes"] as const).map((n): [string, unknown, string] => [
    n,
    { binding, waitUntil, tenantKey: KEY, [n]: 1 },
    n +
      ": belongs in the executor server's pool options; this front takes it from the server's hello",
  ]),
  [
    "externallyContained",
    { binding, waitUntil, tenantKey: KEY, externallyContained: true },
    "externallyContained: has no meaning here: containment is proven at the executor server",
  ],
  ...(["budget", "slots"] as const).map((n): [string, unknown, string] => [
    n,
    { binding, waitUntil, tenantKey: KEY, [n]: {} },
    n + ": belongs to the Dynamic Workers driver, createWorkerdDriver",
  ]),
];

describe("X3a.11 each bad option is a TypeError with the exact text", () => {
  for (const [name, o, problem] of rows) {
    test(name, () => assert.equal(msgOf(o), PREFIX + problem + "."));
  }
  test("both binding and url name both problems", () => {
    const m = msgOf({ binding, url: "http://127.0.0.1:8787", waitUntil, tenantKey: KEY });
    assert.ok(m.startsWith(PREFIX + "binding: set exactly one of binding and url; "), m);
    assert.ok(
      m.includes("url: needs trustedLocalUsers: true; the URL form is for development only"),
      m,
    );
  });
});

const URL_SHAPE =
  "url: must be http://127.0.0.1:<port> or http://[::1]:<port>, port 1 to 65535, with no path, query, fragment or user info";

describe("X3d.01 a valid url with trustedLocalUsers: true", () => {
  for (const url of [
    "http://127.0.0.1:8787",
    "http://127.0.0.1:8787/",
    "http://[::1]:1",
    "http://127.0.0.1:65535",
  ]) {
    test(url, () => {
      const c = checkExternalOptions({
        url,
        waitUntil,
        tenantKey: KEY,
        trustedLocalUsers: true,
      });
      assert.equal(c.form, "url");
      assert.equal(c.where, "the URL " + url);
      assert.equal(typeof c.open, "function");
    });
  }
});

describe("X3d.02 a bad url is the TypeError with the shape text", () => {
  for (const url of [
    // Host rules: an anchored, literal match, never a parse or a prefix.
    "http://evil.example/?http://127.0.0.1:8787",
    "http://127a0b0c1:8787",
    "http://[::ffff:a00:1]:8787",
    "http://127.0.0.2:8787",
    // A non-string is never coerced into a valid one.
    new URL("http://127.0.0.1:8787"),
    new String("http://127.0.0.1:8787"),
    "http://localhost:8787",
    "http://10.0.0.1:8787",
    "https://127.0.0.1:8787",
    "http://127.0.0.1:8787/x",
    "http://127.0.0.1:8787?a",
    "http://127.0.0.1:8787#a",
    "http://u@127.0.0.1:8787",
    "http://127.0.0.1:0",
    "http://127.0.0.1:65536",
    "http://127.0.0.1:08787",
    "http://127.0.0.1",
  ]) {
    test(
      typeof url === "string" ? url : Object.prototype.toString.call(url) + " " + String(url),
      () => {
        assert.equal(
          msgOf({ url, waitUntil, tenantKey: KEY, trustedLocalUsers: true }),
          PREFIX + URL_SHAPE + ".",
        );
      },
    );
  }
  test("a valid url without the statement is refused with the second text", () => {
    assert.equal(
      msgOf({ url: "http://127.0.0.1:8787", waitUntil, tenantKey: KEY }),
      PREFIX + "url: needs trustedLocalUsers: true; the URL form is for development only.",
    );
    assert.equal(
      msgOf({
        url: "http://127.0.0.1:8787",
        waitUntil,
        tenantKey: KEY,
        trustedLocalUsers: false,
      }),
      PREFIX + "url: needs trustedLocalUsers: true; the URL form is for development only.",
    );
  });
});

describe("X3d.05 globalThis.fetch is read at construction", () => {
  test("replacing it afterwards does not change what open calls", async () => {
    const real = globalThis.fetch;
    const seen: string[] = [];
    try {
      globalThis.fetch = ((u: string) => (
        seen.push("first:" + u), Promise.reject(new Error("x"))
      )) as never;
      const c = checkExternalOptions({
        url: "http://127.0.0.1:8787",
        waitUntil,
        tenantKey: KEY,
        trustedLocalUsers: true,
      });
      globalThis.fetch = ((u: string) => (
        seen.push("second:" + u), Promise.reject(new Error("x"))
      )) as never;
      await Promise.resolve(
        c.open({
          headers: { Upgrade: "websocket" },
          redirect: "manual",
          signal: new AbortController().signal,
        }),
      ).catch(() => {});
    } finally {
      globalThis.fetch = real;
    }
    assert.deepEqual(seen, ["first:http://127.0.0.1:8787/restact-executor"]);
  });
});

describe("X3a.12 one error names every bad option in the fixed order", () => {
  test("binding, uncontained, onEvent, then a refused name", () => {
    assert.equal(
      msgOf({
        binding: {},
        waitUntil,
        tenantKey: KEY,
        uncontained: 1,
        onEvent: 5,
        budget: {},
      }),
      PREFIX +
        BINDING_SHAPE +
        "; uncontained: must be a boolean; onEvent: must be a function; budget: belongs to the Dynamic Workers driver, createWorkerdDriver.",
    );
  });
  test("the order does not follow the key order of the object", () => {
    const m = msgOf({
      onEvent: 5,
      uncontained: 1,
      binding: {},
      waitUntil,
      tenantKey: KEY,
    });
    assert.ok(m.indexOf("binding:") < m.indexOf("uncontained:"));
    assert.ok(m.indexOf("uncontained:") < m.indexOf("onEvent:"));
  });
});

describe("X3a.13 only own data properties are read", () => {
  test("an inherited binding and uncontained are not read", () => {
    const o = Object.create({ uncontained: true, binding });
    o.waitUntil = waitUntil;
    o.tenantKey = KEY;
    assert.equal(msgOf(o), PREFIX + "binding: set exactly one of binding and url.");
  });
  test("uncontained stays false when only the prototype has it", () => {
    const o = Object.create({ uncontained: true });
    o.binding = binding;
    o.waitUntil = waitUntil;
    o.tenantKey = KEY;
    assert.equal(checkExternalOptions(o).uncontained, false);
  });
});

describe("X3a.14 a hostile options object", () => {
  test("a throwing getter is reading it threw", () => {
    const o: Record<string, unknown> = { binding, waitUntil, tenantKey: KEY };
    Object.defineProperty(o, "uncontained", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    assert.equal(msgOf(o), PREFIX + "uncontained: reading it threw.");
  });
  test("a revoked Proxy is a TypeError", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    // The restact: prefix keeps V8's own TypeError for a revoked proxy from passing.
    assert.throws(
      () => checkExternalOptions(proxy),
      (e: unknown) => e instanceof TypeError && e.message.startsWith("restact: "),
    );
  });
  test("a throwing url getter is still listed after binding's problem", () => {
    const o: Record<string, unknown> = { binding: {}, waitUntil, tenantKey: KEY };
    Object.defineProperty(o, "url", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    assert.equal(msgOf(o), `${PREFIX}${BINDING_SHAPE}; url: reading it threw.`);
  });
});

describe("X3a.15 checkTenantKey keeps its default owner", () => {
  test("no owner names createWorkerdDriver", () => {
    assert.throws(
      () => checkTenantKey("short"),
      (e: unknown) =>
        e instanceof TypeError &&
        e.message ===
          "createWorkerdDriver: tenantKey must be a string or Uint8Array of at least 32 bytes",
    );
  });
  test("an owner is named in the message", () => {
    assert.throws(
      () => checkTenantKey("short", "createExternalDriver"),
      (e: unknown) =>
        e instanceof TypeError &&
        e.message ===
          "createExternalDriver: tenantKey must be a string or Uint8Array of at least 32 bytes",
    );
  });
});
