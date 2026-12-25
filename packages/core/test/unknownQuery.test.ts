// A query parameter on a verb's own route (draft, "Verb invocation (the bare verb)", "Query parameters"): any name but a
// function's `input` is 400 and the verb does not run. What depends on the verb is told only to a caller who may run it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCore, memoryStore } from "../src/index.ts";
import { adm, arig, okVerb, send as sendBody, spyBody, until } from "./admission.helpers.ts";
import { type CallInit, type Rig, rig, snapshot } from "./dataPlane.helpers.ts";
import { assertProblem, BASE, fakeProvider, stubRunner } from "./helpers.ts";
import { hput, httpRig } from "./http.helpers.ts";
import { input, put, putFn, putFnPublic } from "./invoke.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { act, enc, fn, nrig } from "./native.helpers.ts";
import { PLAIN, RESERVED, refused, same } from "./unknownQuery.helpers.ts";
import { send as deliver, PATH as HOOK, pipeRig, ready } from "./webhookPipeline.helpers.ts";

type Kind = {
  name: string;
  method: "GET" | "HEAD" | "POST";
  path: string;
  tag: string;
  make: () => Promise<{ r: Rig; ran: () => number }>;
};
async function script(deploy: (r: Rig) => Promise<unknown>) {
  const r = rig();
  await deploy(r);
  return { r, ran: () => r.stub.calls.length };
}
async function http(kind: "function" | "action") {
  const r = httpRig();
  await hput(r, "a/b:v", [["out", "ok"]], "", kind);
  return { r: r as unknown as Rig, ran: () => r.runner.calls.length };
}
async function native() {
  let n = 0;
  const ok = () => {
    n++;
    return enc("ok");
  };
  return { r: nrig([fn("d/n:look", ok), act("d/n:feed", ok)]), ran: () => n };
}
const KINDS: Kind[] = [
  {
    name: "a function",
    method: "GET",
    path: "/a/b:v",
    tag: ":v",
    make: () => script((r) => putFn(r, "a/b:v")),
  },
  {
    name: "a function, HEAD",
    method: "HEAD",
    path: "/a/b:v",
    tag: ":v",
    make: () => script((r) => putFn(r, "a/b:v")),
  },
  {
    name: "an action",
    method: "POST",
    path: "/a/b:v",
    tag: ":v",
    make: () => script((r) => put(r, "a/b:v")),
  },
  {
    name: "an inherited function",
    method: "GET",
    path: "/a/7:v",
    tag: ":v",
    make: () => script((r) => putFn(r, "a/{id}:v")),
  },
  {
    name: "an inherited action",
    method: "POST",
    path: "/a/7:v",
    tag: ":v",
    make: () => script((r) => put(r, "a/{id}:v")),
  },
  {
    name: "an HTTP function",
    method: "GET",
    path: "/a/b:v",
    tag: ":v",
    make: () => http("function"),
  },
  { name: "an HTTP action", method: "POST", path: "/a/b:v", tag: ":v", make: () => http("action") },
  { name: "a native function", method: "GET", path: "/d/n:look", tag: ":look", make: native },
  { name: "a native action", method: "POST", path: "/d/n:feed", tag: ":feed", make: native },
];
const init = (method: string, as: string | null = "alice"): CallInit => ({
  as,
  ...(method === "POST" ? { body: "b" } : {}),
});

describe("a name the verb does not take is 400, and the verb does not run", () => {
  for (const k of KINDS) {
    it(k.name, async () => {
      const { r, ran } = await k.make();
      const names = [...PLAIN, ...RESERVED];
      if (k.method === "POST") names.push(["input=SENT", "input"], ["input", "input"]);
      else names.push(["input=a&x=SENT", "x"]);
      for (const [q, name] of names) {
        const res = await r.call(k.method, `${k.path}?${q}`, init(k.method));
        assert.equal(res.status, 400, q);
        assert.equal(ran(), 0, q);
        if (k.method === "HEAD") assert.equal(await res.text(), "");
        else await refused(res, name, k.tag);
        if (k.method !== "POST") assert.equal(res.headers.get("cache-control"), "private", q);
      }
      // A query with no parameter in it is no parameter.
      for (const q of ["", "?", "?&"])
        assert.equal((await r.call(k.method, k.path + q, init(k.method))).status, 200, q);
      assert.equal(ran(), 3);
    });
  }

  it("a function's input still arrives, however its name is encoded", async () => {
    const r = rig();
    await putFn(r, "a/b:v");
    for (const q of ["input=one", "%69nput=one", "&input=one&"])
      assert.equal((await r.call("GET", `/a/b:v?${q}`, { as: "alice" })).status, 200, q);
    assert.deepEqual(
      r.stub.calls.map((_, i) => input(r, i)),
      ["one", "one", "one"],
    );
  });

  it("a long name is cut at 64 characters", async () => {
    const r = rig();
    await putFn(r, "a/b:v");
    for (const lead of ["n", "_"]) {
      const res = await r.call("GET", `/a/b:v?${lead}${"é".repeat(500)}=1`, { as: "alice" });
      await refused(res, lead + "é".repeat(63), ":v");
    }
  });

  it("the body is not read", async () => {
    const r = arig({ hold: false });
    await okVerb(r);
    for (const q of ["x=1", "input=1", "_x=1"]) {
      const b = spyBody([enc("body")]);
      assert.equal((await sendBody(r, `k:v?${q}`, b.body)).status, 400, q);
      assert.equal(b.pulls, 0, q);
    }
    const b = spyBody([enc("body")]);
    assert.equal((await sendBody(r, "k:v", b.body)).status, 200);
    assert.ok(b.pulls > 0, "control: the call reads its body");
  });
});

describe("a caller who may not make the request gets the answer it gets without the parameter", () => {
  // [what, method, path, caller, status]
  const cases: [string, "GET" | "POST", string, string | null, number][] = [
    ["a function another caller may not execute", "GET", "/a/b:look", "bob", 403],
    ["an action another caller may not execute", "POST", "/a/b:feed", "bob", 403],
    ["a function, anonymous", "GET", "/a/b:look", null, 401],
    ["an action, anonymous", "POST", "/a/b:feed", null, 401],
    ["an absent verb, GET", "GET", "/a/b:none", "alice", 404],
    ["an absent verb, POST", "POST", "/a/b:none", "alice", 404],
    ["GET on an action", "GET", "/a/b:feed", "alice", 405],
    ["POST on a function", "POST", "/a/b:look", "alice", 405],
  ];
  for (const [what, method, path, as, status] of cases) {
    it(`${what}: ${status}`, async () => {
      const r = rig();
      await putFn(r, "a/b:look");
      await put(r, "a/b:feed");
      for (const q of [...PLAIN.map(([p]) => p), "input=SENT"]) {
        const plain = await r.call(method, path, init(method, as));
        await same(await r.call(method, `${path}?${q}`, init(method, as)), plain, status, q);
      }
      assert.equal(r.stub.calls.length, 0);
    });
  }

  it("a caller over its admission share: 429", async () => {
    const r = arig({ admission: adm({ calls: 1 }) });
    await okVerb(r);
    const first = r.call("POST", "/k:v", init("POST"));
    await until(() => r.stub.h.entered === 1, "the first call to reach the runner");
    try {
      for (const q of ["x=1", "input=1"]) {
        const plain = await r.call("POST", "/k:v", init("POST"));
        await same(await r.call("POST", `/k:v?${q}`, init("POST")), plain, 429, q);
      }
    } finally {
      r.stub.h.release();
    }
    assert.equal((await first).status, 200);
    // The refusal gives the share back.
    for (let i = 0; i < 3; i++)
      await refused(await r.call("POST", "/k:v?x=1", init("POST")), "x", ":v");
    assert.equal((await r.call("POST", "/k:v", init("POST"))).status, 200);
  });

  it("the other methods stay 405, or 404 where no verb is, and OPTIONS reads no query", async () => {
    const r = rig();
    await putFn(r, "a/b:look");
    for (const [method, status] of [
      ["PUT", 405],
      ["PATCH", 405],
      ["DELETE", 405],
      ["OPTIONS", 204],
    ] as const)
      for (const [q] of [...PLAIN, ...RESERVED]) {
        for (const [path, want] of [
          ["/a/b:look", status],
          ["/a/b:none", 404],
        ] as const) {
          const plain = await r.call(method, path, { as: "alice" });
          await same(await r.call(method, `${path}?${q}`, { as: "alice" }), plain, want, q);
        }
      }
  });
});

describe("access_token and an undefined _ name are refused from the request alone", () => {
  it("one answer for every caller, whatever is at the route, and the verb store is not read", async () => {
    const r = rig();
    await putFn(r, "a/b:look");
    await putFnPublic(r, "a/b:open");
    const before = r.verbs.calls.length;
    for (const [q, name] of RESERVED) {
      const seen = [];
      for (const path of ["/a/b:look", "/a/b:open", "/a/b:none"])
        for (const as of ["alice", "bob", null]) {
          const res = await r.call("GET", `${path}?${q}`, { as });
          const s = await snapshot(res);
          seen.push({ ...s, body: s.body.replace(/:(look|open|none)/, ":v") });
        }
      for (const s of seen) assert.deepEqual(s, seen[0], q);
      await refused(await r.call("GET", `/a/b:look?${q}`, { as: "alice" }), name, ":look");
    }
    assert.equal(r.verbs.calls.length, before);
  });

  it("a credential that fails is 401 first", async () => {
    const m = memoryStore();
    const provider = fakeProvider(() => ({ refuse: "unauthorized" }));
    const core = createCore({
      basePath: BASE,
      runner: Object.assign(stubRunner(), { preempts: true }),
      etagKey: "k".repeat(32),
      objects: m.objects,
      verbs: m.verbs,
      principal: provider,
    });
    for (const path of ["/act/a/b:v?access_token=SENT", "/act/a/b?_x=SENT"])
      await assertProblem(
        await core.fetch(new Request(`http://localhost${BASE}${path}`), {}, BASE + path),
        401,
        "unauthorized",
      );
  });
});

describe("Idempotency-Key", () => {
  const key = { "idempotency-key": "k-1" };
  it("a refused request claims no key, and a repeat with a parameter is refused, not replayed", async () => {
    const led = recordingLedger();
    const r = rig({ idempotency: { ledger: led.ledger } });
    await put(r, "a/b:v");
    const send = (q: string) =>
      r.call("POST", `/a/b:v${q}`, { as: "alice", body: "b", headers: key });
    await refused(await send("?x=1"), "x", ":v");
    assert.equal(led.claims.length, 0);
    assert.equal((await send("")).status, 200);
    assert.equal(r.stub.calls.length, 1);
    for (const q of ["x", "input", "_x"]) await refused(await send(`?${q}=1`), q, ":v");
    assert.equal(led.claims.length, 1);
    assert.equal((await send("")).status, 200);
    assert.equal(r.stub.calls.length, 1, "control: the plain repeat is a replay");
  });
});

describe("a webhook delivery (HTTP Verbs draft: no scheme signs the query)", () => {
  it("a signed one with a parameter is 400, unclaimed and not run; the same one without it runs", async () => {
    const r = pipeRig();
    await ready(r);
    for (const q of ["x", "input", "access_token", "_x"]) {
      await refused(await deliver(r, { path: `${HOOK}?${q}=SENT` }), q, ":v");
      assert.equal(r.rec.claims.length, 0, q);
      assert.equal(r.runs.length, 0, q);
    }
    assert.equal((await deliver(r)).status, 200);
    assert.equal(r.runs.length, 1);
    // A replay is refused too, not answered as one.
    await refused(await deliver(r, { path: `${HOOK}?x=SENT` }), "x", ":v");
    assert.equal(r.runs.length, 1);
  });

  it("one that is not signed gets its 403 with or without the parameter", async () => {
    const r = pipeRig();
    await ready(r);
    const bad = { headers: { "x-hub-signature-256": `sha256=${"0".repeat(64)}` } };
    for (const headers of [{}, bad.headers])
      await same(
        await deliver(r, { headers, path: `${HOOK}?x=SENT` }),
        await deliver(r, { headers }),
        403,
      );
    assert.equal(r.runs.length, 0);
  });
});
