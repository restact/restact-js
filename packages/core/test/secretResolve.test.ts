// ADR 0030, amendment of 2026-12-27: the host's own secret lookup, `secrets: { resolve }`. It alone decides who may use
// a secret and what for, at every deploy and every delivery, and nothing of the built-in secrets management is served
// beside it.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { Deadline } from "../src/deadline.ts";
import type {
  Principal,
  SecretAnswer,
  SecretLookup,
  SecretsOptions,
  SecretUse,
} from "../src/index.ts";
import { memorySecrets } from "../src/index.ts";
import { hostLookup } from "../src/secretLookup.ts";
import { seed } from "./dataPlane.helpers.ts";
import { deploy, discovery, putCode, stored } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { assertNoQuote } from "./leak.helpers.ts";
import { captureLogs, LEAK, MOUNTS } from "./secrets.helpers.ts";
import { dep, durableLedger, KEY, PATH, ROUTE, refused, whRig } from "./webhook.helpers.ts";
import { SCHEMES, signed, WRONG_KEY } from "./webhookDelivery.helpers.ts";
import { BODY, type PRig, PUBLIC, pipeRig, type Send, send } from "./webhookPipeline.helpers.ts";

type Answer = (q: SecretLookup, o: { signal: AbortSignal }) => unknown;
const NAME = "vault/db";
const yes: Answer = () => ({ value: KEY });

// A host whose answer a test can change between calls; `asked` holds every question it got.
function host(first: Answer = yes) {
  const asked: SecretLookup[] = [];
  const h: { asked: SecretLookup[]; answer: Answer; option: SecretsOptions } = {
    asked,
    answer: first,
    option: {
      resolve: (q: SecretLookup, o: { signal: AbortSignal }): SecretAnswer => {
        asked.push(q);
        return h.answer(q, o) as SecretAnswer;
      },
    },
  };
  return h;
}
type Host = ReturnType<typeof host>;
type PipeOpts = Parameters<typeof pipeRig>[0];
const pipe = (h: Host, o: PipeOpts = {}) => pipeRig({ ...o, secrets: h.option });

// The gated deploy by alice, and the object the verb is bound at. The questions of the deploy are dropped.
async function gated(h: Host, o: PipeOpts = {}) {
  const r = pipe(h, o);
  const res = await dep(r, { over: { verify: r.scheme } });
  assert.equal(res.status, 201, await res.clone().text());
  await seed(r.inner, "/a/b", { owner: "alice", policy: PUBLIC, members: {} });
  h.asked.length = 0;
  return r;
}
const reasons = (r: PRig) => r.audits.map((a) => a.reason);
const text = (n: number) => new TextEncoder().encode(`{"n":${n}}`);
// Signed with another key than the one the host answers by default.
const other = (r: PRig, body: Uint8Array): Send => ({
  body,
  headers: signed(r.scheme, WRONG_KEY, body, { t: Math.floor(Date.now() / 1000) }),
});
const quoting = () => new Error(`${LEAK} ${KEY}`);

describe("the option takes one of two forms", () => {
  const resolve = () => ({ value: KEY });
  const mk = (secrets: unknown) => () => whRig({ secrets, webhooks: { ledger: durableLedger() } });
  const both = { mounts: MOUNTS, backend: memorySecrets(), resolve };
  const cases: [string, unknown, RegExp][] = [
    ["both forms", both, /either backend or resolve/],
    ["resolve beside mounts", { mounts: MOUNTS, resolve }, /mounts cannot stand beside resolve/],
    ["resolve beside a backend", { backend: memorySecrets(), resolve }, /backend cannot stand/],
    ["a backend given as the option itself", memorySecrets(), /put and delete cannot stand/],
    ["resolve that is not a function", { resolve: "vault" }, /function/],
    ["resolve null", { resolve: null }, /function/],
    ["neither form", {}, /mounts/],
    ["an array", [resolve], /object/],
  ];
  for (const [name, secrets, cause] of cases) {
    it(`${name} is a TypeError naming the cause`, () => {
      assert.throws(mk(secrets), (e) => e instanceof TypeError && cause.test(e.message));
    });
  }

  it("resolve alone constructs, with and without webhooks", () => {
    assert.doesNotThrow(mk({ resolve }));
    assert.doesNotThrow(() => whRig({ secrets: { resolve }, webhooks: null }));
  });

  it("a method keeps its own object as `this`", async () => {
    class Vault {
      #key = KEY;
      resolve() {
        return { value: this.#key };
      }
    }
    assert.equal((await dep(pipeRig({ secrets: new Vault() }))).status, 201);
  });
});

describe("with resolve alone no secrets management exists", () => {
  it("webhook-verification is advertised and secrets-management is not", async () => {
    const doc = (await (await discovery(pipe(host()), "alice")).json()) as {
      service: { features: string[] };
      verbs: { route: string }[];
    };
    assert.ok(doc.service.features.includes("webhook-verification"));
    assert.ok(!doc.service.features.includes("secrets-management"));
    assert.ok(!doc.verbs.some((v) => v.route.endsWith(":seal")));
  });

  for (const method of ["GET", "PUT", "POST", "DELETE", "OPTIONS"]) {
    it(`${method} on /secrets and below is 404`, async () => {
      const h = host();
      const r = pipe(h);
      for (const path of ["/secrets", `/secrets/${NAME}`]) {
        const url = `${BASE}${path}`;
        const req = new Request(`http://localhost${url}`, {
          method,
          headers: { "x-as": "alice", "content-type": "application/json" },
          ...(/^P/.test(method) ? { body: JSON.stringify({ value: KEY }) } : {}),
        });
        await assertProblem(await r.core.fetch(req, {}, url), 404, "not-found");
      }
      assert.deepEqual(h.asked, []);
    });
  }

  it("an object at the secret's name is an ordinary object, and seal an ordinary verb name", async () => {
    const h = host();
    const r = pipe(h);
    const put = await r.call("PUT", `/${NAME}`, { as: "alice", body: { value: "shown" } });
    assert.equal(put.status, 201, await put.clone().text());
    const got = await r.call("GET", `/${NAME}`, { as: "alice" });
    assert.equal(((await got.json()) as { value?: string }).value, "shown");
    assert.equal((await deploy(r, `${NAME}:seal`, { as: "alice" })).status, 201);
    assert.deepEqual(h.asked, [], "the object plane never asks the host");
  });
});

describe("a deploy asks the host", () => {
  it("with the name less one leading slash, the deployer as authenticated, and the route and owner", async () => {
    const as = {
      sub: "alice",
      roles: ["ops"],
      groups: ["g1"],
      scopes: ["s1"],
      claims: { team: "pay" },
    };
    for (const sent of [NAME, `/${NAME}`]) {
      const h = host();
      const res = await dep(pipe(h), {
        as: JSON.stringify(as),
        over: { verify_secret: sent },
      });
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal(h.asked.length, 1);
      const q = h.asked[0] as SecretLookup;
      assert.equal(q.name, NAME);
      assert.deepEqual(q.use, { kind: "webhook", route: ROUTE, owner: "alice" });
      assert.deepEqual(
        { ...q.principal, claims: Object.fromEntries(q.principal.claims) },
        { ...as },
      );
    }
  });

  const no: [string, Answer, number, string][] = [
    ["refuse denied", () => ({ refuse: "denied" }), 403, "secret-denied"],
    ["refuse not-bound", () => ({ refuse: "not-bound" }), 403, "secret-not-bound"],
    ["a refusal with no reason", () => ({ refuse: true }), 403, "secret-denied"],
    ["a refusal beside a value", () => ({ refuse: "denied", value: KEY }), 403, "secret-denied"],
    ["a key under 16 bytes", () => ({ value: "short" }), 403, "secret-too-short"],
    ["no answer", () => undefined, 503, "unavailable"],
    ["an answer with no value", () => ({}), 503, "unavailable"],
    ["the bare value", () => KEY, 503, "unavailable"],
    ["a value that is not a string", () => ({ value: Buffer.from(KEY) }), 503, "unavailable"],
    [
      "a throw that quotes the key",
      () => {
        throw quoting();
      },
      503,
      "unavailable",
    ],
    ["a rejection that quotes the key", () => Promise.reject(quoting()), 503, "unavailable"],
    [
      "an answer whose member throws",
      () => ({
        get value() {
          throw quoting();
        },
      }),
      503,
      "unavailable",
    ],
  ];
  for (const [name, answer, status, code] of no) {
    it(`${name} is ${status} ${code}, and nothing is deployed`, async () => {
      const r = pipe(host(answer));
      await refused(r, await dep(r), status, code);
    });
  }

  const badNames = [
    "/",
    "//vault/db",
    "vault//db",
    "vault/db/",
    "vault/../db",
    "vault/./db",
    "@secrets/db",
    "vault/@db",
    "vault/{id}",
    "vault/a b",
    "vault/a:b",
    "vault/a?b",
    "vault/a#b",
    "vault/a%62",
    "vault\\db",
    "vault/dé",
    `vault/d${String.fromCharCode(0)}`,
    `vault/${"x".repeat(1100)}`,
  ];
  for (const [i, name] of badNames.entries()) {
    it(`malformed name ${i} (${JSON.stringify(name.slice(0, 16))}) is 400 naming verify_secret, and the host is not asked`, async () => {
      const h = host();
      const r = pipe(h);
      const res = await dep(r, { over: { verify_secret: name } });
      const b = await refused(r, res, 400, "invalid-input");
      const errors = b.errors as { source?: { parameter?: string } }[] | undefined;
      assert.equal(errors?.[0]?.source?.parameter, "verify_secret");
      assert.deepEqual(h.asked, []);
    });
  }

  it("the answer carries no shared-secret warning, since the host says nothing of other routes", async () => {
    const res = await dep(pipe(host()));
    assert.equal(res.status, 201);
    assert.equal(((await res.json()) as { warnings?: unknown }).warnings, undefined);
  });

  it("a host that never answers ends at the request deadline with nothing deployed", async () => {
    let signal: AbortSignal | undefined;
    const h = host((_q, o) => {
      signal = o.signal;
      return new Promise(() => {});
    });
    const r = pipe(h, { requestTimeoutMs: 50 });
    await refused(r, await dep(r), 504, "timeout");
    assert.equal(signal?.aborted, true);
  });

  it("a replacement that keeps the gate asks again, and a refusal leaves the record as it was", async () => {
    const h = host();
    const r = await gated(h);
    const before = await r.innerVerbs.get("a/b", "v");
    h.answer = () => ({ refuse: "denied" });
    const src = "export default () => 'new'";
    await assertProblem(await putCode(r, PATH, { as: "alice", src }), 403, "secret-denied");
    const again = await deploy(r, ROUTE, { as: "alice", query: "exec=public", src });
    await assertProblem(again, 403, "secret-denied");
    assert.equal(h.asked.length, 2);
    assert.deepEqual(await r.innerVerbs.get("a/b", "v"), before);
  });
});

describe("a delivery asks the host", () => {
  for (const scheme of SCHEMES) {
    it(`${scheme}: a signed delivery is verified with the host's value and runs the verb`, async () => {
      const r = await gated(host(), { scheme });
      const res = await send(r);
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(
        r.runs.map((x) => [...x.input]),
        [[...BODY]],
      );
      assert.deepEqual(reasons(r), []);
    });
  }

  it("as the verb's owner with the subject alone, for the same name and use", async () => {
    const h = host();
    const r = await gated(h);
    // The credential on the request is not the principal of the lookup.
    await send(r, { as: JSON.stringify({ sub: "mallory", roles: ["admin"] }) });
    assert.equal(h.asked.length, 1);
    const q = h.asked[0] as SecretLookup;
    assert.equal(q.name, NAME);
    assert.deepEqual(q.use, { kind: "webhook", route: ROUTE, owner: "alice" });
    assert.deepEqual(q.principal, {
      sub: "alice",
      roles: [],
      groups: [],
      scopes: [],
      claims: new Map(),
    });
  });

  it("every time: a refusal stops the next delivery, and an accept lets the one after through", async () => {
    const h = host();
    const r = await gated(h);
    assert.equal((await send(r, { body: text(1) })).status, 200);
    for (const [refuse, reason] of [
      ["denied", "secret-denied"],
      ["not-bound", "not-bound"],
      [true, "secret-denied"],
    ] as const) {
      h.answer = () => ({ refuse });
      await assertProblem(await send(r, { body: text(2) }), 503, "unavailable");
      assert.equal(reasons(r).at(-1), reason);
    }
    assert.equal(r.runs.length, 1, "no refused delivery ran the verb");
    h.answer = yes;
    assert.equal((await send(r, { body: text(2) })).status, 200);
    assert.equal(h.asked.length, 5, "one question for each delivery");
    assert.equal(r.runs.length, 2);
  });

  it("no value is kept: a new key verifies at once, and the old one stops at once", async () => {
    const h = host();
    const r = await gated(h);
    assert.equal((await send(r, { body: text(1) })).status, 200);
    h.answer = () => ({ value: WRONG_KEY });
    assert.equal((await send(r, other(r, text(2)))).status, 200, "signed with the new key");
    await assertProblem(await send(r, { body: text(3) }), 403, "signature-invalid");
    assert.deepEqual(reasons(r), ["mismatch"]);
    assert.equal(h.asked.length, 3);
  });

  it("deliveries in flight together share no answer", async () => {
    const h = host();
    const r = await gated(h);
    const open: (() => void)[] = [];
    h.answer = () => new Promise((done) => open.push(() => done({ value: KEY })));
    const all = [1, 2, 3].map((n) => send(r, { body: text(n) }));
    for (let i = 0; i < 2000 && open.length < 3; i++) {
      await new Promise((done) => setTimeout(done, 1));
    }
    assert.equal(open.length, 3, "each delivery asked before any was answered");
    for (const go of open) go();
    const statuses = (await Promise.all(all)).map((x) => x.status);
    assert.deepEqual(statuses, [200, 200, 200]);
    assert.equal(h.asked.length, 3);
  });

  it("a failure is not remembered: the next delivery asks again and runs", async () => {
    const h = host();
    const r = await gated(h);
    h.answer = () => Promise.reject(quoting());
    await assertProblem(await send(r, { body: text(1) }), 503, "unavailable");
    h.answer = () => ({ value: "short" });
    await assertProblem(await send(r, { body: text(1) }), 503, "unavailable");
    h.answer = yes;
    assert.equal((await send(r, { body: text(1) })).status, 200);
    assert.deepEqual(reasons(r), ["secret-unavailable", "key-too-short"]);
  });

  it("a forged delivery is refused every time, and one without signature fields never reaches the host", async () => {
    const h = host();
    const r = await gated(h);
    for (const n of [1, 2]) {
      await assertProblem(await send(r, other(r, text(n))), 403, "signature-invalid");
    }
    assert.deepEqual(reasons(r), ["mismatch", "mismatch"]);
    assert.equal(h.asked.length, 2);
    await assertProblem(await send(r, { headers: {} }), 403, "signature-invalid");
    assert.equal(h.asked.length, 2);
    assert.equal(r.runs.length, 0);
  });

  it("a host that never answers ends at the request deadline and the verb does not run", async () => {
    const h = host();
    const r = await gated(h, { requestTimeoutMs: 200 });
    h.answer = () => new Promise(() => {});
    await assertProblem(await send(r), 504, "timeout");
    assert.equal(r.runs.length, 0);
  });

  it("a stored name no deploy accepts is not-bound, and the host is not asked", async () => {
    const h = host();
    const r = await gated(h);
    const { version, ...bare } = (await r.innerVerbs.get("a/b", "v")) as unknown as {
      version: string;
      declarations: { httpVerb: { verify: Record<string, unknown> } };
    };
    const { httpVerb } = bare.declarations;
    const verify = { ...httpVerb.verify, secret: "/vault/../db" };
    const declarations = { ...bare.declarations, httpVerb: { ...httpVerb, verify } };
    const put = await r.innerVerbs.put?.({ ...bare, declarations } as never, version);
    assert.equal(typeof put, "string");
    await assertProblem(await send(r), 503, "unavailable");
    assert.deepEqual(reasons(r), ["not-bound"]);
    assert.deepEqual(h.asked, []);
  });
});

describe("what the host is given is its own copy", () => {
  it("a host that writes to its question changes neither the caller's objects nor the next question", async () => {
    const principal: Principal = {
      sub: "alice",
      roles: ["dev"],
      groups: ["ops"],
      scopes: ["deploy"],
      claims: new Map([["act", "agent"]]),
    };
    const use: SecretUse = { kind: "webhook", route: ROUTE, owner: "alice" };
    const plain = (p: Principal) => ({ ...p, claims: [...p.claims] });
    const before = structuredClone({ principal: plain(principal), use });
    const seen: unknown[] = [];
    const lookup = hostLookup((q) => {
      seen.push(structuredClone({ principal: plain(q.principal), use: q.use }));
      const p = q.principal as unknown as { sub: string } & Record<
        "roles" | "groups" | "scopes",
        string[]
      >;
      const writes = [
        () => (p.sub = "mallory"),
        () => p.roles.push("admin"),
        () => p.groups.push("admin"),
        () => p.scopes.push("admin"),
        () => (q.principal.claims as Map<string, unknown>).set("act", "mallory"),
        () => ((q.use as { owner: string }).owner = "mallory"),
      ];
      for (const w of writes) {
        try {
          w();
        } catch {
          // A frozen part refuses the write.
        }
      }
      return { value: KEY };
    }, 1024);
    const dl = {
      gate: (f: (o: { signal: AbortSignal }) => unknown) =>
        f({ signal: new AbortController().signal }),
    } as unknown as Deadline;
    for (const _ of [1, 2]) {
      assert.ok(!("refused" in (await lookup.find({ name: NAME, principal, use }, dl))));
    }
    assert.deepEqual(seen, [before, before]);
    assert.deepEqual({ principal: plain(principal), use }, before);
  });
});

describe("neither the key nor the host's error text reaches anything the server shows or keeps", () => {
  const json = (v: unknown) => JSON.stringify(v) ?? "";

  async function scan(t: TestContext, sink: boolean, fault: Answer) {
    const logs = captureLogs(t);
    const h = host();
    const r = await gated(h, sink ? {} : { webhooks: { audit: undefined } });
    const seen: string[] = [];
    const keep = async (res: Response) => {
      seen.push([...res.headers].join("\n"), await res.text());
      return res.status;
    };
    assert.equal(await keep(await send(r, { body: text(1) })), 200);
    assert.equal(await keep(await send(r, other(r, text(2)))), 403);
    h.answer = fault;
    assert.equal(await keep(await send(r, { body: text(3) })), 503);
    assert.ok((await keep(await dep(r, { route: "a/b:w" }))) >= 400);
    assert.ok((await keep(await putCode(r, PATH, { as: "alice" }))) >= 400);
    for (const path of [`${PATH}/meta`, `${PATH}/code`, "/a/b"]) {
      await keep(await r.call("GET", path, { as: "alice" }));
    }
    await keep(await discovery(r, "alice"));
    seen.push(json(await stored(r)), json(await r.inner.getObject("/a/b")), json(r.audits));
    seen.push(json(r.rec.claims), json(r.rec.accepts), json(r.rec.releases), ...logs);
    assertNoQuote(seen, KEY, "the key");
    assertNoQuote(seen, LEAK, "the host's text");
    if (!sink)
      assert.ok(
        logs.some((l) => l.includes("reason=")),
        "the console did speak",
      );
  }

  const faults: [string, Answer][] = [
    [
      "a throw",
      () => {
        throw quoting();
      },
    ],
    ["a rejection", () => Promise.reject(quoting())],
    ["a refusal that quotes the key", () => ({ refuse: `${LEAK} ${KEY}` })],
    ["a malformed answer", () => ({ value: { key: KEY, note: LEAK } })],
  ];
  for (const sink of [true, false]) {
    for (const [name, fault] of faults) {
      it(`${name}, ${sink ? "audit sink" : "console"}`, (t) => scan(t, sink, fault));
    }
  }

  it("a rejection that arrives after the deadline is handled, and prints nothing", async (t) => {
    const logs = captureLogs(t);
    const unhandled: unknown[] = [];
    const note = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", note);
    t.after(() => process.off("unhandledRejection", note));
    let fail = () => {};
    const h = host(
      () =>
        new Promise((_done, no) => {
          fail = () => no(quoting());
        }),
    );
    await assertProblem(await dep(pipe(h, { requestTimeoutMs: 50 })), 504, "timeout");
    fail();
    await new Promise((done) => setTimeout(done, 10));
    assert.deepEqual(unhandled, []);
    assertNoQuote(logs, KEY, "the key");
    assertNoQuote(logs, LEAK, "the host's text");
  });
});
