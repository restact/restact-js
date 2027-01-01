// ADR 0032 section 9: every refusal is {route, scheme, reason} to the sink; with no sink the core prints, coalesced.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { dep, listing, putRef } from "./webhook.helpers.ts";
import { bindRef, deliver, dRig, isRefusal, ROUTE, SCHEMES } from "./webhookDelivery.helpers.ts";
import { patterned, pipeRig, send } from "./webhookPipeline.helpers.ts";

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
  it("close() prints the held line and leaves no timer", async () => {
    const warn = quiet();
    try {
      const r = await dRig({ sink: false });
      await bindRef(r);
      for (let i = 0; i < 3; i++) await deliver(r, { headers: {} });
      assert.equal(warn.mock.callCount(), 1);
      r.verifier.close();
      assert.equal(warn.mock.callCount(), 2);
      assert.match(lines(warn)[1] ?? "", / dropped=1$/);
      r.advance(5000);
      assert.equal(warn.mock.callCount(), 2);
    } finally {
      warn.mock.restore();
    }
  });

  it("a console that throws touches no delivery and leaves no unhandled rejection", async () => {
    const warn = mock.method(console, "warn", () => {
      throw new Error("console down");
    });
    const unhandled: unknown[] = [];
    const on = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", on);
    try {
      const r = await dRig({ sink: false });
      await bindRef(r);
      const { out } = await deliver(r, { headers: {} });
      assert.ok(isRefusal(out));
      assert.equal(warn.mock.callCount(), 1);
      await new Promise((res) => setTimeout(res, 10));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", on);
      warn.mock.restore();
    }
  });

  // ADR 0023's emitter: the first line goes at once, the other 99 are held, and the window's end prints the newest
  // with dropped = held count - 1 = 98.
  it("100 forgeries in one second: one line at once, then one line with dropped=98 when the second ends", async () => {
    const warn = quiet();
    try {
      const r = await dRig({ sink: false });
      await bindRef(r);
      for (let i = 0; i < 100; i++) await deliver(r, { headers: {} });
      assert.equal(warn.mock.callCount(), 1);
      assert.doesNotMatch(lines(warn)[0] ?? "", /dropped=/);
      r.advance(999);
      assert.equal(warn.mock.callCount(), 1, "nothing before the window ends");
      r.advance(1);
      assert.equal(warn.mock.callCount(), 2);
      assert.match(lines(warn)[1] ?? "", / dropped=98$/);
      r.advance(5000);
      assert.equal(warn.mock.callCount(), 2, "the window's timer leaves nothing behind");
    } finally {
      warn.mock.restore();
    }
  });

  it("the audit-line map stays bounded across many routes and windows", async () => {
    const warn = quiet();
    try {
      const r = await dRig({ sink: false });
      await bindRef(r);
      const burst = async (tag: string) => {
        for (let i = 0; i < 300; i++) {
          const pattern = `a/${tag}${i}`;
          await deliver(r, { headers: {}, path: pattern, record: { pattern } });
        }
      };
      await burst("x");
      r.advance(1100);
      await burst("y");
      r.advance(1100);
      await burst("z");
      assert.ok(r.verifier.heldWindows() <= 300, `${r.verifier.heldWindows()} windows held`);
    } finally {
      warn.mock.restore();
    }
  });

  it("a sink that throws falls back to the console line and touches no delivery", async () => {
    const warn = quiet();
    try {
      const r = await dRig({
        audit: () => {
          throw new Error("sink down");
        },
      });
      await bindRef(r);
      const { out } = await deliver(r, { headers: {} });
      assert.ok(isRefusal(out));
      assert.equal(warn.mock.callCount(), 1);
      assert.match(lines(warn)[0] ?? "", /route=a\/b:v scheme=github reason=missing-header/);
    } finally {
      warn.mock.restore();
    }
  });

  it("a sink that rejects falls back to the console line, with no unhandled rejection", async () => {
    const warn = quiet();
    const unhandled: unknown[] = [];
    const on = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", on);
    try {
      const r = await dRig({
        audit: async () => {
          throw new Error("sink down");
        },
      });
      await bindRef(r);
      const { out } = await deliver(r, { headers: {} });
      assert.ok(isRefusal(out));
      await new Promise((res) => setTimeout(res, 10));
      assert.equal(warn.mock.callCount(), 1);
      assert.match(lines(warn)[0] ?? "", /reason=missing-header/);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", on);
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

  // U+009B starts a terminal control sequence, U+202E reorders text and U+2028 breaks a line.
  const HOSTILE = "a/\u{9b}2J\u{202e}\u{2028}%b";
  const ENCODED = "a/%C2%9B2J%E2%80%AE%E2%80%A8%25b:v";

  it("prints a stored route percent-encoded, in the line sent at once and in the held one", async () => {
    const warn = quiet();
    try {
      const r = await dRig({ sink: false });
      await bindRef(r);
      const hostile = { headers: {}, path: HOSTILE, record: { pattern: HOSTILE } };
      for (let i = 0; i < 3; i++) await deliver(r, hostile);
      r.advance(1000);
      const line = `restact: webhook delivery refused: route=${ENCODED} scheme=github reason=missing-header`;
      assert.deepEqual(lines(warn), [line, `${line} dropped=1`]);
    } finally {
      warn.mock.restore();
    }
  });

  it("prints the route of a stored verb percent-encoded", async () => {
    const r = pipeRig({ webhooks: { audit: undefined } });
    await putRef(r, {
      verifiers: listing(
        { route: ROUTE, owner: "alice" },
        { route: `${HOSTILE}:v`, owner: "alice" },
      ),
    });
    const d = await dep(r);
    assert.equal(d.status, 201, await d.clone().text());
    await patterned(r, HOSTILE);
    const warn = quiet();
    try {
      const path = `/${HOSTILE.split("/").map(encodeURIComponent).join("/")}:v`;
      const res = await send(r, { headers: {}, path });
      assert.equal(res.status, 403, await res.clone().text());
      assert.deepEqual(lines(warn), [
        `restact: webhook delivery refused: route=${ENCODED} scheme=github reason=missing-header`,
      ]);
    } finally {
      warn.mock.restore();
    }
  });

  it("gives the sink the route as stored, and prints it encoded when the sink fails", async () => {
    const warn = quiet();
    try {
      const got: string[] = [];
      const r = await dRig({
        audit: (a) => {
          got.push(a.route);
          throw new Error("sink down");
        },
      });
      await bindRef(r);
      await deliver(r, { headers: {}, path: HOSTILE, record: { pattern: HOSTILE } });
      assert.deepEqual(got, [`${HOSTILE}:v`]);
      assert.equal(warn.mock.callCount(), 1);
      assert.ok(lines(warn)[0]?.includes(`route=${ENCODED} `), lines(warn)[0]);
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
