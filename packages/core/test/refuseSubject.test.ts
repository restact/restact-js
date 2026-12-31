// ADR 0051: `refuseSubject` stops a person in both places their authority is used: their own requests, and a verb that
// runs as them when somebody else calls it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SignJWT } from "jose";
import { bearerProvider } from "../src/bearer.ts";
import { startDeadline } from "../src/deadline.ts";
import { askRefused } from "../src/refuseSubject.ts";
import { rig, seed, varyHas } from "./dataPlane.helpers.ts";
import { assertProblem, BASE, DISCOVERY, get, makeCore } from "./helpers.ts";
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
import { backendOf, kept, secret, secretRig } from "./secrets.helpers.ts";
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
    assert.equal(res.headers.get("www-authenticate"), 'Bearer realm="restact"');
    assert.ok(varyHas(res, "authorization"), "the answer varies on the identity field");
    await assertProblem(res, 401, "unauthorized");
    assert.equal((await r.call("GET", "/pub", { as: "bob" })).status, 200);
    assert.deepEqual(l.asked, ["alice", "bob"]);
  });

  it("answers a refused person 401 at /secrets for every method, and the backend is not called", async () => {
    const l = list();
    const r = secretRig({ refuseSubject: l.refuseSubject });
    const version = await kept(r);
    l.names.add("alice");
    const ops = r.b.ops.length;
    for (const [method, body] of [["GET"], ["PUT", { value: "new" }], ["DELETE"]] as const) {
      await assertProblem(await secret(r, method, "alice", body), 401, "unauthorized");
    }
    await assertProblem(
      await r.call("GET", "/secrets", { as: "alice", root: true }),
      401,
      "unauthorized",
    );
    assert.equal(r.b.ops.length, ops);
    l.names.delete("alice");
    const res = await secret(r, "GET", "alice");
    assert.equal(((await res.json()) as { version: string }).version, version);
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

  it("a sign-in with no usable answer says that nothing of the verb ran", async () => {
    const r = await world({ refuseSubject: () => undefined });
    await verbAt(r, R, SET);
    const { res } = await run(r, R, "bob");
    assert.ok(res.headers.get("retry-after"));
    const b = (await res.clone().json()) as { detail?: string };
    assert.match(String(b.detail), /nothing ran/);
    await assertProblem(res, 503, "unavailable");
    assert.equal(r.calls.length, 0);
  });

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

  it("no answer before the request's deadline is 503, and the host is told", async (t) => {
    const lines: string[] = [];
    t.mock.method(console, "warn", (s: string) => lines.push(s));
    const r = rig({ requestTimeoutMs: 50, refuseSubject: () => new Promise(() => {}) });
    await assertProblem(await r.call("GET", "/x", { as: "alice" }), 503, "unavailable");
    assert.equal(lines.filter((x) => x.includes("refuseSubject")).length, 1);
  });

  it("is not asked, and nobody is blamed, once the deadline has passed", async () => {
    const lines: string[] = [];
    let asked = 0;
    const ask = askRefused(
      () => {
        asked++;
        return false;
      },
      (s) => lines.push(s),
    );
    const { dl, done } = startDeadline(0);
    try {
      assert.equal(await ask("alice", dl), "unknown");
    } finally {
      done();
    }
    assert.equal(asked, 0);
    assert.deepEqual(lines, []);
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

describe("refuseSubject: the challenge of a refused sign-in", () => {
  const secret = new Uint8Array(32).fill(7);
  const opts = { issuer: "i", audience: "a", algorithms: ["HS256"], key: secret };
  const ask = async (token: string) => {
    const core = makeCore({ principal: bearerProvider(opts), refuseSubject: () => true });
    const headers = { authorization: `Bearer ${token}` };
    const res = await core.fetch(get(DISCOVERY, "localhost", { headers }), {}, null);
    return {
      status: res.status,
      challenge: res.headers.get("www-authenticate"),
      vary: res.headers.get("vary"),
      body: await res.text(),
    };
  };

  it("bearerProvider: a refused person's token is answered as one that does not verify", async () => {
    const good = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("i")
      .setAudience("a")
      .setSubject("alice")
      .setExpirationTime("5m")
      .sign(secret);
    const refused = await ask(good);
    assert.equal(refused.status, 401);
    assert.equal(refused.challenge, 'Bearer error="invalid_token"');
    assert.deepEqual(refused, await ask("garbage"));
  });

  for (const v of ["", 5, null, "a\nb"]) {
    it(`a provider's invalidChallenge ${JSON.stringify(v)} throws at construction`, () => {
      const principal = { ...bearerProvider(opts), invalidChallenge: v } as never;
      assert.throws(
        () => makeCore({ principal }),
        (e: unknown) => e instanceof TypeError && /invalidChallenge/.test(e.message),
      );
    });
  }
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

  // Her verb below the switch carries no opt-in and runs with the authority she lent.
  for (const kind of ["script", "native"] as const) {
    it(`a ${kind} verb below it does not start once its owner is refused`, async () => {
      const l = list();
      let ran = false;
      const n = act("a/n:h", async () => {
        ran = true;
        return enc("ran");
      });
      const r = await world({
        nativeVerbs: [n],
        refuseSubject: (s: string) => {
          const no = l.refuseSubject(s);
          // Refused right after her outer verb was let go on.
          if (s === "alice") l.names.add("alice");
          return no;
        },
      });
      await verbAt(r, "a/b:h", SET, { codeBy: "alice" });
      await verbAt(r, R, [["call", kind === "native" ? "a/n:h" : "a/b:h"]], { runs: true });
      const res = await run(r, R, "bob");
      assert.equal(res.status, 200, JSON.stringify(res.out));
      assert.deepEqual(trace(res.out).codes, ["unavailable"]);
      assert.deepEqual(l.asked, ["bob", "alice", "alice"]);
      assert.equal(ran, false);
      assert.equal((await members(r))?.n, undefined);
    });
  }

  it("a verb of hers that runs as its owner does not run below another owner's", async () => {
    const l = list("alice");
    const r = await world({ refuseSubject: l.refuseSubject });
    await verbAt(r, R, SET, { runs: true });
    await verbAt(r, "a/r:v", [["call", R]], { owner: "carol", runs: true });
    const res = await run(r, "a/r:v", "bob");
    assert.deepEqual(trace(res.out).codes, ["unavailable"]);
    assert.deepEqual(l.asked, ["bob", "carol", "alice"]);
    assert.equal((await members(r))?.n, undefined);
  });

  it("a verb of another owner's that hers may call does not start on her authority either", async () => {
    const l = list();
    const r = await world({
      refuseSubject: (s: string) => {
        const no = l.refuseSubject(s);
        if (s === "alice") l.names.add("alice");
        return no;
      },
    });
    await verbAt(r, "a/b:h", SET, { owner: "carol", codeBy: "carol" });
    await verbAt(r, R, [["call", "a/b:h"]], { runs: true, pins: { "a/b:h": "carol" } });
    const res = await run(r, R, "bob");
    assert.deepEqual(trace(res.out).codes, ["unavailable"]);
    assert.deepEqual(l.asked, ["bob", "alice", "alice"]);
    assert.equal((await members(r))?.n, undefined);
  });

  it("no answer about the owner before the deadline is 503 and nothing runs", async (t) => {
    const lines: string[] = [];
    t.mock.method(console, "warn", (s: string) => lines.push(s));
    const r = await world({
      requestTimeoutMs: 80,
      refuseSubject: (s: string) => (s === "alice" ? new Promise(() => {}) : false),
    });
    await verbAt(r, R, SET, { runs: true });
    const res = await run(r, R, "bob");
    assert.equal(res.status, 503);
    assert.equal(r.calls.length, 0);
    assert.equal(lines.filter((x) => x.includes("refuseSubject")).length, 1);
  });

  it("a stored answer is not replayed while the owner is refused, and no key is claimed", async () => {
    const l = list();
    const led = recordingLedger({ durable: true });
    const r = await world({ refuseSubject: l.refuseSubject, idempotency: { ledger: led.ledger } });
    await verbAt(r, R, SET, { runs: true });
    const send = () =>
      r.call("POST", `/${R}`, { as: "bob", headers: { "idempotency-key": '"k1"' } });
    assert.equal((await send()).status, 200);
    const claims = led.claims.length;
    r.calls.length = 0;
    l.names.add("alice");
    await stopped(await send(), r);
    assert.equal(led.claims.length, claims);
    l.names.delete("alice");
    assert.equal((await send()).status, 200);
    assert.equal(r.calls.length, 0, "the first answer is replayed");
  });

  it("a call through /mcp does not run it", async () => {
    const l = list("alice");
    const r = await world({ mcp: true, refuseSubject: l.refuseSubject });
    await verbAt(r, R, SET, { runs: true });
    const res = await r.core.fetch(
      new Request(`http://localhost${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "bob" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "call_action", arguments: { route: R } },
        }),
      }),
      {},
      null,
    );
    const { result } = (await res.json()) as {
      result: { isError?: boolean; structuredContent?: { restact_code?: string } };
    };
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.restact_code, "unavailable");
    assert.equal(r.calls.length, 0);
  });

  // The calling verb has less time than the request, so the request ends before its deadline in both rows.
  for (const [name, remainingMs, told] of [
    ["a question the end of the request cut off is not blamed on the function", 5000, 0],
    ["no answer in the time the calling verb had left is told to the host", 50, 1],
  ] as const) {
    it(name, async (t) => {
      const lines: string[] = [];
      t.mock.method(console, "warn", (s: string) => lines.push(s));
      let asked = false;
      const r = await world({
        refuseSubject: (s: string) => {
          if (s !== "alice") return false;
          asked = true;
          return new Promise((ok) => setTimeout(() => ok(false), 200));
        },
      });
      await verbAt(r, R, SET, { runs: true });
      await verbAt(r, "a/r:v", [["call", R]], { owner: "carol" });
      r.use((_o, c) => {
        const { compose } = c.opts.imports as {
          compose: { invoke(r: string, i: Uint8Array, o: object): Promise<unknown> };
        };
        void Promise.resolve(compose.invoke(R, enc(""), { remainingMs })).catch(() => {});
        return new Promise((ok) => setTimeout(() => ok("done"), 100));
      });
      assert.equal((await run(r, "a/r:v", "bob")).status, 200);
      await new Promise((ok) => setTimeout(ok, 150));
      assert.equal(asked, true);
      assert.equal(lines.filter((x) => x.includes("refuseSubject")).length, told);
    });
  }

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
      secrets: { backend: backendOf() },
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
