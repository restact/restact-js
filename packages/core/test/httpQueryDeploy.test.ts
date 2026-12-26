// Declared query parameters of an HTTP verb (#689): the token, the deploy parameter, the stored record, discovery and
// the warning. H§ names a section of draft-byrd-restact-http-verbs-00.md.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbStore } from "../src/index.ts";
import { prog } from "./compose.helpers.ts";
import { deploy, entryFor, member, putCode } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { dep, hput, httpRig, serviceOf, stored } from "./http.helpers.ts";
import { declared, got, OK, read, reads, refusedQuery } from "./httpQuery.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { refused } from "./unknownQuery.helpers.ts";
import {
  metaOf,
  PATH,
  putRef,
  query,
  ROUTE,
  refused as refusedGate,
  verbRecord,
  dep as whDep,
  whRig,
} from "./webhook.helpers.ts";
import { send as deliver, PATH as HOOK, pipeRig, ready } from "./webhookPipeline.helpers.ts";

const q = (value: string) => `http=true&request_query=${value}`;
const shown = async (r: Parameters<typeof entryFor>[0], route = "a:v") => {
  const meta = (await (await r.call("GET", `/${route}/meta`, { as: "alice" })).json()) as Record<
    string,
    unknown
  >;
  const entry = member(await entryFor(r, route, "alice"), "httpVerb");
  assert.deepEqual(member(meta, "httpVerb"), entry, "discovery and meta show one thing");
  return (entry as { requestQuery?: unknown } | undefined)?.requestQuery;
};
const call = (r: ReturnType<typeof httpRig>, qs: string) =>
  r.call("POST", `/a:v${qs}`, { as: "alice", body: "x" });

describe("the token (H§http-features)", () => {
  it("verb-http-query is listed exactly when verb-http-handler is", async () => {
    const on = (await serviceOf(httpRig())).features as string[];
    assert.ok(on.includes("verb-http-query"), on.join(","));
    const off = (await serviceOf(httpRig({ httpVerbs: null }))).features as string[];
    assert.ok(!off.includes("verb-http-query"));
  });

  it("requires=verb-http-query is 501 without httpVerbs and 201 with it", async () => {
    const off = httpRig({ httpVerbs: null });
    await assertProblem(
      await dep(off, "a:v", "requires=verb-http-query"),
      501,
      "unsupported-feature",
    );
    const res = await dep(httpRig(), "a:v", "requires=verb-http-query");
    assert.equal(res.status, 201, await res.clone().text());
  });

  // Guard.
  it("without httpVerbs, request_query is an unrecognized parameter", async () => {
    const r = httpRig({ httpVerbs: null });
    const b = await assertProblem(await dep(r, "a:v", "request_query=tag"), 400, "invalid-input");
    assert.match(String(b.detail), /unrecognized parameter request_query/);
    assert.deepEqual(await stored(r), []);
  });
});

describe("request_query at deploy (H§http-deploy)", () => {
  for (const [what, query_] of [
    ["no http", "request_query=tag"],
    ["http=false", "http=false&request_query=tag"],
    ["no http and an empty value", "request_query="],
  ] as const) {
    it(`${what}: 400 naming request_query`, async () => {
      const r = httpRig();
      await refusedQuery(r, await dep(r, "a:v", query_));
    });
  }

  const bad: [string, string][] = [
    ["input", "input"],
    ["access_token", "access_token"],
    ["a reserved _ name", "_x"],
    ["a bare _", "_"],
    ["a reserved name beside a good one", "tag,_cascade"],
    ["a space inside", "a%20b"],
    ["a leading space", "%20tag"],
    ["a trailing space", "tag%20"],
    ["a + that decodes to a space", "a+b"],
    ["an encoded +", "a%2Bb"],
    ["a slash", "a%2Fb"],
    ["a non-ASCII letter", "%C3%A9"],
    ["a * inside a name", "a*"],
    ["two stars in one entry", "**"],
    ["an empty entry", "a,,b"],
    ["a trailing comma", "tag,"],
    ["a leading comma", ",tag"],
    ["a comma alone", ","],
    ["65 characters", "n".repeat(65)],
  ];
  for (const [what, value] of bad) {
    it(`${what} is 400 naming request_query and stores nothing`, async () => {
      const r = httpRig();
      await refusedQuery(r, await dep(r, "a:v", q(value)));
    });
  }

  it("every unreserved character, 64 of them, and names that differ from a reserved one by case", async () => {
    const r = httpRig();
    const long = "n".repeat(64);
    const res = await dep(r, "a:v", q(`Az09._~-,${long},Input,ACCESS_TOKEN,a_`));
    assert.equal(res.status, 201, await res.clone().text());
    assert.deepEqual(await declared(r), ["Az09._~-", long, "Input", "ACCESS_TOKEN", "a_"]);
  });

  const stores: [string, string, string[]][] = [
    ["the order declared, * last", "b,*,a", ["b", "a", "*"]],
    ["a duplicate kept once", "b,a,b,*,a,*", ["b", "a", "*"]],
    ["* alone", "*", ["*"]],
    ["an empty value", "", []],
    ["a percent-encoded name, decoded", "%74ag", ["tag"]],
  ];
  for (const [what, value, want] of stores) {
    it(`stores ${what}`, async () => {
      const r = httpRig();
      const res = await dep(r, "a:v", q(value));
      assert.equal(res.status, 201, await res.clone().text());
      assert.deepEqual(await declared(r), want);
      assert.deepEqual(await shown(r), want);
    });
  }

  it("an HTTP verb deployed without it declares []", async () => {
    const r = httpRig();
    assert.equal((await dep(r, "a:v", "http=true")).status, 201);
    assert.deepEqual(await declared(r), []);
    assert.deepEqual(await shown(r), []);
  });

  const names = (n: number) => Array.from({ length: n }, (_, i) => `n${i}`);
  it("16 names and * are accepted", async () => {
    const r = httpRig();
    const res = await dep(r, "a:v", q([...names(16), "*"].join(",")));
    assert.equal(res.status, 201, await res.clone().text());
    assert.deepEqual(await declared(r), [...names(16), "*"]);
  });
  for (const [what, list] of [
    ["17 names", names(17)],
    ["16 names and one of them again", [...names(16), "n0"]],
    // The count is judged before any entry.
    ["16 names and one that is refused", [...names(16), "_x"]],
  ] as const) {
    it(`${what}: 400 saying the count`, async () => {
      const r = httpRig();
      const b = await refusedQuery(r, await dep(r, "a:v", q(list.join(","))));
      assert.match(String(b.detail), /\b16\b/);
    });
  }

  it("a redeploy without it declares none; PUT code keeps it (H§http-deploy)", async () => {
    const r = httpRig();
    await hput(r, "a:v", read("tag"), "request_query=tag");
    const put = await putCode(r, "/a:v", { as: "alice", src: prog(...read("tag"), ...OK) });
    assert.equal(put.status, 200, await put.clone().text());
    assert.deepEqual(await shown(r), ["tag"]);
    assert.equal((await call(r, "?tag=1")).status, 200);
    assert.deepEqual(reads(r), got("1", "1"));
    assert.equal((await dep(r, "a:v", "http=true")).status, 200);
    assert.deepEqual(await shown(r), []);
    await refused(await call(r, "?tag=SENT"), "tag", ":v");
  });
});

describe("request_query on a verb with verify: no scheme signs the query (H§http-verify)", () => {
  const says = (b: Record<string, unknown>) => {
    assert.doesNotMatch(String(b.detail), /unrecognized parameter/);
    for (const word of [/sign/i, /body/i, /quer/i]) assert.match(String(b.detail), word);
    assert.deepEqual(
      (b.errors as { source?: { parameter?: string } }[] | undefined)?.map(
        (e) => e.source?.parameter,
      ),
      ["request_query"],
    );
  };
  const gated = async () => {
    const r = whRig();
    await putRef(r);
    const res = await whDep(r);
    assert.equal(res.status, 201, await res.clone().text());
    return r;
  };

  for (const value of ["tag", "*"]) {
    it(`verify and request_query=${value} in one deploy: 400, nothing stored`, async () => {
      const r = whRig();
      await putRef(r);
      const res = await whDep(r, { over: { request_query: value } });
      says(await refusedGate(r, res, 400, "invalid-input"));
    });

    it(`a redeploy that keeps the stored verify, with request_query=${value}: 400, unchanged`, async () => {
      const r = await gated();
      const before = await verbRecord(r);
      const res = await deploy(r, ROUTE, {
        as: "alice",
        query: query({ http: "true", exec: "public", request_query: value }),
        src: prog(["out", "new"]),
      });
      says(await assertProblem(res, 400, "invalid-input"));
      assert.deepEqual(await verbRecord(r), before);
    });
  }

  // A record another host wrote, holding both.
  const foreign = async (requestQuery: string[]) => {
    const r = await gated();
    const rec = (await verbRecord(r)) as NonNullable<Awaited<ReturnType<typeof verbRecord>>>;
    const { version, ...bare } = rec;
    const decl = rec.declarations as Record<string, unknown>;
    const httpVerb = { ...(decl.httpVerb as object), requestQuery };
    await r.innerVerbs.put?.({ ...bare, declarations: { ...decl, httpVerb } }, version);
    return r;
  };
  for (const [what, write] of [
    ["PUT code", (r: ReturnType<typeof whRig>) => putCode(r, PATH, { as: "alice" })],
    [
      "a redeploy that leaves out http",
      (r: ReturnType<typeof whRig>) =>
        deploy(r, ROUTE, { as: "alice", query: "exec=public", src: prog(["out", "new"]) }),
    ],
  ] as const) {
    it(`${what} over a stored record with both: 400, unchanged`, async () => {
      const r = await foreign(["tag"]);
      const before = await verbRecord(r);
      says(await assertProblem(await write(r), 400, "invalid-input"));
      assert.deepEqual(await verbRecord(r), before);
    });
  }

  it("an empty request_query is accepted beside verify", async () => {
    const r = whRig();
    await putRef(r);
    const res = await whDep(r, { over: { request_query: "" } });
    assert.equal(res.status, 201, await res.clone().text());
    const hv = (await metaOf(r)).httpVerb as { requestQuery?: unknown };
    assert.deepEqual(hv.requestQuery, []);
  });

  it("verify=none with request_query clears the gate and declares the name", async () => {
    const r = await gated();
    const res = await deploy(r, ROUTE, {
      as: "alice",
      query: "http=true&verify=none&exec=public&request_query=tag",
      src: prog(["out", "new"]),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const hv = (await metaOf(r)).httpVerb as Record<string, unknown>;
    assert.deepEqual(hv.requestQuery, ["tag"]);
    assert.equal(hv.verify, undefined);
  });

  it("a stored record with verify declares none, whatever it holds: discovery [] and a delivery is 400", async () => {
    const r = pipeRig();
    await ready(r);
    const rec = (await r.innerVerbs.get("a/b", "v")) as NonNullable<
      Awaited<ReturnType<typeof verbRecord>>
    >;
    const { version, ...bare } = rec;
    const decl = rec.declarations as Record<string, unknown>;
    const httpVerb = { ...(decl.httpVerb as object), requestQuery: ["tag", "*"] };
    await r.innerVerbs.put?.({ ...bare, declarations: { ...decl, httpVerb } }, version);
    const hv = (await metaOf(r)).httpVerb as { requestQuery?: unknown };
    assert.deepEqual(hv.requestQuery, []);
    await refused(await deliver(r, { path: `${HOOK}?tag=SENT` }), "tag", ":v");
    assert.equal(r.runs.length, 0);
    assert.equal(r.rec.claims.length, 0);
  });
});

describe("a stored record is read defensively", () => {
  const HTTP = { requestHeaders: [], produces: ["text/plain"], redirects: "none" };
  const stale = async (httpVerb: object) => {
    const r = httpRig();
    await putRaw(r, "a:v", {
      declarations: { kind: "action", httpVerb },
      src: prog(...read("tag"), ...OK),
    });
    return r;
  };

  it("a verb stored before the member existed runs, refuses every name, and shows []", async () => {
    const r = await stale(HTTP);
    assert.deepEqual(await shown(r), []);
    for (const name of ["tag", "x"]) await refused(await call(r, `?${name}=SENT`), name, ":v");
    assert.equal(r.runner.calls.length, 0);
    assert.equal((await call(r, "")).status, 200);
  });

  it("control: a stored declared name is taken and read", async () => {
    const r = await stale({ ...HTTP, requestQuery: ["tag"] });
    assert.equal((await call(r, "?tag=1")).status, 200);
    assert.deepEqual(reads(r), got("1", "1"));
  });

  for (const [what, requestQuery] of [
    ["a string", "tag"],
    ["a number", 7],
    ["an object", { 0: "tag", length: 1 }],
    ["null", null],
  ] as const) {
    it(`a requestQuery that is ${what} declares none`, async () => {
      const r = await stale({ ...HTTP, requestQuery });
      assert.deepEqual(await shown(r), []);
      await refused(await call(r, "?tag=SENT"), "tag", ":v");
      assert.equal(r.runner.calls.length, 0);
    });
  }

  it("an entry a deploy would refuse is dropped, so a stored _x, input or access_token is never declared", async () => {
    const r = await stale({
      ...HTTP,
      requestQuery: ["_x", "input", "access_token", "a b", "", 5, null, "n".repeat(65), "tag", "*"],
    });
    assert.deepEqual(await shown(r), ["tag", "*"]);
    for (const name of ["_x", "input", "access_token"])
      await refused(await call(r, `?${name}=SENT`), name, ":v");
    assert.equal(r.runner.calls.length, 0);
    assert.equal((await call(r, "?tag=1")).status, 200);
  });

  it("a requestQuery getter that throws declares none", async () => {
    let hits = 0;
    const fix = <T extends { declarations: unknown }>(h: T): T => {
      const d = h.declarations as { kind: string; httpVerb: object };
      const httpVerb = Object.defineProperty({ ...d.httpVerb }, "requestQuery", {
        enumerable: true,
        get: () => {
          hits++;
          throw new Error("trap requestQuery");
        },
      });
      return { ...h, declarations: { ...d, httpVerb } };
    };
    const r = httpRig({
      verbs: (v) =>
        ({
          ...v,
          list: (...a: Parameters<VerbStore["list"]>) => {
            const page = v.list(...a) as Awaited<ReturnType<VerbStore["list"]>>;
            return { ...page, items: page.items.map(fix) };
          },
          candidates: (p: string, n: string) =>
            (v.candidates(p, n) as { declarations: unknown }[]).map(fix),
          get: (p: string, n: string) => {
            const rec = v.get(p, n) as { declarations: unknown } | undefined;
            return rec && fix(rec);
          },
        }) as VerbStore,
    });
    await putRaw(r, "a:v", {
      declarations: { kind: "action", httpVerb: HTTP },
      src: prog(...OK),
    });
    assert.deepEqual(await shown(r), []);
    await refused(await call(r, "?tag=SENT"), "tag", ":v");
    assert.equal((await call(r, "")).status, 200);
    assert.ok(hits > 0, "the getter was read");
  });
});

describe("a shared link that gains a parameter: the deploy warns (#689)", () => {
  const warnings = async (r: ReturnType<typeof httpRig>, query_: string, kind = "function") => {
    const res = await dep(r, "a:v", query_, kind);
    assert.equal(res.status, 201, await res.clone().text());
    return ((await res.json()) as { warnings?: string[] }).warnings ?? [];
  };
  const HTML = "http=true&produces=text/html";

  for (const [what, query_] of [
    ["produces=text/html", HTML],
    ["http_produces=text/html", "http=true&http_produces=text/html"],
    ["text/html by essence", "http=true&produces=Text%2FHTML%3Bcharset%3Dutf-8"],
    ["declared names and no *", `${HTML}&request_query=tag`],
  ] as const) {
    it(`a function with ${what} is warned`, async () => {
      const [w, ...rest] = await warnings(httpRig(), query_);
      assert.equal(rest.length, 0);
      for (const word of [/request_query/, /\*/, /400/]) assert.match(String(w), word);
    });
  }

  it("beside another warning", async () => {
    const r = httpRig({ runsAsOwner: true });
    const w = await warnings(r, `${HTML}&runs_as=owner&exec=public`);
    assert.equal(w.length, 2, JSON.stringify(w));
    assert.ok(w.some((x) => /request_query/.test(x)));
  });

  // Guards: each is the same upload with one reason to warn taken away.
  for (const [what, query_, kind] of [
    ["*", `${HTML}&request_query=*`, "function"],
    ["* beside a name", `${HTML}&request_query=tag,*`, "function"],
    ["an action", HTML, "action"],
    ["no http", "produces=text/html", "function"],
    ["another type", "http=true&produces=text/plain", "function"],
  ] as const) {
    it(`${what}: no warning`, async () => {
      assert.deepEqual(await warnings(httpRig(), query_, kind), []);
    });
  }
});
