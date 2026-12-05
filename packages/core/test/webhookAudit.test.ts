// ADR 0032 section 9: every refusal is {route, scheme, reason} to the sink; with no sink the core prints, coalesced.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { bindRef, deliver, dRig, isRefusal, ROUTE, SCHEMES } from "./webhookDelivery.helpers.ts";

const quiet = () => mock.method(console, "warn", () => {});
const lines = (m: ReturnType<typeof quiet>) => m.mock.calls.map((c) => c.arguments.join(" "));

describe("the audit sink", () => {
  it("gets {route, scheme, reason} and nothing else for a refusal", async () => {
    for (const scheme of SCHEMES) {
      const r = await dRig({ scheme });
      await bindRef(r);
      await deliver(r, { headers: {} });
      assert.deepEqual(r.audits, [{ route: ROUTE, scheme, reason: "missing-header" }]);
      assert.deepEqual(Object.keys(r.audits[0] ?? {}).sort(), ["reason", "route", "scheme"]);
    }
  });

  it("an accepted delivery is not audited", async () => {
    const r = await dRig();
    await bindRef(r);
    assert.ok(!isRefusal((await deliver(r)).out));
    assert.deepEqual(r.audits, []);
  });

  it("gets all 100 forged deliveries of one second, uncoalesced", async () => {
    const r = await dRig();
    await bindRef(r);
    for (let i = 0; i < 100; i++) await deliver(r, { headers: {} });
    assert.equal(r.audits.length, 100);
  });

  it("replaces the console: with a sink, nothing is printed", async () => {
    const warn = quiet();
    try {
      const r = await dRig();
      await bindRef(r);
      await deliver(r, { headers: {} });
      assert.equal(warn.mock.callCount(), 0);
    } finally {
      warn.mock.restore();
    }
  });
});

describe("with no sink the core prints restact: lines, coalesced per route and reason per second", () => {
  it("100 forged deliveries in one second print one line, then the next second's line counts the dropped", async () => {
    const warn = quiet();
    try {
      const r = await dRig({ sink: false });
      await bindRef(r);
      for (let i = 0; i < 100; i++) await deliver(r, { headers: {} });
      assert.equal(warn.mock.callCount(), 1, lines(warn).join("\n"));
      const first = lines(warn)[0] ?? "";
      assert.match(first, /^restact:/);
      assert.ok(first.includes(ROUTE) && first.includes("missing-header"), first);
      r.clock.t += 1001;
      await deliver(r, { headers: {} });
      assert.equal(warn.mock.callCount(), 2);
      assert.match(lines(warn)[1] ?? "", /\b99\b/, "the dropped count");
    } finally {
      warn.mock.restore();
    }
  });

  it("the key is the record's route and the reason, never the request text", async () => {
    const warn = quiet();
    try {
      const r = await dRig({ sink: false });
      await bindRef(r);
      for (let i = 0; i < 50; i++) await deliver(r, { path: `a/junk-${i}` });
      assert.equal(warn.mock.callCount(), 1);
      assert.ok(!lines(warn)[0]?.includes("junk"), "request text is not in the line");
    } finally {
      warn.mock.restore();
    }
  });

  it("another reason is another line", async () => {
    const warn = quiet();
    try {
      const r = await dRig({ sink: false });
      await bindRef(r);
      for (let i = 0; i < 5; i++) {
        await deliver(r, { headers: {} });
        await deliver(r, { path: "a/other" });
      }
      assert.equal(warn.mock.callCount(), 2);
    } finally {
      warn.mock.restore();
    }
  });

  it("an accepted delivery prints nothing", async () => {
    const warn = quiet();
    try {
      const r = await dRig({ sink: false });
      await bindRef(r);
      await deliver(r);
      assert.equal(warn.mock.callCount(), 0);
    } finally {
      warn.mock.restore();
    }
  });
});
