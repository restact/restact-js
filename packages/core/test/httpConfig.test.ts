// ADR 0011 sections 2, 3 and 10: the switch, the ceiling, the fixed deny, deployment and discovery. H§ names a section
// of draft-byrd-restact-http-verbs-00.md at restact/restact 254f20b; line numbers are that file's.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCore, memoryStore } from "../src/index.ts";
import { IN_PROCESS, prog } from "./compose.helpers.ts";
import { entryFor, member, putCode } from "./deploy.helpers.ts";
import { assertProblem, BASE, fakeProvider, stubRunner } from "./helpers.ts";
import {
  DEFAULT_CEILING,
  dep,
  httpRig,
  NOT_ALLOWED,
  refusedDeploy,
  serviceOf,
  stored,
} from "./http.helpers.ts";
import { put, putRaw, who } from "./invoke.helpers.ts";

const withFrames = (on = true) => Object.assign(stubRunner(), { httpFrames: on, preempts: true });
const build = (httpVerbs: unknown, o: { httpFrames?: boolean; identityFields?: string[] } = {}) => {
  const m = memoryStore();
  return createCore({
    basePath: BASE,
    runner: withFrames(o.httpFrames ?? true),
    etagKey: "k".repeat(32),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: fakeProvider(
      undefined,
      o.identityFields ? { identityFields: o.identityFields } : {},
    ),
    httpVerbs: httpVerbs as never,
  });
};

describe("the switch: nothing is advertised or accepted without httpVerbs (N5, H§http-features l.207-233)", () => {
  it("advertises verb-http-handler and service.httpVerbs only with the option and a runner that reports httpFrames", async () => {
    const on = httpRig();
    const s = await serviceOf(on);
    assert.ok((s.features as string[]).includes("verb-http-handler"));
    assert.ok((s.features as string[]).includes("verb-relative-location"));
    assert.ok(s.httpVerbs, "service.httpVerbs is present (l.707-714)");
    for (const off of [
      httpRig({ httpVerbs: null }),
      httpRig({ httpVerbs: null, httpFrames: false }),
    ]) {
      const t = await serviceOf(off);
      assert.ok(!(t.features as string[]).includes("verb-http-handler"));
      assert.ok(!(t.features as string[]).includes("verb-relative-location"));
      assert.equal(t.httpVerbs, undefined, "no discovery member the token covers (l.213)");
    }
  });

  // Each deploy is refused without the option (l.217-222) and accepted with it, so a refusal that stays when the
  // option is set, or an acceptance that appears without it, fails here.
  const params: [string, string][] = [
    ["http", "http=true"],
    ["request_headers", "http=true&request_headers=accept"],
    ["http_produces", "http=true&http_produces=text/plain"],
    ["redirects", "http=true&redirects=same-origin"],
  ];
  for (const [param, query] of params) {
    it(`${query} is 400 naming ${param} without httpVerbs and deploys with it`, async () => {
      const off = httpRig({ httpVerbs: null });
      const b = await refusedDeploy(
        off,
        await dep(off, "a:v", query),
        query.split("=")[0] ?? param,
      );
      assert.match(String(b.detail), /unrecognized parameter/);
      const on = httpRig();
      const res = await dep(on, "a:v", query);
      assert.equal(res.status, 201, await res.clone().text());
    });
  }

  it("requires=verb-http-handler is 501 without the token and 201 with it", async () => {
    const off = httpRig({ httpVerbs: null });
    await assertProblem(
      await dep(off, "a:v", "requires=verb-http-handler"),
      501,
      "unsupported-feature",
    );
    const on = httpRig();
    assert.equal((await dep(on, "a:v", "requires=verb-http-handler")).status, 201);
  });

  // #939: the function is host.api-root, which every verb holds, so its token depends on no other feature.
  it("advertises host-api-root with and without verb-http-handler, and request-api-root never", async () => {
    for (const [r, http] of [
      [httpRig(), true],
      [httpRig({ httpVerbs: null }), false],
      [httpRig({ httpVerbs: null, httpFrames: false }), false],
    ] as const) {
      const features = (await serviceOf(r)).features as string[];
      assert.equal(features.includes("verb-http-handler"), http, "control");
      assert.ok(features.includes("host-api-root"), features.join());
      assert.ok(!features.includes("request-api-root"), features.join());
    }
  });

  for (const [name, o] of [
    ["without httpVerbs", { httpVerbs: null }],
    ["with httpVerbs", {}],
  ] as const) {
    it(`${name}, requires=host-api-root is 201 and requires=request-api-root is 501 as any unknown token`, async () => {
      const r = httpRig(o);
      const res = await dep(r, "a:v", "requires=host-api-root");
      assert.equal(res.status, 201, await res.clone().text());
      const detail = async (token: string) => {
        const p = await assertProblem(
          await dep(r, "a:w", `requires=${token}`),
          501,
          "unsupported-feature",
        );
        return String(p.detail).replaceAll(token, "<token>");
      };
      assert.equal(await detail("request-api-root"), await detail("no-such-token"));
      assert.equal((await stored(r)).length, 1, "only the accepted verb was stored");
    });
  }

  it("requires=verb-relative-location is 501 without httpVerbs and 201 with it", async () => {
    const q = "requires=verb-relative-location";
    const off = httpRig({ httpVerbs: null });
    await assertProblem(await dep(off, "a:v", q), 501, "unsupported-feature");
    const on = httpRig();
    const res = await dep(on, "a:v", q);
    assert.equal(res.status, 201, await res.clone().text());
  });
});

describe("createCore refuses a bad httpVerbs (ADR 0011 section 2, H§http-request l.353-373)", () => {
  it("throws a TypeError when the runner does not report httpFrames", () => {
    assert.throws(() => build({}, { httpFrames: false }), TypeError);
    // Control: the same options on a runner that reports it build.
    assert.doesNotThrow(() => build({}));
  });

  const fixed = [
    "authorization",
    "proxy-authorization",
    "cookie",
    "cookie2",
    // The ten proxy fields of l.363-368.
    "x-forwarded-access-token",
    "x-auth-request-access-token",
    "x-pomerium-jwt-assertion",
    "cf-access-jwt-assertion",
    "x-amzn-oidc-accesstoken",
    "x-amzn-oidc-data",
    "x-goog-iap-jwt-assertion",
    "x-ms-token-aad-access-token",
    "x-forwarded-client-cert",
    "x-client-cert",
    // RFC 9110 7.6.1.
    "connection",
    "proxy-connection",
    "keep-alive",
    "te",
    "transfer-encoding",
    "upgrade",
  ];
  for (const name of fixed) {
    it(`refuses to start with ${name} in requestHeaders (the fixed deny, l.369-370)`, () => {
      assert.throws(() => build({ requestHeaders: [name] }));
      // case is no escape
      assert.throws(() => build({ requestHeaders: [name.toUpperCase()] }));
    });
  }
  // ADR 0029: the key is the host's to read, never a verb's, whether or not the host enabled idempotency.
  it("refuses to start with idempotency-key in requestHeaders", () => {
    assert.throws(() => build({ requestHeaders: ["idempotency-key"] }));
    assert.throws(() => build({ requestHeaders: ["Idempotency-Key"] }));
    // Control: another name beside it builds, so the refusal is about this field.
    assert.doesNotThrow(() => build({ requestHeaders: ["accept"] }));
  });
  it("refuses a name from the principal provider's identityFields", () => {
    assert.throws(() =>
      build({ requestHeaders: ["x-api-key"] }, { identityFields: ["X-API-Key"] }),
    );
    // Control: the name is fine when no provider reads identity from it.
    assert.doesNotThrow(() => build({ requestHeaders: ["x-api-key"] }));
  });
  for (const bad of ["x-*", "*", "x y", "x:y", "", "é", "x\n"]) {
    it(`refuses ${JSON.stringify(bad)}, a pattern or not a token (l.372-373)`, () => {
      assert.throws(() => build({ requestHeaders: [bad] }));
    });
  }
  for (const bad of [
    "http://partner.example",
    "https://partner.example/path",
    "https://partner.example/",
    "https://PARTNER.example",
    "https://partner.example:443",
    "partner.example",
    "https://*.example",
    "",
  ]) {
    it(`refuses the redirect origin ${JSON.stringify(bad)}: it is not an https origin that serializes to itself`, () => {
      assert.throws(() => build({ redirectOrigins: [bad] }));
    });
  }
  it("accepts an https origin as serialized", () => {
    assert.doesNotThrow(() =>
      build({ redirectOrigins: ["https://partner.example", "https://a.example:8443"] }),
    );
  });
});

describe("the ceiling (ADR 0011 section 2, H§http-reference-defaults)", () => {
  it("service.httpVerbs.requestHeaders is the default ceiling, lowercase and sorted (l.709-710)", async () => {
    const s = (await serviceOf(httpRig())) as { httpVerbs?: { requestHeaders?: string[] } };
    assert.deepEqual(s.httpVerbs?.requestHeaders, [...DEFAULT_CEILING].sort());
  });
  it("adds the operator's names, lowercased, without a duplicate", async () => {
    const r = httpRig({ httpVerbs: { requestHeaders: ["X-Custom", "accept"] } });
    const s = (await serviceOf(r)) as { httpVerbs?: { requestHeaders?: string[] } };
    assert.deepEqual(s.httpVerbs?.requestHeaders, [...DEFAULT_CEILING, "x-custom"].sort());
  });
  it("leaves a default name out, without a word, when the provider reads identity from it (l.371)", async () => {
    const r = httpRig({ identityFields: ["authorization", "X-GitHub-Event"] });
    const s = (await serviceOf(r)) as { httpVerbs?: { requestHeaders?: string[] } };
    assert.deepEqual(
      s.httpVerbs?.requestHeaders,
      DEFAULT_CEILING.filter((n) => n !== "x-github-event").sort(),
    );
    const res = await dep(r, "a:v", "http=true&request_headers=x-github-event");
    await refusedDeploy(r, res, "request_headers");
  });
  it("never lists a name on the fixed deny", async () => {
    const s = (await serviceOf(httpRig())) as { httpVerbs?: { requestHeaders?: string[] } };
    for (const n of s.httpVerbs?.requestHeaders ?? []) {
      assert.ok(!["authorization", "cookie", "x-client-cert"].includes(n), n);
    }
    assert.ok(s.httpVerbs?.requestHeaders, "the member exists");
  });
});

describe("deployment: request_headers (H§http-deploy l.314-352, ADR 0011 section 3)", () => {
  it("stores the names lowercase, sorted and merged", async () => {
    const r = httpRig();
    const res = await dep(r, "a:v", "http=true&request_headers=accept,X-GitHub-Event,accept");
    assert.equal(res.status, 201, await res.clone().text());
    const h = (await stored(r))[0]?.declarations.httpVerb as { requestHeaders: string[] };
    assert.deepEqual(h.requestHeaders, ["accept", "x-github-event"]);
  });
  it("an empty value declares none, and the names are never trimmed", async () => {
    const r = httpRig();
    assert.equal((await dep(r, "a:v", "http=true&request_headers=")).status, 201);
    const h = (await stored(r))[0]?.declarations.httpVerb as { requestHeaders: string[] };
    assert.deepEqual(h.requestHeaders, []);
    await refusedDeploy(
      r,
      await dep(r, "b:v", "http=true&request_headers=accept%2C%20accept-language"),
      "request_headers",
      "invalid-input",
      1, // a:v above is stored; b:v is not
    );
  });
  it("16 names deploy and 17 are 400, naming request_headers", async () => {
    const extra = Array.from({ length: 3 }, (_, i) => `x-extra-${i}`);
    const r = httpRig({ httpVerbs: { requestHeaders: extra } });
    const all = [...DEFAULT_CEILING, ...extra]; // 17
    const q = (n: string[]) => `http=true&request_headers=${n.join(",")}`;
    assert.equal((await dep(r, "ok:v", q(all.slice(0, 16)))).status, 201);
    await refusedDeploy(r, await dep(r, "no:v", q(all)), "request_headers", "invalid-input", 1);
  });
});
it("authorization, a proxy field, and a name outside the ceiling are 400 with the same detail (l.340-346)", async () => {
  const details: string[] = [];
  for (const n of ["authorization", "x-forwarded-access-token", "x-not-in-the-ceiling", "x-*"]) {
    const r = httpRig();
    const b = await refusedDeploy(
      r,
      await dep(r, "a:v", `http=true&request_headers=${n}`),
      "request_headers",
    );
    const detail = String(b.detail);
    assert.ok(detail.startsWith("request_headers: "), detail);
    assert.ok(detail.includes(NOT_ALLOWED), detail);
    // The detail quotes the name as written; with it masked, one wording, so the refusal does not say which is the deny.
    details.push(detail.replace(`'${n}'`, "'<name>'"));
  }
  assert.equal(new Set(details).size, 1, `one wording: ${JSON.stringify(details)}`);
});
it("17 names outside the ceiling are refused on the count, naming request_headers and the 16 limit", async () => {
  const names = Array.from({ length: 17 }, (_, i) => `x-out-${i}`);
  const r = httpRig();
  const b = await refusedDeploy(
    r,
    await dep(r, "a:v", `http=true&request_headers=${names.join(",")}`),
    "request_headers",
  );
  assert.equal(b.detail, "request_headers names more than 16 header fields");
});
it("the count is of the names as written, so 17 repeats of one allowed name are refused", async () => {
  const r = httpRig();
  const b = await refusedDeploy(
    r,
    await dep(r, "a:v", `http=true&request_headers=${Array(17).fill("accept").join(",")}`),
    "request_headers",
  );
  assert.equal(b.detail, "request_headers names more than 16 header fields");
});
it("a token that is not one is 400, and the detail names request_headers", async () => {
  for (const bad of ["a%20b", "a%3Ab", "accept,,accept"]) {
    const r = httpRig();
    const b = await refusedDeploy(
      r,
      await dep(r, "a:v", `http=true&request_headers=${bad}`),
      "request_headers",
    );
    assert.equal(b.detail, "request_headers must be a comma-separated list of header field names");
  }
});
it("the syntax check comes before the ceiling: a malformed name is not called a ceiling miss", async () => {
  const r = httpRig();
  const b = await refusedDeploy(
    r,
    await dep(r, "a:v", "http=true&request_headers=a%20b"),
    "request_headers",
  );
  assert.equal(b.detail, "request_headers must be a comma-separated list of header field names");
});

describe("deployment: every refusal's detail names its parameter (H§http-deploy)", () => {
  const types17 = Array.from({ length: 17 }, (_, i) => `application/x${i}`).join(",");
  for (const [param, q] of [
    ["http_produces", `http_produces=${types17}`],
    ["http_produces", "http_produces=plain"],
    ["http_produces", "http_produces=text%2Fevent-stream"],
    ["redirects", "redirects=all"],
  ] as const) {
    it(`${q.slice(0, 40)} names ${param} in the detail`, async () => {
      const r = httpRig();
      const b = await refusedDeploy(r, await dep(r, "a:v", `http=true&${q}`), param);
      assert.ok(String(b.detail).includes(param), String(b.detail));
    });
  }
});

describe("deployment: http_produces and produces (H§http-content-type l.549-561)", () => {
  const dp = (r: ReturnType<typeof httpRig>, q: string) => dep(r, "a:v", `http=true&${q}`);
  it("accepts media types, deduplicated against produces", async () => {
    const r = httpRig();
    assert.equal((await dp(r, "http_produces=text/plain,image/png")).status, 201);
  });
  for (const [name, value] of [
    ["a problem+json type", "application/problem+json"],
    ["a problem+xml type, in another case", "Application/Problem+XML; charset=utf-8"],
    ["text/event-stream", "text/event-stream"],
    ["a comma inside a quoted parameter", 'text/plain; charset="a,b"'],
    ["a control character", "text/plain;\u0001x=y"],
    ["a value that is not a media type", "plain"],
  ] as const) {
    it(`http_produces with ${name} is 400 naming http_produces`, async () => {
      const r = httpRig();
      await refusedDeploy(
        r,
        await dp(r, `http_produces=${encodeURIComponent(value)}`),
        "http_produces",
      );
    });
  }
  it("17 types are 400 and 16 deploy", async () => {
    const types = (n: number) => Array.from({ length: n }, (_, i) => `application/x${i}`).join(",");
    const r = httpRig();
    assert.equal((await dp(r, `http_produces=${types(16)}`)).status, 201);
    const r2 = httpRig();
    await refusedDeploy(r2, await dp(r2, `http_produces=${types(17)}`), "http_produces");
  });
  for (const t of ["application/problem+json", "application/problem+xml", "text/event-stream"]) {
    it(`an HTTP verb whose produces is ${t} is 400 naming produces (l.554-556)`, async () => {
      const r = httpRig();
      await refusedDeploy(r, await dp(r, `produces=${encodeURIComponent(t)}`), "produces");
    });
  }
  it("a verb that is not an HTTP verb may still declare the type", async () => {
    const r = httpRig();
    assert.equal((await dep(r, "a:v", "produces=text/event-stream")).status, 201);
  });
});

describe("deployment: http, redirects, and the parameters that need http=true (l.314-340)", () => {
  for (const q of [
    "request_headers=accept",
    "http_produces=text/plain",
    "redirects=none",
    "redirects=same-origin",
    "http=false&request_headers=accept",
  ]) {
    it(`${q} without http=true is 400 naming ${q.split("=")[0] === "http" ? "request_headers" : q.split("=")[0]}`, async () => {
      const r = httpRig();
      // Control: the token is on, so a refusal for "unrecognized" would be the wrong reason.
      assert.equal((await dep(r, "ok:v", "http=true")).status, 201);
      const res = await dep(r, "a:v", q);
      const b = await assertProblem(res, 400, "invalid-input");
      assert.doesNotMatch(String(b.detail), /unrecognized/);
      assert.equal((await stored(r)).length, 1, "only the control was stored");
    });
  }
  for (const q of ["http=TRUE", "http=1", "http=yes", "http=", "http=true&http=true"]) {
    it(`${q} is 400 naming http`, async () => {
      const r = httpRig();
      const b = await refusedDeploy(r, await dep(r, "a:v", q), "http");
      assert.doesNotMatch(String(b.detail), /unrecognized/);
    });
  }
  it("http=false deploys a verb that is not an HTTP verb, with no httpVerb member", async () => {
    const r = httpRig();
    assert.equal((await dep(r, "a:v", "http=false")).status, 201);
    assert.equal(member(await entryFor(r, "a:v", "alice"), "httpVerb"), undefined);
  });
  for (const v of ["all", "SAME-ORIGIN", "", "none,same-origin"]) {
    it(`redirects=${v} is 400 naming redirects`, async () => {
      const r = httpRig();
      await refusedDeploy(r, await dep(r, "a:v", `http=true&redirects=${v}`), "redirects");
    });
  }
});

describe("deployment: an accessor name takes no redirect grant (H§http-deploy l.338-340)", () => {
  for (const name of ["get", "list", "set", "create", "update", "delete"]) {
    it(`${name} with redirects=same-origin is 400 naming redirects in the detail`, async () => {
      const r = httpRig();
      const b = await refusedDeploy(
        r,
        await dep(r, `a:${name}`, "http=true&redirects=same-origin", "function"),
        "redirects",
      );
      assert.ok(String(b.detail).includes("redirects"), String(b.detail));
    });
  }
  it("a pattern with {id} still names redirects", async () => {
    const r = httpRig();
    await refusedDeploy(
      r,
      await dep(r, "a/{id}:get", "http=true&redirects=same-origin", "function"),
      "redirects",
    );
  });
  it("without http=true, the redirects refusal still names redirects", async () => {
    const r = httpRig();
    await refusedDeploy(r, await dep(r, "a:get", "redirects=same-origin", "function"), "redirects");
  });
  for (const [label, route, q] of [
    ["no redirect grant", "a:get", "http=true"],
    ["redirects=none", "a:get", "http=true&redirects=none"],
    ["an empty segment", "a//:get", "http=true&redirects=same-origin"],
    ["no pattern or colon", "get", "http=true&redirects=same-origin"],
    ["a colon in the pattern", "a:b:get", "http=true&redirects=same-origin"],
    ["a brace segment", "{x}:get", "http=true&redirects=same-origin"],
    ["an @ segment", "a/@b:get", "http=true&redirects=same-origin"],
  ] as const) {
    it(`an accessor route refused for another reason (${label}) names verb`, async () => {
      const r = httpRig();
      const b = await refusedDeploy(r, await dep(r, route, q, "function"), "verb");
      assert.match(String(b.detail), /not a route/);
    });
  }
});

describe("deployment: calls of an HTTP verb (H§http-deploy l.341-344, ADR 0010 section 1)", () => {
  const calls = (...r: string[]) => `calls=${r.map(encodeURIComponent).join(",")}`;
  it("an HTTP action that calls a deployed action is 400 invalid-call-graph naming calls", async () => {
    const r = httpRig();
    await put(r, "t:v");
    const res = await dep(r, "h:v", `http=true&${calls("t:v")}`);
    const b = await assertProblem(res, 400, "invalid-call-graph");
    assert.ok(
      (b.errors as { source?: { parameter?: string } }[]).some(
        (e) => e.source?.parameter === "calls",
      ),
    );
    assert.equal(await entryFor(r, "h:v", "alice"), undefined);
  });
  it("the same holds for an HTTP function", async () => {
    const r = httpRig();
    await put(r, "t:v");
    await assertProblem(
      await dep(r, "h:v", `http=true&${calls("t:v")}`, "function"),
      400,
      "invalid-call-graph",
    );
  });
  it("an HTTP action's edge to a function, or to nothing yet, is recorded as a function edge", async () => {
    const r = httpRig();
    await put(r, "f:v", { kind: "function" });
    const res = await dep(r, "h:v", `http=true&${calls("f:v", "later:v")}`);
    assert.equal(res.status, 201, await res.clone().text());
    assert.deepEqual(member(await entryFor(r, "h:v", "alice"), "callGraph"), [
      { verb: "f:v", kind: "function" },
      { verb: "later:v", kind: "function" },
    ]);
    // The contrast: a plain action's edge to a route that resolves to nothing is an action edge.
    assert.equal((await dep(r, "p:v", calls("later:v"))).status, 201);
    assert.deepEqual(member(await entryFor(r, "p:v", "alice"), "callGraph"), [
      { verb: "later:v", kind: "action" },
    ]);
  });
});

describe("discovery and meta carry httpVerb (H§http-discovery l.707-735)", () => {
  it("lists the sorted names, produces first, and the grant, in discovery and in meta", async () => {
    const r = httpRig();
    const q =
      "http=true&request_headers=x-github-event,accept&produces=text/plain&http_produces=image/png,text/plain&redirects=same-origin";
    assert.equal((await dep(r, "a:v", q)).status, 201);
    const want = {
      requestHeaders: ["accept", "x-github-event"],
      requestQuery: [],
      produces: ["text/plain", "image/png"],
      redirects: "same-origin",
    };
    assert.deepEqual(member(await entryFor(r, "a:v", "alice"), "httpVerb"), want);
    const meta = (await (await r.call("GET", "/a:v/meta", { as: "alice" })).json()) as Record<
      string,
      unknown
    >;
    assert.deepEqual(member(meta, "httpVerb"), want);
    assert.deepEqual(
      (await stored(r))[0]?.declarations.httpVerb,
      { ...want, httpProduces: ["image/png", "text/plain"] },
      "the record stores the same, and http_produces as sent",
    );
  });
  it("deduplicates produces on the essence without case", async () => {
    const r = httpRig();
    await dep(
      r,
      "a:v",
      "http=true&produces=text/plain&http_produces=TEXT/Plain;charset=utf-8,Text/plain",
    );
    assert.deepEqual(
      (member(await entryFor(r, "a:v", "alice"), "httpVerb") as { produces: string[] }).produces,
      ["text/plain"],
    );
  });
  it("defaults produces to application/json and redirects to none", async () => {
    const r = httpRig();
    await dep(r, "a:v", "http=true&http_produces=text/plain");
    assert.deepEqual(member(await entryFor(r, "a:v", "alice"), "httpVerb"), {
      requestHeaders: [],
      requestQuery: [],
      produces: ["application/json", "text/plain"],
      redirects: "none",
    });
  });
  it("a verb that is not an HTTP verb has no httpVerb member", async () => {
    const r = httpRig();
    await dep(r, "a:v", "");
    assert.equal(member(await entryFor(r, "a:v", "alice"), "httpVerb"), undefined);
    assert.equal((await stored(r))[0]?.declarations.httpVerb, undefined);
  });
  it("PUT .../code keeps httpVerb, and a redeploy without http removes it (l.349-352)", async () => {
    const r = httpRig();
    await dep(r, "a:v", "http=true&request_headers=accept&redirects=same-origin");
    const before = member(await entryFor(r, "a:v", "alice"), "httpVerb");
    assert.ok(before, "deployed as an HTTP verb");
    const put1 = await putCode(r, "/a:v", { as: "alice", src: "export default () => 'meow'" });
    assert.equal(put1.status, 200, await put1.clone().text());
    assert.deepEqual(member(await entryFor(r, "a:v", "alice"), "httpVerb"), before);
    const redeploy = await dep(r, "a:v", "");
    assert.equal(redeploy.status, 200, await redeploy.clone().text());
    assert.equal(member(await entryFor(r, "a:v", "alice"), "httpVerb"), undefined);
  });
});

describe("a stored HTTP verb in a core that does not advertise the token (H§http-features l.224-232)", () => {
  const httpVerb = {
    requestHeaders: [],
    produces: ["application/octet-stream"],
    redirects: "none",
  };
  async function held() {
    const r = httpRig({ httpVerbs: null });
    const { putRaw } = await import("./invoke.helpers.ts");
    await putRaw(r, "a:v", { declarations: { kind: "action", httpVerb }, src: prog(["out", "x"]) });
    return r;
  }
  it("is 501 unsupported-feature naming verb-http-handler on HTTP, and the runner is not called", async () => {
    const r = await held();
    const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
    const b = await assertProblem(res, 501, "unsupported-feature");
    assert.match(String(b.detail), /verb-http-handler/);
    assert.equal(r.runner.calls.length, 0, "the verb did not run");
  });
  it("is 501 on core.invoke too", async () => {
    const r = await held();
    const res = await r.core.invoke("a:v", new Uint8Array(), { principal: who("alice") });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 501);
      assert.equal(res.code, "unsupported-feature");
      assert.match(String(res.detail), /verb-http-handler/);
    }
    assert.equal(r.runner.calls.length, 0);
  });
  it("is left out of discovery", async () => {
    const r = await held();
    assert.equal(await entryFor(r, "a:v", "alice"), undefined);
  });
  it("is served as before when the token is advertised (control)", async () => {
    const r = httpRig();
    const { putRaw } = await import("./invoke.helpers.ts");
    await putRaw(r, "a:v", { declarations: { kind: "action", httpVerb }, src: prog(["out", "x"]) });
    assert.ok(await entryFor(r, "a:v", "alice"));
  });
});

// ADR 0011 section 10 and ADR 0010 section 7 (#52): an HTTP verb lists request and response in
// capabilities.interfaces while the token is advertised; no other verb does.
describe("capabilities.interfaces of an HTTP verb (ADR 0011 section 10, #52)", () => {
  const HOST = "rest-act:plugin/host";
  const COMPOSE = "rest-act:plugin/compose";
  const OBJECT = "rest-act:plugin/object";
  const REQUEST = "rest-act:plugin/request";
  const RESPONSE = "rest-act:plugin/response";
  const listed = async (r: ReturnType<typeof httpRig>, route: string) => {
    const meta = (await (await r.call("GET", `/${route}/meta`, { as: "alice" })).json()) as Record<
      string,
      unknown
    >;
    const entry = await entryFor(r, route, "alice");
    const caps = (o: Record<string, unknown> | undefined) =>
      (member(o, "capabilities") as { interfaces?: unknown } | undefined)?.interfaces;
    assert.deepEqual(caps(meta), caps(entry), "discovery and meta list one thing");
    return caps(entry);
  };

  it("an HTTP verb lists request and response beside host and compose, sorted", async () => {
    const r = httpRig();
    assert.equal((await dep(r, "h:v", "http=true")).status, 201);
    assert.deepEqual(await listed(r, "h:v"), [COMPOSE, HOST, OBJECT, REQUEST, RESPONSE]);
  });

  it("without composition it lists host, request and response", async () => {
    const r = httpRig({ flags: IN_PROCESS });
    await dep(r, "h:v", "http=true");
    assert.deepEqual(await listed(r, "h:v"), [HOST, OBJECT, REQUEST, RESPONSE]);
  });

  it("a verb that is not an HTTP verb lists neither request nor response, with the token advertised", async () => {
    const r = httpRig();
    await dep(r, "p:v", "");
    await dep(r, "q:v", "http=false");
    assert.deepEqual(await listed(r, "p:v"), [COMPOSE, HOST, OBJECT]);
    assert.deepEqual(await listed(r, "q:v"), [COMPOSE, HOST, OBJECT]);
  });

  // Negative: a record written around the deploy cannot buy the two interfaces for a verb the core does not serve as
  // an HTTP verb, nor keep them once the token is gone.
  it("a stored interfaces naming request and response is replaced for a verb that is not an HTTP verb", async () => {
    const r = httpRig();
    await putRaw(r, "p:v", {
      declarations: { kind: "action", capabilities: { interfaces: [REQUEST, RESPONSE] } },
      src: prog(["out", "x"]),
    });
    assert.deepEqual(await listed(r, "p:v"), [COMPOSE, HOST, OBJECT]);
  });

  it("a stored HTTP verb lists neither where the token is not advertised (no httpVerbs option)", async () => {
    const r = httpRig({ httpVerbs: null });
    await putRaw(r, "h:v", {
      declarations: { kind: "action", httpVerb: {} },
      src: prog(["out", "x"]),
    });
    assert.ok(!((await serviceOf(r)).features as string[]).includes("verb-http-handler"));
    // Discovery leaves the verb out where the token is not advertised (H§http-features), so only meta shows it.
    assert.equal(await entryFor(r, "h:v", "alice"), undefined);
    const meta = (await (await r.call("GET", "/h:v/meta", { as: "alice" })).json()) as Record<
      string,
      unknown
    >;
    const caps = member(meta, "capabilities") as { interfaces?: unknown } | undefined;
    assert.deepEqual(caps?.interfaces, [COMPOSE, HOST, OBJECT]);
  });
});
