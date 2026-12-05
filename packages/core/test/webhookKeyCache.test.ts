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
    assert.ok(refreshes(r) <= 2, `resolves: ${refreshes(r)}`);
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
    assert.ok(refreshes(r) <= before + 1);
    await deliver(r, { key: WRONG_KEY });
    assert.equal(r.audits.at(-1)?.reason, "rate-limited");
  });

  it("the window does not hide a mismatch's cause: every answer is still 403 does not match", async () => {
    const r = await dRig();
    await bindRef(r);
    await ok(r);
    for (let i = 0; i < 3; i++) {
      const { out } = await deliver(r, { key: WRONG_KEY });
      assert.ok(isRefusal(out));
      assert.match(String((await out.json()).detail), /does not match/);
    }
  });
});
