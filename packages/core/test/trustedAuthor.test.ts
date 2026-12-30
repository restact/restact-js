// ADR 0052: with `trustedAuthor` set, a verb runs with a caller's authority only when that caller wrote it, or its owner did
// and the host trusts the owner.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adm } from "./admission.helpers.ts";
import { rig, seed } from "./dataPlane.helpers.ts";
import { deploy, listing, putCode, putPolicy, routeOf } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { who } from "./invoke.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { act, enc } from "./native.helpers.ts";
import { run } from "./object.helpers.ts";
import {
  type FRig,
  fRig,
  members,
  OPEN,
  type Step,
  trace,
  type VOpts,
  verbAt,
} from "./runsAsFrame.helpers.ts";
import { backendOf, MOUNTS } from "./secrets.helpers.ts";
import { envelope, fakeWasm, putWasmRaw, wasmRig } from "./wasm.helpers.ts";
import { dep, KEY, putRef } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";

const DETAIL =
  "a verb in this request would run with the authority of someone who did not save its code, and this server allows that only for authors its operator trusts";
const R = "a/b:v";
const SET: Step[] = [["set", "n", "x"]];
const HOST = "rest-act:plugin/host";
const COMPOSE = "rest-act:plugin/compose";
const OBJECT = "rest-act:plugin/object";

// The authors the host trusts, with every question it was asked.
const trust = (...names: (string | null)[]) => {
  const asked: (string | null)[] = [];
  return {
    asked,
    trustedAuthor: (sub: string | null) => {
      asked.push(sub);
      return names.includes(sub);
    },
  };
};
const world = async (over: Record<string, unknown>) => {
  const r = fRig(over);
  await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
  return r;
};
const refused = async (res: Response, r: FRig) => {
  const b = (await res.clone().json()) as { detail?: string };
  await assertProblem(res, 403, "forbidden");
  assert.ok(b.detail?.startsWith(DETAIL), String(b.detail));
  assert.equal(r.calls.length, 0, "nothing ran");
};
const shown = async (r: FRig, as: string | null, route = R) =>
  (await listing(r, as)).some((e) => routeOf(e) === route);
// alice's verb as her own full credential saves it.
const HERS: VOpts = { owner: "alice", codeBy: "alice" };

describe("trustedAuthor: option validation", () => {
  for (const v of ["yes", 5, {}, true, null, ["alice"]]) {
    it(`refuses ${JSON.stringify(v)} with a TypeError naming the option`, () => {
      assert.throws(
        () => rig({ trustedAuthor: v }),
        (e: unknown) =>
          e instanceof TypeError && /trustedAuthor must be a function/.test(e.message),
      );
    });
  }
  it("refuses the option without a configured principal provider", () => {
    assert.throws(
      () => rig({ configured: false, trustedAuthor: () => true }),
      (e: unknown) => e instanceof TypeError && /trustedAuthor needs/.test(e.message),
    );
  });
});

// Each row is one verb, one caller and the host's list. The listing must agree with the call for everybody but the owner.
const rows: {
  name: string;
  verb: VOpts;
  as: string | null;
  trusts: (string | null)[];
  runs: boolean;
}[] = [
  {
    name: "somebody else's verb, owner not trusted",
    verb: HERS,
    as: "bob",
    trusts: [],
    runs: false,
  },
  {
    name: "somebody else's verb, owner trusted",
    verb: HERS,
    as: "bob",
    trusts: ["alice"],
    runs: true,
  },
  {
    name: "only the caller is trusted, not the owner",
    verb: HERS,
    as: "bob",
    trusts: ["bob"],
    runs: false,
  },
  {
    name: "trusted owner, code saved by a trusted grantee",
    verb: { owner: "alice", codeBy: "carol", fullAuthority: true },
    as: "bob",
    trusts: ["alice", "carol"],
    runs: false,
  },
  {
    name: "trusted owner, code saved without full authority",
    verb: { ...HERS, fullAuthority: undefined },
    as: "bob",
    trusts: ["alice"],
    runs: false,
  },
  {
    name: "trusted owner, a full-authority mark that is not true",
    verb: { ...HERS, fullAuthority: "true" },
    as: "bob",
    trusts: ["alice"],
    runs: false,
  },
  {
    name: "trusted owner, no recorded writer",
    verb: { owner: "alice", codeBy: null },
    as: "bob",
    trusts: ["alice", null],
    runs: false,
  },
  { name: "the owner calls code she saved", verb: HERS, as: "alice", trusts: [], runs: true },
  {
    name: "the owner calls code she saved with a delegated credential",
    verb: { ...HERS, fullAuthority: undefined },
    as: "alice",
    trusts: [],
    runs: true,
  },
  { name: "an anonymous caller", verb: HERS, as: null, trusts: [], runs: true },
  {
    name: "a verb that runs as its owner",
    verb: { owner: "alice", runs: true },
    as: "bob",
    trusts: [],
    runs: true,
  },
  {
    name: "a verb with neither object nor compose",
    verb: { ...HERS, decl: { grants: { object: "deny", compose: "deny" } } },
    as: "bob",
    trusts: [],
    runs: true,
  },
  {
    name: "a verb without object that has compose",
    verb: { ...HERS, decl: { grants: { object: "deny" } } },
    as: "bob",
    trusts: [],
    runs: false,
  },
  {
    name: "a verb without compose that has object",
    verb: { ...HERS, decl: { grants: { compose: "deny" } } },
    as: "bob",
    trusts: [],
    runs: false,
  },
  {
    name: "no owner and no writer, null trusted",
    verb: { owner: null },
    as: "bob",
    trusts: [null],
    runs: true,
  },
  {
    name: "no owner and no writer, null not trusted",
    verb: { owner: null },
    as: "bob",
    trusts: ["alice"],
    runs: false,
  },
  {
    name: "no owner and a recorded writer, both trusted",
    verb: { owner: null, codeBy: "carol", fullAuthority: true },
    as: "bob",
    trusts: [null, "carol"],
    runs: false,
  },
];

describe("trustedAuthor: which verbs run", () => {
  for (const c of rows) {
    it(`${c.name}: ${c.runs ? "runs and is listed" : "refused and not listed"}`, async () => {
      const r = await world({ trustedAuthor: trust(...c.trusts).trustedAuthor });
      await verbAt(r, R, [["id"]], c.verb);
      const { res } = await run(r, R, c.as);
      if (c.runs) assert.equal(res.status, 200, await res.clone().text());
      else await refused(res, r);
      assert.equal(await shown(r, c.as), c.runs);
    });
  }

  it("control: unset, everybody's verb runs and is listed", async () => {
    const r = await world({});
    await verbAt(r, R, SET, { owner: "alice", codeBy: null });
    assert.equal((await run(r, R, "bob")).status, 200);
    assert.equal(await shown(r, "bob"), true);
  });

  it("an owner whose code somebody else saved is refused too, and still sees the verb", async () => {
    const r = await world({ trustedAuthor: trust("alice", "carol").trustedAuthor });
    await verbAt(r, R, SET, { owner: "alice", codeBy: "carol", fullAuthority: true });
    await refused((await run(r, R, "alice")).res, r);
    assert.equal(await shown(r, "alice"), true);
    assert.equal((await members(r))?.n, undefined);
  });

  for (const [name, f] of [
    ["a promise of true", () => Promise.resolve(true)],
    // Left unhandled, its rejection would end the process.
    ["a promise that rejects", () => Promise.reject(new Error("db down"))],
    ["1", () => 1],
    [
      "a throw",
      () => {
        throw new Error("boom");
      },
    ],
  ] as [string, () => unknown][]) {
    it(`${name} does not trust`, async (t) => {
      const loose: unknown[] = [];
      const on = (e: unknown) => loose.push(e);
      process.on("unhandledRejection", on);
      t.after(() => process.off("unhandledRejection", on));
      const r = await world({ trustedAuthor: f });
      await verbAt(r, R, SET, HERS);
      await refused((await run(r, R, "bob")).res, r);
      assert.equal(await shown(r, "bob"), false);
      await new Promise((ok) => setImmediate(ok));
      assert.deepEqual(loose, []);
    });
  }

  it("the execute check comes first, so a caller it refuses learns nothing", async () => {
    const l = trust();
    const r = await world({ trustedAuthor: l.trustedAuthor });
    await verbAt(r, R, SET, { ...HERS, execute: ["owner"] });
    const { res } = await run(r, R, "bob");
    assert.equal(
      ((await res.clone().json()) as { detail?: string }).detail?.includes("authority"),
      undefined,
    );
    await assertProblem(res, 403, "forbidden");
    assert.deepEqual(l.asked, []);
  });

  it("a verb deployed over HTTP runs for others once its owner is trusted, until somebody else saves it", async () => {
    const names = new Set<string | null>();
    const r = await world({ trustedAuthor: (s: string | null) => names.has(s) });
    const src = JSON.stringify(SET);
    const res = await deploy(r, "a/b:w", { as: "alice", src, query: "exec=public" });
    assert.equal(res.status, 201, await res.clone().text());
    await refused((await run(r, "a/b:w", "bob")).res, r);
    names.add("alice");
    assert.equal((await run(r, "a/b:w", "bob")).status, 200);
    const share = { write: ["owner", "sub:carol"], execute: ["public"] };
    assert.ok((await putPolicy(r, "/a/b:w", share)).ok);
    assert.ok((await putCode(r, "/a/b:w", { as: "carol", src })).ok);
    names.add("carol");
    r.calls.length = 0;
    await refused((await run(r, "a/b:w", "bob")).res, r);
    assert.ok((await putCode(r, "/a/b:w", { as: "alice", src })).ok);
    assert.equal((await run(r, "a/b:w", "bob")).status, 200);
  });
});

describe("trustedAuthor: what a deploy tells the author", () => {
  const src = JSON.stringify(SET);
  const REFUSED = "this verb runs with its caller's authority, and this server refuses that for";
  const OTHERS = `${REFUSED} signed-in callers other than you; deploy it without object and compose`;
  const OR_OWNER = `${OTHERS}, or with runs_as=owner`;
  const DELEGATED = `${REFUSED} signed-in callers other than you, because a delegated credential saved this code; save it again with a full one, or deploy it without object and compose`;
  const NO_OWNER = `${REFUSED} every signed-in caller, because it has no owner; deploy it without object and compose`;
  const EVERYONE = `${REFUSED} every signed-in caller, the verb's owner included, because its owner did not save this code; its owner must save it again`;
  const told = async (res: Response) => {
    const text = await res.text();
    assert.ok(res.ok, text);
    return (JSON.parse(text) as { warnings?: string[] }).warnings;
  };

  it("an author who is not trusted is told that others are refused, on a deploy and on a code write", async () => {
    const r = await world({ trustedAuthor: trust().trustedAuthor });
    const query = "exec=public";
    assert.deepEqual(await told(await deploy(r, "a/b:w", { as: "alice", src, query })), [OR_OWNER]);
    assert.deepEqual(await told(await putCode(r, "/a/b:w", { as: "alice", src })), [OR_OWNER]);
    assert.equal((await run(r, "a/b:w", "alice")).status, 200);
    r.calls.length = 0;
    await refused((await run(r, "a/b:w", "bob")).res, r);
  });

  it("an owner who saves with a delegated credential is told to save it with a full one", async () => {
    const r = await world({ trustedAuthor: trust("alice").trustedAuthor });
    const as = { sub: "alice", claims: { act: '{"sub":"svc"}' } };
    assert.deepEqual(await told(await deploy(r, "a/b:w", { as, src, query: "exec=public" })), [
      DELEGATED,
    ]);
    assert.deepEqual(await told(await putCode(r, "/a/b:w", { as, src })), [DELEGATED]);
    await refused((await run(r, "a/b:w", "bob")).res, r);
    assert.equal(await told(await putCode(r, "/a/b:w", { as: "alice", src })), undefined);
    assert.equal((await run(r, "a/b:w", "bob")).status, 200);
  });

  it("whoever saves a verb without an owner is told how to end the refusal", async () => {
    const r = await world({ trustedAuthor: trust(null, "carol").trustedAuthor });
    await verbAt(r, R, SET, { owner: null });
    const rec = await r.innerVerbs.get("a/b", "v");
    assert.ok(rec);
    const policy = { read: ["public"], execute: ["public"], write: ["sub:carol"] };
    await r.innerVerbs.put?.({ ...rec, policy }, rec.version);
    assert.deepEqual(await told(await putCode(r, "/a/b:v", { as: "carol", src })), [NO_OWNER]);
    await refused((await run(r, R, "bob")).res, r);
    const query = "object=deny&compose=deny";
    assert.equal(await told(await deploy(r, R, { as: "carol", src, query })), undefined);
    assert.equal((await run(r, R, "bob")).status, 200);
  });

  it("runs_as=owner is named only where the server offers it", async () => {
    const r = rig({ ...trust() });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
    assert.deepEqual(await told(await deploy(r, "a/b:w", { as: "alice" })), [OTHERS]);
  });

  it("a grantee who saves the owner's verb is told that everyone is refused", async () => {
    const r = await world({ trustedAuthor: trust("alice", "carol").trustedAuthor });
    assert.equal(await told(await deploy(r, "a/b:w", { as: "alice", src })), undefined);
    const share = { write: ["owner", "sub:carol"], execute: ["public"] };
    assert.ok((await putPolicy(r, "/a/b:w", share)).ok);
    assert.deepEqual(await told(await putCode(r, "/a/b:w", { as: "carol", src })), [EVERYONE]);
    assert.deepEqual(await told(await deploy(r, "a/b:w", { as: "carol", src })), [EVERYONE]);
    assert.equal(await told(await putCode(r, "/a/b:w", { as: "alice", src })), undefined);
  });

  for (const [name, names, query] of [
    ["a trusted author", ["alice"], ""],
    ["a verb with neither object nor compose", [], "object=deny&compose=deny"],
    ["a verb that runs as its owner", [], "runs_as=owner&exec=owner"],
  ] as const) {
    it(`${name} is told nothing`, async () => {
      const r = await world({ trustedAuthor: trust(...names).trustedAuthor });
      assert.equal(await told(await deploy(r, "a/b:w", { as: "alice", src, query })), undefined);
      assert.equal(await told(await putCode(r, "/a/b:w", { as: "alice", src })), undefined);
    });
  }

  it("control: unset, nobody is told anything", async () => {
    const r = await world({});
    assert.equal(await told(await deploy(r, "a/b:w", { as: "alice", src })), undefined);
  });
});

describe("trustedAuthor: every way a verb is reached", () => {
  it("a composed call is refused, and the calling verb goes on", async () => {
    const r = await world({ trustedAuthor: trust("carol").trustedAuthor });
    await verbAt(r, R, SET, HERS);
    await verbAt(r, "a/r:v", [["call", R]], { owner: "carol", codeBy: "carol" });
    const res = await run(r, "a/r:v", "bob");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.deepEqual(trace(res.out).codes, ["forbidden"]);
    assert.equal((await members(r))?.n, undefined);
  });

  it("below a verb that runs as its owner, that owner's authority is what is lent", async () => {
    const go = async (...names: string[]) => {
      const r = await world({ trustedAuthor: trust(...names).trustedAuthor });
      await verbAt(r, "a/c:v", [["id"]], { owner: "dave", codeBy: "dave" });
      await verbAt(r, "a/c:own", [["id"]], HERS);
      await verbAt(
        r,
        "a/r:v",
        [
          ["call", "a/c:v"],
          ["call", "a/c:own"],
        ],
        {
          runs: true,
          pins: { "a/c:v": "dave", "a/c:own": "alice" },
        },
      );
      const res = await run(r, "a/r:v", "bob");
      assert.equal(res.status, 200, JSON.stringify(res.out));
      return trace(res.out).codes;
    };
    assert.deepEqual(await go(), ["forbidden", "ok"]);
    assert.deepEqual(await go("dave"), ["ok", "ok"]);
  });

  it("a native verb runs, and what it composes is asked about", async () => {
    const l = trust();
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
    const r = await world({ trustedAuthor: l.trustedAuthor, nativeVerbs: [n] });
    await verbAt(r, R, SET, HERS);
    assert.equal((await run(r, "a/n:f", "bob")).status, 200);
    assert.equal(code, "forbidden");
    assert.deepEqual(l.asked, ["alice"]);
    assert.equal(await shown(r, "bob", "a/n:f"), true);
  });

  it("a refused accessor does not fall back to the stored data", async () => {
    const r = await world({
      trustedAuthor: trust().trustedAuthor,
      accessors: { implicitBinding: "allow" },
    });
    await verbAt(r, "a/b:get", [["id"]], { ...HERS, decl: { kind: "function" } });
    await refused(await r.call("GET", "/a/b", { as: "bob" }), r);
  });

  it("core.invoke is judged by the principal the host passes", async () => {
    const r = await world({ trustedAuthor: trust().trustedAuthor });
    await verbAt(r, R, SET, HERS);
    const out = await r.core.invoke(R, enc("x"), { principal: who("bob") });
    assert.equal((out as { status?: number }).status, 403);
    assert.equal((await r.core.invoke(R, enc("x"), { principal: who("alice") })).ok, true);
  });

  it("/mcp refuses the call and leaves the verb out of its list", async () => {
    const r = await world({ mcp: true, trustedAuthor: trust().trustedAuthor });
    await verbAt(r, R, SET, HERS);
    const tool = async (as: string, name: string, args: unknown) => {
      const res = await r.core.fetch(
        new Request(`http://localhost${BASE}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-as": as },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        {},
        null,
      );
      return res.text();
    };
    assert.doesNotMatch(await tool("bob", "list_verbs", {}), /a\/b/);
    assert.match(await tool("alice", "list_verbs", {}), /a\/b/);
    assert.match(await tool("bob", "call_action", { route: R }), /authors its operator trusts/);
    assert.equal(r.calls.length, 0);
  });

  it("shape names only the verbs its caller could run", async () => {
    const r = await world({ trustedAuthor: trust("carol").trustedAuthor });
    await verbAt(r, "a/b:hers", [["id"]], HERS);
    await verbAt(r, "a/b:carols", [["id"]], { owner: "carol", codeBy: "carol" });
    r.use((o) => o.shape?.());
    const verbs = async (as: string) =>
      ((await run(r, "a/b:carols", as)).out as { verbs: string[] }).verbs;
    assert.deepEqual(await verbs("bob"), ["carols"]);
    assert.deepEqual(await verbs("alice"), ["carols", "hers"]);
  });

  it("a webhook delivery runs as nobody, so it runs", async () => {
    const r = await world({
      trustedAuthor: trust().trustedAuthor,
      http: true,
      secrets: { mounts: MOUNTS, backend: backendOf() },
      webhooks: { ledger: recordingLedger({ durable: true }).ledger },
    });
    await putRef(r);
    const res = await dep(r, { src: JSON.stringify([["id"]]) });
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(((await res.json()) as { warnings?: string[] }).warnings, undefined);
    const deliver = (as: string | null, id: string, text: string) => {
      const body = enc(text);
      return r.call("POST", "/a/b:v", {
        as,
        body,
        headers: {
          "content-type": "application/octet-stream",
          ...signed("github", KEY, body, { t: Math.floor(Date.now() / 1000), id }),
        },
      });
    };
    const viewOf = async (res: Response) => {
      const text = await res.text();
      assert.equal(res.status, 200, text);
      return trace(JSON.parse(text)).view;
    };
    const nobody = await viewOf(await deliver(null, "msg_1", "{}"));
    assert.ok(nobody);
    // A signed-in sender's delivery runs as nobody as well. Another body, since the same one is a replay.
    assert.deepEqual(await viewOf(await deliver("bob", "msg_2", '{"n":2}')), nobody);
    assert.equal(r.calls.length, 2);
    assert.equal(await shown(r, "bob"), true);
  });
});

describe("trustedAuthor: where the check sits", () => {
  it("a chain that lent authority refuses keeps that answer", async () => {
    const r = await world({ trustedAuthor: trust().trustedAuthor });
    await verbAt(r, "a/c:v", [["id"]], { owner: "dave", codeBy: "dave" });
    await verbAt(r, "a/r:v", [["call", "a/c:v"]], { runs: true });
    const res = await run(r, "a/r:v", "bob");
    assert.deepEqual(trace(res.out).codes, ["unavailable"]);
  });

  it("a caller at the call limit is refused all the same, so a refusal takes no slot", async () => {
    const r = await world({
      trustedAuthor: trust("carol").trustedAuthor,
      admission: adm({ calls: 1 }),
    });
    await verbAt(r, R, SET, HERS);
    await verbAt(r, "a/b:slow", [["id"]], { owner: "carol", codeBy: "carol" });
    let entered = () => {};
    let release = () => {};
    const running = new Promise<void>((ok) => {
      entered = ok;
    });
    const gate = new Promise<void>((ok) => {
      release = ok;
    });
    r.use(async () => {
      entered();
      await gate;
    });
    const slow = r.call("POST", "/a/b:slow", { as: "bob", body: "x" });
    await running;
    try {
      const again = await r.call("POST", "/a/b:slow", { as: "bob", body: "x" });
      assert.equal(again.status, 429, "the premise: bob is at the limit");
      await assertProblem(
        await r.call("POST", "/a/b:v", { as: "bob", body: "x" }),
        403,
        "forbidden",
      );
    } finally {
      release();
      await slow;
    }
  });

  it("a stored answer is not replayed once the owner is no longer trusted", async () => {
    const names = new Set<string | null>(["alice"]);
    const led = recordingLedger();
    const r = await world({
      trustedAuthor: (s: string | null) => names.has(s),
      idempotency: { ledger: led.ledger },
    });
    await verbAt(r, R, [["id"]], HERS);
    const send = () =>
      r.call("POST", "/a/b:v", { as: "bob", body: "x", headers: { "idempotency-key": "k-1" } });
    assert.equal((await send()).status, 200);
    assert.equal((await send()).status, 200);
    assert.equal(r.calls.length, 1, "the premise: the second is a replay");
    const claims = led.claims.length;
    names.clear();
    await assertProblem(await send(), 403, "forbidden");
    assert.equal(led.claims.length, claims);
  });

  it("the refusal is cached as the execute refusal is", async () => {
    const r = await world({ trustedAuthor: trust().trustedAuthor });
    await verbAt(r, R, SET, HERS);
    await verbAt(r, "a/b:mine", SET, { ...HERS, execute: ["owner"] });
    const cache = async (route: string) =>
      (await run(r, route, "bob")).res.headers.get("cache-control");
    assert.ok(await cache("a/b:mine"));
    assert.equal(await cache(R), await cache("a/b:mine"));
  });

  it("an owner that is not a string is never trusted", async () => {
    const r = await world({ trustedAuthor: () => true });
    await verbAt(r, R, SET, { owner: 5, codeBy: 5, fullAuthority: true } as unknown as VOpts);
    await refused((await run(r, R, "bob")).res, r);
  });

  // The first read lets the verb have what the later one says it borrows nothing with.
  for (const [member, first, later] of [
    ["runsAs", undefined, "owner"],
    ["grants", undefined, { object: "deny", compose: "deny" }],
  ] as const) {
    it(`a record whose ${member} changes between two reads is judged by what the call runs on`, async () => {
      let asked = false;
      let reads = 0;
      const r = fRig(
        {
          trustedAuthor: () => {
            asked = true;
            return false;
          },
        },
        {
          verbs: (v) => ({
            ...v,
            get: async (p, n) => {
              const rec = await v.get(p, n);
              if (!rec) return rec;
              const declarations = Object.defineProperty(
                { ...(rec.declarations as object) },
                member,
                {
                  enumerable: true,
                  get: () => (reads++ === 0 || (member === "grants" && !asked) ? first : later),
                },
              );
              return { ...rec, declarations } as typeof rec;
            },
          }),
        },
      );
      await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
      await verbAt(r, R, SET, HERS);
      await refused((await run(r, R, "bob")).res, r);
      assert.ok(reads > 0, "the getter was read (the intercept fired)");
    });
  }
});

describe("trustedAuthor: components", () => {
  for (const [name, imports, runs] of [
    ["object", [HOST, OBJECT], false],
    ["compose", [HOST, COMPOSE], false],
    ["neither", [HOST], true],
  ] as const) {
    it(`one that imports ${name} ${runs ? "runs" : "is refused"} for somebody else`, async () => {
      const r = wasmRig({
        composes: true,
        wasm: fakeWasm(() => envelope()),
        trustedAuthor: trust().trustedAuthor,
      } as Parameters<typeof wasmRig>[0]);
      await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
      await putWasmRaw(r, R, { imports });
      const pol = await putPolicy(r, "/a/b:v", { execute: ["public"] });
      assert.ok(pol.ok, await pol.clone().text());
      const res = await r.call("POST", "/a/b:v", { as: "bob", body: "x" });
      assert.equal(res.status, runs ? 200 : 403, await res.clone().text());
      if (!runs) assert.match(await res.text(), /authors its operator trusts/);
      assert.equal(r.wasm.invokes.length, runs ? 1 : 0);
      assert.equal(
        (await listing(r, "bob")).some((e) => routeOf(e) === R),
        runs,
      );
    });
  }
});
