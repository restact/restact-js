// ADR 0051: `refuseSubject` stops a person in both places their authority is used: their own requests, and a verb that
// runs as them when somebody else calls it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rig, seed } from "./dataPlane.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { who } from "./invoke.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { act, enc } from "./native.helpers.ts";
import { run } from "./object.helpers.ts";
import {
  type FRig,
  fRig,
  members,
  OWNER_WRITE,
  type Step,
  trace,
  verbAt,
} from "./runsAsFrame.helpers.ts";
import { backendOf, MOUNTS } from "./secrets.helpers.ts";
import { dep, KEY, putRef } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";

const DETAIL =
  "a verb in this request runs as its owner, and this server runs nothing as that owner now";
const R = "a/b:v";
const SET: Step[] = [["set", "n", "x"]];

// A refusal list the test changes while the core runs, with every question it was asked.
const list = (...names: string[]) => {
  const names_ = new Set(names);
  const asked: string[] = [];
  return {
    names: names_,
    asked,
    refuseSubject: (sub: string) => {
      asked.push(sub);
      return names_.has(sub);
    },
  };
};
const bad: [string, () => unknown][] = [
  [
    "a throw",
    () => {
      throw new Error("boom");
    },
  ],
  ["a rejection", () => Promise.reject(new Error("boom"))],
  ["undefined", () => undefined],
  ['"false"', () => "false"],
  ["a promise of 0", async () => 0],
];

const world = async (over: Record<string, unknown>) => {
  const r = fRig(over);
  await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
  return r;
};
const stopped = async (res: Response, r: FRig) => {
  const b = (await res.clone().json()) as { detail?: string };
  await assertProblem(res, 503, "unavailable");
  assert.ok(b.detail?.startsWith(DETAIL), b.detail);
  assert.equal(r.calls.length, 0, "nothing ran");
};

describe("refuseSubject: option validation", () => {
  for (const v of ["yes", 5, {}, true, null, []]) {
    it(`refuses ${JSON.stringify(v)} with a TypeError naming the option`, () => {
      assert.throws(
        () => rig({ refuseSubject: v }),
        (e: unknown) =>
          e instanceof TypeError && /refuseSubject must be a function/.test(e.message),
      );
    });
  }
  it("refuses the option without a configured principal provider", () => {
    assert.throws(
      () => rig({ configured: false, refuseSubject: () => false }),
      (e: unknown) => e instanceof TypeError && /refuseSubject needs/.test(e.message),
    );
  });
});

describe("refuseSubject: a request", () => {
  it("answers a refused person 401 with a challenge, on a public read too, and admits the others", async () => {
    const l = list("alice");
    const r = rig({ refuseSubject: l.refuseSubject });
    await seed(r.inner, "/pub", { policy: { read: ["public"] }, members: { n: 1 } });
    const res = await r.call("GET", "/pub", { as: "alice" });
    assert.ok(res.headers.get("www-authenticate"));
    await assertProblem(res, 401, "unauthorized");
    assert.equal((await r.call("GET", "/pub", { as: "bob" })).status, 200);
    assert.deepEqual(l.asked, ["alice", "bob"]);
  });

  it("does not ask about an anonymous caller", async () => {
    const l = list();
    const r = rig({ refuseSubject: l.refuseSubject });
    await seed(r.inner, "/pub", { policy: { read: ["public"] }, members: { n: 1 } });
    assert.equal((await r.call("GET", "/pub")).status, 200);
    assert.deepEqual(l.asked, []);
  });

  it("asks again on each request, so a change holds from the next one", async () => {
    const l = list();
    const r = rig({ refuseSubject: async (s: string) => l.refuseSubject(s) });
    assert.equal((await r.call("PUT", "/x", { as: "alice", body: {} })).status, 201);
    l.names.add("alice");
    await assertProblem(await r.call("GET", "/x", { as: "alice" }), 401, "unauthorized");
    l.names.delete("alice");
    assert.equal((await r.call("GET", "/x", { as: "alice" })).status, 200);
  });

  for (const [name, f] of bad) {
    it(`${name} is 503, never a pass`, async () => {
      const r = rig({ refuseSubject: f });
      await assertProblem(await r.call("PUT", "/x", { as: "alice", body: {} }), 503, "unavailable");
      assert.equal(await r.inner.getObject("/x"), undefined);
    });
  }

  it("tells the host, without the error's text", async (t) => {
    const lines: string[] = [];
    t.mock.method(console, "warn", (s: string) => lines.push(s));
    const r = rig({
      refuseSubject: () => {
        throw new Error("from the backend");
      },
    });
    await r.call("GET", "/x", { as: "alice" });
    assert.equal(lines.length, 1);
    assert.match(lines[0] as string, /^restact: refuseSubject gave no usable answer/);
    assert.doesNotMatch(lines[0] as string, /from the backend|alice/);
  });

  it("no answer before the request's deadline is 503", async () => {
    const r = rig({ requestTimeoutMs: 50, refuseSubject: () => new Promise(() => {}) });
    await assertProblem(await r.call("GET", "/x", { as: "alice" }), 503, "unavailable");
  });

  it("covers a call through /mcp", async () => {
    const l = list("alice");
    const r = rig({ mcp: true, refuseSubject: l.refuseSubject });
    const res = await r.core.fetch(
      new Request(`http://localhost${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_verbs", arguments: {} },
        }),
      }),
      {},
      null,
    );
    assert.equal(res.status, 401, await res.clone().text());
  });
});

describe("refuseSubject: a verb that runs as its owner", () => {
  it("does not run for anybody while its owner is refused, and runs again after", async () => {
    const l = list("alice");
    const r = await world({ refuseSubject: l.refuseSubject });
    await verbAt(r, R, SET, { runs: true });
    await stopped((await run(r, R, "bob")).res, r);
    await stopped((await run(r, R, null)).res, r);
    assert.deepEqual(l.asked, ["bob", "alice", "alice"]);
    assert.equal((await members(r))?.n, undefined);
    l.names.delete("alice");
    assert.equal((await run(r, R, "bob")).status, 200);
    assert.equal((await members(r))?.n, "x");
  });

  it("control: her verb that runs as its caller still runs, and she is not asked about", async () => {
    const l = list("alice");
    const r = await world({ refuseSubject: l.refuseSubject });
    await verbAt(r, R, [["id"]]);
    assert.equal((await run(r, R, "bob")).status, 200);
    assert.deepEqual(l.asked, ["bob"]);
  });

  it("the execute check comes first, so a caller it refuses learns nothing", async () => {
    const l = list("alice");
    const r = await world({ refuseSubject: l.refuseSubject });
    await verbAt(r, R, SET, { runs: true, execute: ["owner"] });
    await assertProblem((await run(r, R, "bob")).res, 403, "forbidden");
    assert.deepEqual(l.asked, ["bob"]);
  });

  for (const [name, f] of bad) {
    it(`${name} about the owner is 503 and nothing runs`, async () => {
      const r = await world({ refuseSubject: (s: string) => (s === "alice" ? f() : false) });
      await verbAt(r, R, SET, { runs: true });
      await stopped((await run(r, R, "bob")).res, r);
    });
  }

  it("a composed call gets unavailable, and the calling verb goes on", async () => {
    const l = list("alice");
    const r = await world({ refuseSubject: l.refuseSubject });
    await verbAt(r, R, SET, { runs: true });
    await verbAt(r, "a/r:v", [["call", R]], { owner: "carol" });
    const res = await run(r, "a/r:v", "bob");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.deepEqual(trace(res.out).codes, ["unavailable"]);
    assert.equal((await members(r))?.n, undefined);
  });

  it("a native verb that composes it gets the refusal", async () => {
    const l = list("alice");
    let code: unknown;
    const n = act(
      "a/n:f",
      async (c: { compose(r: string, i: Uint8Array): Promise<Uint8Array> }) => {
        try {
          return await c.compose(R, enc(""));
        } catch (e) {
          code = (e as { code?: unknown }).code;
          return enc("caught");
        }
      },
      { calls: [{ route: R, kind: "action" }] },
    );
    const r = await world({ refuseSubject: l.refuseSubject, nativeVerbs: [n] });
    await verbAt(r, R, SET, { runs: true });
    assert.equal((await run(r, "a/n:f", "bob")).status, 200);
    assert.equal(code, "unavailable");
    assert.equal(r.calls.length, 0);
  });

  it("an accessor does not run, and the plain object does not answer in its place", async () => {
    const l = list("alice");
    const r = await world({
      refuseSubject: l.refuseSubject,
      accessors: { implicitBinding: "allow" },
    });
    await verbAt(r, "a/b:get", [["id"]], { runs: true, decl: { kind: "function" } });
    await stopped(await r.call("GET", "/a/b", { as: "bob" }), r);
  });

  it("the principal a host passes to core.invoke is not asked about", async () => {
    const l = list("bob");
    const r = await world({ refuseSubject: l.refuseSubject });
    await verbAt(r, R, SET, { runs: true });
    const out = await r.core.invoke(R, enc("x"), { principal: who("bob") });
    assert.equal(out.ok, true);
    assert.deepEqual(l.asked, ["alice"]);
  });

  it("core.invoke is stopped too", async () => {
    const l = list("alice");
    const r = await world({ refuseSubject: l.refuseSubject });
    await verbAt(r, R, SET, { runs: true });
    const out = await r.core.invoke(R, enc("x"), { principal: who("bob") });
    assert.equal(out.ok, false);
    assert.equal((out as { status: number }).status, 503);
    assert.equal(r.calls.length, 0);
  });
});

describe("refuseSubject: a webhook delivery", () => {
  const BODY = enc("{}");
  const hookWorld = async (l: ReturnType<typeof list>, runs: "owner" | "caller") => {
    const rec = recordingLedger({ durable: true });
    const r = await world({
      refuseSubject: l.refuseSubject,
      http: true,
      secrets: { mounts: MOUNTS, backend: backendOf() },
      webhooks: { ledger: rec.ledger },
    });
    await putRef(r);
    const res = await dep(r, { over: { runs_as: runs }, src: JSON.stringify([["id"]]) });
    assert.equal(res.status, 201, await res.clone().text());
    l.names.add("alice");
    l.asked.length = 0;
    const deliver = (key = KEY) =>
      r.call("POST", "/a/b:v", {
        as: null,
        body: BODY,
        headers: {
          "content-type": "application/octet-stream",
          ...signed("github", key, BODY, { t: Math.floor(Date.now() / 1000), id: "msg_1" }),
        },
      });
    return { r, rec, deliver };
  };

  it("claims nothing while the owner is refused, so the sender's retry runs after", async () => {
    const l = list();
    const { r, rec, deliver } = await hookWorld(l, "owner");
    await stopped(await deliver(), r);
    assert.equal(rec.claims.length, 0);
    l.names.delete("alice");
    const res = await deliver();
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.calls.length, 1);
  });

  it("a delivery with a bad signature gets the signature's refusal, and the owner is not asked about", async () => {
    const l = list();
    const { r, deliver } = await hookWorld(l, "owner");
    const other = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;
    const res = await deliver(other);
    assert.ok([401, 403].includes(res.status), String(res.status));
    assert.deepEqual(l.asked, []);
    assert.equal(r.calls.length, 0);
  });

  it("control: a delivery to her verb that runs as its caller still runs", async () => {
    const l = list();
    const { r, deliver } = await hookWorld(l, "caller");
    assert.equal((await deliver()).status, 200);
    assert.equal(r.calls.length, 1);
  });
});
