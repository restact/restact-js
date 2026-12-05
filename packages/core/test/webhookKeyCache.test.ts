// ADR 0032 section 3: the key cache. A resolve counter and the injected clock stand in for the backend and for time.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listing } from "./webhook.helpers.ts";
import {
  bindRef,
  type DRig,
  deliver,
  dRig,
  isRefusal,
  KEYS,
  REF,
  ROUTE,
  snapshotOf,
  VERSION,
  WRONG_KEY,
} from "./webhookDelivery.helpers.ts";

const ok = async (r: DRig, d: Parameters<typeof deliver>[1] = {}) => {
  const { out } = await deliver(r, d);
  assert.ok(!isRefusal(out), isRefusal(out) ? await out.clone().text() : "");
};
const refreshes = (r: DRig) => r.resolves.length;

describe("the cache keeps a key for at most 60 s", () => {
  it("a second delivery 59 s later reads the backend once in all", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    r.clock.t += 59_000;
    await ok(r);
    assert.equal(refreshes(r), 1);
  });

  it("a delivery 61 s later resolves again, and verifies under the rotated key", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    // The backend rotates the key under the same version, which only an expired entry can pick up.
    r.b.kept.set(r.b.key({ path: REF, version: VERSION }), WRONG_KEY);
    r.clock.t += 61_000;
    await ok(r, { key: WRONG_KEY });
    assert.equal(refreshes(r), 2);
  });
});

describe("the cache is keyed by path and version", () => {
  it("a new version of the reference is resolved at once and the old key stops verifying", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    await bindRef(r, { version: "CCCCCCCCCCCCCCCCCCCCCC", key: WRONG_KEY });
    r.clock.t += 1000;
    await ok(r, { key: WRONG_KEY });
    assert.deepEqual(r.resolves.at(-1), { path: REF, version: "CCCCCCCCCCCCCCCCCCCCCC" });
    const { out } = await deliver(r, { key: KEYS.github });
    assert.ok(isRefusal(out));
    assert.equal(out.status, 403);
  });

  it("two references with the same version are two entries", async () => {
    const r = await dRig();
    await bindRef(r);
    await bindRef(r, {
      path: "/vault/other",
      key: WRONG_KEY,
      verifiers: listing({ route: ROUTE, owner: "alice" }),
    });
    await ok(r);
    await ok(r, { key: WRONG_KEY, record: { secret: "/vault/other" } });
    assert.deepEqual(
      r.resolves.map((x) => x.path),
      [REF, "/vault/other"],
    );
  });
});

describe("a cached key does not outlive the checks made on every delivery", () => {
  it("revoking the listing stops deliveries at once, with the key still cached", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    await bindRef(r, { verifiers: "[]" });
    const { out } = await deliver(r);
    assert.ok(isRefusal(out));
    assert.equal(out.status, 503);
    assert.equal(r.audits.at(-1)?.reason, "not-bound");
  });

  it("narrowing the read stops deliveries at once, with the key still cached", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    await bindRef(r, { policy: { read: ["role:admin"], write: ["owner"], delete: ["owner"] } });
    const { out } = await deliver(r);
    assert.ok(isRefusal(out));
    assert.equal(out.status, 503);
    assert.equal(r.audits.at(-1)?.reason, "secret-denied");
  });

  it("a changed owner of the verb stops deliveries at once", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    const { out } = await deliver(r, { record: { acceptedBy: "bob" } });
    assert.ok(isRefusal(out));
    assert.equal(r.audits.at(-1)?.reason, "owner-changed");
  });
});

describe("at most 1024 entries", () => {
  it("1025 distinct references cannot all stay cached, and the newest does", async () => {
    const r = await dRig();
    const paths = Array.from({ length: 1025 }, (_, i) => `/vault/k${i}`);
    for (const p of paths) {
      await bindRef(r, { path: p });
      await ok(r, { record: { secret: p } });
    }
    assert.equal(refreshes(r), 1025);
    await ok(r, { record: { secret: paths[1024] } });
    assert.equal(refreshes(r), 1025, "the newest entry is still held");
    for (const p of paths) await ok(r, { record: { secret: p } });
    assert.ok(refreshes(r) > 1025, "a bounded cache evicted at least one entry");
  });
});

describe("the refresh window holds under concurrency and failure", () => {
  const park = (r: DRig) => {
    let open!: () => void;
    r.flags.hold = new Promise<void>((res) => {
      open = res;
    });
    return () => {
      r.flags.hold = undefined;
      open();
    };
  };
  const forge = (r: DRig, n: number, o: Parameters<typeof deliver>[1] = {}) =>
    Promise.all(Array.from({ length: n }, () => deliver(r, { key: WRONG_KEY, ...o })));

  it("50 concurrent forgeries on a warm key make at most one backend read", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    r.clock.t += 11_000;
    const release = park(r);
    const all = forge(r, 50);
    await new Promise((res) => setTimeout(res, 20));
    release();
    for (const { out } of await all) assert.ok(isRefusal(out));
    assert.equal(refreshes(r), 2, "one load to warm the key and one refresh");
    const rs = r.audits.map((a) => a.reason);
    assert.equal(rs.filter((x) => x === "mismatch").length, 1);
    assert.equal(rs.filter((x) => x === "rate-limited").length, 49);
  });

  it("50 concurrent forgeries on a cold key make one backend read", async () => {
    const r = await dRig();
    await bindRef(r);
    const release = park(r);
    const all = forge(r, 50);
    await new Promise((res) => setTimeout(res, 20));
    release();
    for (const { out } of await all) assert.ok(isRefusal(out));
    assert.equal(refreshes(r), 1);
  });

  it("10 sequential forgeries in one window with the backend failing make one read", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    r.clock.t += 11_000;
    r.flags.failResolve = true;
    for (let i = 0; i < 10; i++) {
      const { out } = await deliver(r, { key: WRONG_KEY });
      assert.ok(isRefusal(out));
    }
    assert.equal(refreshes(r), 2, "the warm load and one failed refresh");
  });

  it("10 sequential forgeries on a cold key with the backend failing make one read", async () => {
    const r = await dRig();
    await bindRef(r);
    r.flags.failResolve = true;
    for (let i = 0; i < 10; i++) {
      const { out } = await deliver(r, { key: WRONG_KEY });
      assert.ok(isRefusal(out));
      assert.equal(out.status, 503);
    }
    assert.equal(refreshes(r), 1);
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      Array(10).fill("secret-unavailable"),
    );
  });

  it("a short key is remembered too", async () => {
    const r = await dRig();
    await bindRef(r, { key: "x".repeat(15) });
    for (let i = 0; i < 3; i++) await deliver(r);
    assert.equal(refreshes(r), 1);
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      Array(3).fill("key-too-short"),
    );
  });

  it("after the window the backend is read again, and a genuine delivery verifies once it recovers", async () => {
    const r = await dRig();
    await bindRef(r);
    r.flags.failResolve = true;
    await deliver(r);
    r.clock.t += 9_000;
    await deliver(r);
    assert.equal(refreshes(r), 1, "still inside the window");
    r.flags.failResolve = false;
    r.clock.t += 2_000;
    await ok(r);
    assert.equal(refreshes(r), 2);
  });

  it("a deadline timeout is not remembered", async () => {
    const r = await dRig();
    await bindRef(r);
    // The backend never answers inside the deadline: parked on a promise that stays closed until released.
    let open!: () => void;
    r.flags.hold = new Promise<void>((res) => {
      open = res;
    });
    const first = await deliver(r, { deadlineMs: 20 });
    assert.ok(isRefusal(first.out));
    assert.equal(first.out.status, 504);
    r.flags.hold = undefined;
    open();
    await ok(r);
    assert.equal(refreshes(r), 2, "the second delivery read the backend");
  });

  it("a mismatch on a key just read starts the window", async () => {
    const r = await dRig();
    await bindRef(r);
    await deliver(r, { key: WRONG_KEY });
    r.clock.t += 1000;
    await deliver(r, { key: WRONG_KEY });
    assert.equal(refreshes(r), 1, "the cold read, and no refresh inside its window");
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      ["mismatch", "rate-limited"],
    );
  });
});

describe("the cache id includes the scheme", () => {
  it("one reference for a github route and a standard-webhooks route verifies both, whatever the order", async () => {
    const r = await dRig();
    const sw = KEYS["standard-webhooks"];
    await bindRef(r, {
      key: sw,
      verifiers: listing({ route: ROUTE, owner: "alice" }, { route: "a/c:v", owner: "alice" }),
    });
    const gh = (d = {}) => deliver(r, { key: sw, ...d });
    const web = (d = {}) =>
      deliver(r, { scheme: "standard-webhooks", path: "a/c", record: { pattern: "a/c" }, ...d });
    for (const send of [gh, web, gh, web, gh]) {
      r.clock.t += 1000;
      const { out } = await send();
      assert.ok(!isRefusal(out), isRefusal(out) ? await out.clone().text() : "");
    }
  });

  it("a forgery on one route never makes the other refuse a genuine delivery", async () => {
    const r = await dRig();
    const sw = KEYS["standard-webhooks"];
    await bindRef(r, {
      key: sw,
      verifiers: listing({ route: ROUTE, owner: "alice" }, { route: "a/c:v", owner: "alice" }),
    });
    const web = (d = {}) =>
      deliver(r, { scheme: "standard-webhooks", path: "a/c", record: { pattern: "a/c" }, ...d });
    assert.ok(!isRefusal((await web()).out));
    r.clock.t += 11_000;
    assert.ok(isRefusal((await deliver(r, { key: WRONG_KEY })).out));
    assert.ok(isRefusal((await deliver(r, { key: WRONG_KEY })).out));
    assert.ok(!isRefusal((await web()).out));
    assert.ok(!isRefusal((await deliver(r, { key: sw })).out));
  });
});

describe("after a mismatch the key is refreshed at most once per 10 s", () => {
  it("a flood of forgeries on a warm key makes at most one backend read and audits the rest rate-limited", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    r.clock.t += 11_000;
    const answers = [];
    for (let i = 0; i < 20; i++) {
      const { out } = await deliver(r, { key: WRONG_KEY });
      assert.ok(isRefusal(out));
      answers.push(await snapshotOf(out));
    }
    assert.equal(refreshes(r), 2, "one load to warm the key and exactly one refresh");
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      ["mismatch", ...Array(19).fill("rate-limited")],
    );
    for (const a of answers) {
      assert.equal(a.status, 403);
      assert.deepEqual(a, answers[0], "a rate-limited mismatch is answered like any other");
    }
  });

  it("a delivery that verifies against the held key is never refused for the limit", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    r.clock.t += 1000;
    await deliver(r, { key: WRONG_KEY });
    await ok(r);
    await ok(r, { body: new Uint8Array([1, 2, 3]) });
  });

  it("10 s later a mismatch may refresh again and is audited mismatch, then the window closes", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    r.clock.t += 11_000;
    await deliver(r, { key: WRONG_KEY });
    const before = refreshes(r);
    r.clock.t += 11_000;
    await deliver(r, { key: WRONG_KEY });
    assert.equal(r.audits.at(-1)?.reason, "mismatch");
    assert.equal(refreshes(r), before + 1, "the refresh happened");
    await deliver(r, { key: WRONG_KEY });
    assert.equal(refreshes(r), before + 1, "the window closed after it");
    assert.equal(r.audits.at(-1)?.reason, "rate-limited");
  });

  it("the window does not hide a mismatch's cause: every answer is still 403 does not match", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    for (let i = 0; i < 3; i++) {
      const { out } = await deliver(r, { key: WRONG_KEY });
      assert.ok(isRefusal(out));
      assert.equal((await out.json()).detail, "does not match");
    }
  });
});

// restactd answers a forgery against a cached key whose refresh fails as a mismatch: the sender was wrong against the
// key the server holds, and a backend outage must not turn that into a signal about the key's availability.
describe("a failed refresh after a cached-key mismatch", () => {
  it("is 403 'does not match' audited mismatch, not 503", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    r.clock.t += 11_000;
    r.flags.failResolve = true;
    const { out } = await deliver(r, { key: WRONG_KEY });
    assert.ok(isRefusal(out));
    assert.equal(out.status, 403);
    const b = (await out.clone().json()) as { restact_code?: string; detail?: string };
    assert.equal(b.restact_code, "signature-invalid");
    assert.match(String(b.detail), /does not match/);
    assert.equal(r.audits[0]?.reason, "mismatch");
    assert.equal(refreshes(r), 2, "the refresh was tried (the intercept fired)");
  });

  it("a cold key whose first read fails is still 503 secret-unavailable", async () => {
    const r = await dRig();
    await bindRef(r);
    r.flags.failResolve = true;
    const { out } = await deliver(r, { key: WRONG_KEY });
    assert.ok(isRefusal(out));
    assert.equal(out.status, 503);
    assert.equal(r.audits[0]?.reason, "secret-unavailable");
  });
});

// A waiter on a shared read sees the leader's deadline as an unavailable secret, not as its own timeout, and does not
// remember it: the next genuine delivery reads the backend again.
describe("a waiter that saw the leader's deadline", () => {
  it("is refused once and the next genuine delivery reads the backend again", async () => {
    const r = await dRig();
    await bindRef(r);
    let open!: () => void;
    r.flags.hold = new Promise<void>((res) => {
      open = res;
    });
    const [a, b] = await Promise.all([deliver(r, { deadlineMs: 20 }), deliver(r)]);
    assert.ok(isRefusal(a.out));
    assert.equal(a.out.status, 504);
    assert.ok(isRefusal(b.out));
    assert.equal(
      b.out.status,
      503,
      "the waiter sees the leader's timeout as an unavailable secret",
    );
    assert.equal(r.resolves.length, 1, "one shared read");
    r.flags.hold = undefined;
    open();
    const c = await deliver(r);
    assert.ok(!isRefusal(c.out), "the timeout was not remembered");
    assert.equal(r.resolves.length, 2);
  });
});
