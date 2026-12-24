import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore } from "../src/index.ts";
import { ANON, assertProblem, BASE, DISCOVERY, fakeProvider, get, makeCore } from "./helpers.ts";

const ok = { principal: ANON };
const valid = {
  principal: {
    sub: "alice",
    roles: ["r"],
    groups: ["g"],
    scopes: ["s"],
    claims: new Map([["sub", "alice"]]),
  },
};

async function status(answer: () => unknown) {
  const p = fakeProvider(answer as never);
  const res = await makeCore({ principal: p }).fetch(get(DISCOVERY), {}, null);
  return { res, p };
}

describe("principal provider", () => {
  it("is consulted once per request and a valid principal is served", async () => {
    const p = fakeProvider(() => valid);
    const res = await makeCore({ principal: p }).fetch(get(DISCOVERY), {}, null);
    assert.equal(res.status, 200);
    assert.equal(p.calls, 1);
  });

  it("is given the host value the adapter passed, and the request", async () => {
    const seen: unknown[] = [];
    const p = fakeProvider();
    const orig = p.authenticate.bind(p);
    p.authenticate = (req, host) => {
      seen.push(host);
      return orig(req, host);
    };
    const h = { marker: 1 };
    await makeCore({ principal: p }).fetch(get(DISCOVERY), h, null);
    assert.deepEqual(seen, [h]);
    assert.equal(seen[0], h);
  });

  const malformed: [string, unknown][] = [
    ["empty sub", { ...valid.principal, sub: "" }],
    ["undefined sub", { ...valid.principal, sub: undefined }],
    ["numeric sub", { ...valid.principal, sub: 7 }],
    ["roles a string", { ...valid.principal, roles: "admin" }],
    ["roles with a non-string", { ...valid.principal, roles: [1] }],
    ["groups missing", { ...valid.principal, groups: undefined }],
    ["scopes a string", { ...valid.principal, scopes: "a b" }],
    ["claims a plain object", { ...valid.principal, claims: { sub: "alice" } }],
    ["claims with a non-string value", { ...valid.principal, claims: new Map([["n", 1]]) }],
    ["no principal member", {}],
    ["null result", null],
  ];
  for (const [name, bad] of malformed) {
    it(`malformed principal (${name}) is 500 internal, never anonymous`, async () => {
      const { res } = await status(() =>
        bad && "sub" in (bad as object) ? { principal: bad } : bad,
      );
      await assertProblem(res, 500, "internal");
    });
  }

  it("a provider that throws is 503 unavailable, never anonymous", async () => {
    const { res } = await status(() => {
      throw new Error("db password hunter2");
    });
    const body = await assertProblem(res, 503, "unavailable");
    assert.doesNotMatch(JSON.stringify(body), /hunter2/, "provider internals must not leak");
  });

  it("a provider that rejects is 503 unavailable", async () => {
    const { res } = await status(() => Promise.reject(new Error("backend down")));
    await assertProblem(res, 503, "unavailable");
  });

  // The provider is asked before any frame, so on an invocation its failure is a "nothing ran" 503 (ADR 0023 section 5).
  const NOTHING_STARTED =
    "the verb could not be started; nothing ran, so the request can be retried";
  const post = (path: string, body = "{}") =>
    new Request(`http://localhost${BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  const failing = () => fakeProvider(() => Promise.reject(new Error("db password hunter2")));
  for (const [name, req] of [
    ["GET of a verb", () => get(`${BASE}/act/a:v`)],
    ["POST of a verb", () => post("/act/a:v")],
    ["POST /mcp", () => post("/mcp", '{"jsonrpc":"2.0","id":1,"method":"ping"}')],
  ] as const) {
    it(`a provider that rejects on ${name} says nothing ran and sends Retry-After`, async () => {
      const res = await makeCore({ principal: failing(), mcp: true }).fetch(req(), {}, null);
      const body = await assertProblem(res, 503, "unavailable");
      assert.equal((body as { detail?: string }).detail, NOTHING_STARTED);
      assert.equal(res.headers.get("retry-after"), "1");
      assert.ok(
        res.headers.get("vary"),
        "keyed on the credential like the answer it stands in for",
      );
    });
  }
  for (const [name, req] of [
    ["discovery", () => get(DISCOVERY)],
    ["an object", () => get(`${BASE}/act/a`)],
    ["a verb's property", () => get(`${BASE}/act/a:v/meta`)],
    ["a deploy", () => post("/act/modules?verb=a:v&kind=action")],
  ] as const) {
    it(`a provider that rejects on ${name} has no clause and no Retry-After`, async () => {
      const res = await makeCore({ principal: failing(), mcp: true }).fetch(req(), {}, null);
      const body = await assertProblem(res, 503, "unavailable");
      assert.equal((body as { detail?: string }).detail, undefined);
      assert.equal(res.headers.get("retry-after"), null);
    });
  }

  describe("a provider refusal names the verb on a verb path, and only there", () => {
    const answers: [string, number, string, () => unknown][] = [
      ["refuses the credential", 401, "unauthorized", () => ({ refuse: "unauthorized" })],
      ["gives a malformed answer", 500, "internal", () => ({})],
      ["rejects", 503, "unavailable", () => Promise.reject(new Error("backend down"))],
      ["outlasts requestTimeoutMs", 504, "timeout", () => new Promise(() => {})],
    ];
    const paths: [string, string | undefined][] = [
      ["/act/a:v", ":v"],
      ["/act/a:v/code", ":v/code"],
      ["/act/a:v/meta", ":v/meta"],
      ["/act/a:v/policy", ":v/policy"],
      ["/act/a", undefined],
      ["/.well-known/restact", undefined],
    ];
    for (const [name, code, restactCode, answer] of answers) {
      for (const [path, tag] of paths) {
        it(`a provider that ${name}, on ${path}`, async () => {
          const core = makeCore({
            principal: fakeProvider(answer as never),
            ...(code === 504 ? { requestTimeoutMs: 20 } : {}),
          });
          const res = await core.fetch(get(`${BASE}${path}`), {}, null);
          const body = await assertProblem(res, code, restactCode);
          assert.equal(body.restact_verb, tag);
          assert.equal("restact_verb" in body, tag !== undefined);
          assert.equal(res.headers.get("vary"), "authorization", "the refusal's fields are kept");
          if (code === 401)
            assert.equal(res.headers.get("www-authenticate"), 'Bearer realm="restact"');
        });
      }
    }
  });

  it("refuse is 401 with the refusal's own challenge", async () => {
    const { res } = await status(() => ({
      refuse: "unauthorized",
      challenge: 'Bearer error="invalid_token"',
    }));
    await assertProblem(res, 401, "unauthorized");
    assert.equal(res.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
  });

  it("refuse without a challenge carries the provider's challenge", async () => {
    const { res } = await status(() => ({ refuse: "unauthorized" }));
    await assertProblem(res, 401, "unauthorized");
    assert.equal(res.headers.get("www-authenticate"), 'Bearer realm="restact"');
  });

  describe("a refusal carries the discovery 200's Vary", () => {
    const extra = { identityFields: ["X-User"] };
    // The reference: whatever the discovery 200 itself says.
    const ref = async () => {
      const res = await makeCore({ principal: fakeProvider(undefined, extra) }).fetch(
        get(DISCOVERY),
        {},
        null,
      );
      assert.equal(res.status, 200);
      const v = res.headers.get("vary");
      assert.equal(v, "Authorization, X-User");
      return v;
    };
    const cases: [string, () => unknown, number][] = [
      ["401", () => ({ refuse: "unauthorized" }), 401],
      [
        "503",
        () => {
          throw new Error("backend down");
        },
        503,
      ],
      ["500 for a null answer", () => null, 500],
      ["500 for an unknown refuse reason", () => ({ refuse: "bogus" }), 500],
      ["500 for an empty challenge", () => ({ refuse: "unauthorized", challenge: "" }), 500],
      [
        "500 for a principal getter that throws",
        () => ({
          get principal() {
            throw new Error("getter");
          },
        }),
        500,
      ],
    ];
    for (const [name, answer, code] of cases) {
      it(`a discovery ${name} varies like the 200`, async () => {
        const p = fakeProvider(answer as never, extra);
        const res = await makeCore({ principal: p }).fetch(get(DISCOVERY), {}, null);
        assert.equal(res.status, code);
        assert.equal(res.headers.get("vary"), await ref());
      });
    }

    it("a discovery listing that fails with 503 varies like the 200", async () => {
      const m = memoryStore();
      const verbs = {
        ...m.verbs,
        list: () => {
          throw new Error("store down");
        },
      };
      const p = fakeProvider(undefined, extra);
      const res = await makeCore({ principal: p, verbs }).fetch(get(DISCOVERY), {}, null);
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("vary"), await ref());
    });

    it("a discovery 405 varies like the 200", async () => {
      const p = fakeProvider(undefined, extra);
      const res = await makeCore({ principal: p }).fetch(
        get(DISCOVERY, "localhost", { method: "POST" }),
        {},
        null,
      );
      assert.equal(res.status, 405);
      assert.equal(res.headers.get("vary"), await ref());
    });

    it("an anonymous data-plane PUT under authentication is a 401 that varies like the 200", async () => {
      const p = fakeProvider(undefined, extra);
      const res = await makeCore({ principal: p }).fetch(
        get(`${BASE}/act/thing`, "localhost", { method: "PUT", body: "{}" }),
        {},
        null,
      );
      assert.equal(res.status, 401);
      assert.equal(res.headers.get("vary"), await ref());
    });
  });

  for (const bad of ["", 5, null]) {
    it(`a refuse whose challenge is ${JSON.stringify(bad)} is 500, not 401`, async () => {
      const { res } = await status(() => ({ refuse: "unauthorized", challenge: bad }));
      await assertProblem(res, 500, "internal");
    });
  }

  it("a refuse with an unknown reason is not served as success", async () => {
    const { res } = await status(() => ({ refuse: "teapot" }));
    await assertProblem(res, 500, "internal");
  });

  it("anonymous is a valid principal", async () => {
    const { res } = await status(() => ok);
    assert.equal(res.status, 200);
  });

  it("a principal whose roles array has holes is 500 internal, not accepted", async () => {
    const holes = { principal: { ...valid.principal, roles: new Array(2) } };
    const { res } = await status(() => holes);
    await assertProblem(res, 500, "internal");
  });

  // A provider is untrusted code: whatever shape it returns, the caller gets a problem, not a rejection.
  const hostile: [string, () => unknown][] = [
    [
      "a principal field with a throwing getter",
      () => ({
        principal: {
          ...valid.principal,
          get sub(): string {
            throw new Error("boom");
          },
        },
      }),
    ],
    [
      "a result whose principal is a throwing getter",
      () => ({
        get principal(): never {
          throw new Error("boom");
        },
      }),
    ],
    [
      "a challenge with CRLF",
      () => ({ refuse: "unauthorized", challenge: "Bearer\r\nSet-Cookie: x=1" }),
    ],
    [
      "a challenge that is not a ByteString",
      () => ({ refuse: "unauthorized", challenge: "Bearer \u20ac" }),
    ],
  ];
  for (const [name, answer] of hostile) {
    it(`${name} is 500 problem+json, never a rejected fetch`, async () => {
      const { res } = await status(answer);
      await assertProblem(res, 500, "internal");
      assert.equal(res.headers.get("set-cookie"), null);
    });
  }
});

// #246 (draft l.1501): the core reserves act, so a custom provider's structured act is dropped, not a 500.
describe("principal provider actor claim", () => {
  for (const act of ["x", 7, true, { sub: "admin" }, ["admin"], null]) {
    it(`a principal whose act claim is ${JSON.stringify(act)} is served`, async () => {
      const { res } = await status(() => ({
        principal: { ...valid.principal, claims: new Map<string, unknown>([["act", act]]) },
      }));
      assert.equal(res.status, 200);
    });
  }

  // Only the exact name is reserved; every other non-string value is still a malformed principal.
  for (const key of ["actor", "Act", "act2", "may_act", "tier"]) {
    it(`a structured value under ${key} is still 500 internal`, async () => {
      const { res } = await status(() => ({
        principal: { ...valid.principal, claims: new Map<string, unknown>([[key, { a: 1 }]]) },
      }));
      await assertProblem(res, 500, "internal");
    });
  }

  it("a structured act beside another non-string claim is still 500", async () => {
    const { res } = await status(() => ({
      principal: {
        ...valid.principal,
        claims: new Map<string, unknown>([
          ["act", { sub: "x" }],
          ["n", 1],
        ]),
      },
    }));
    await assertProblem(res, 500, "internal");
  });
});
