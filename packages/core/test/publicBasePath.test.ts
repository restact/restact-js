// #37: basePath routes, publicBasePath writes every URI reference the core emits (protocol draft, base-url,
// "Paths in messages"). The prefix comes from configuration only, never from a request header field.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composeStub, prog } from "./compose.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { makeCore, outOk, stubRunner } from "./helpers.ts";
import { put, putRaw } from "./invoke.helpers.ts";

type Rig = ReturnType<typeof rig>;

// Each case is [routing base, public base].
const SPLITS: [string, string][] = [
  ["", "/restact"],
  ["/api", "/pub"],
  ["/api/x", ""],
];

// Reads the ancestor's code through a descendant path, which makes the core name the ancestor in Content-Location.
async function inherited(r: Rig, headers: Record<string, string> = {}) {
  await put(r, "a:v", { src: "ANCESTOR" });
  const res = await r.call("GET", "/a/b:v/code", { as: "alice", headers });
  assert.equal(res.status, 200, "the inherited read is routed");
  assert.equal(await res.text(), "ANCESTOR");
  return res;
}

for (const [base, pub] of SPLITS) {
  describe(`basePath ${JSON.stringify(base)} with publicBasePath ${JSON.stringify(pub)}`, () => {
    it("writes the verb property's Content-Location with the public base", async () => {
      const r = rig({ basePath: base, publicBasePath: pub });
      const res = await inherited(r);
      assert.equal(res.headers.get("content-location"), `${pub}/v1/a:v/code`);
    });

    it("routes discovery at the routing base and no further", async () => {
      const r = rig({ basePath: base, publicBasePath: pub });
      const at = (p: string) =>
        r.core.fetch(new Request(`http://localhost${p}`, { headers: { "x-as": "alice" } }), {}, p);
      assert.equal((await at(`${base}/.well-known/restact`)).status, 200);
      // The public base is not a route of its own; it is only what references say.
      if (pub !== "" && pub !== base) {
        assert.notEqual((await at(`${pub}/.well-known/restact`)).status, 200);
      }
    });

    it("a request path with the public base in front of the routing base is not routed", async () => {
      const r = rig({ basePath: base, publicBasePath: pub });
      await put(r, "a:v", { src: "ANCESTOR" });
      if (pub === base || pub === "") return;
      const p = `${pub}${base}/v1/a/b:v/code`;
      const res = await r.core.fetch(
        new Request(`http://localhost${p}`, { headers: { "x-as": "alice" } }),
        {},
        p,
      );
      assert.notEqual(res.status, 200);
    });
  });
}

describe("publicBasePath defaults to basePath", () => {
  it("an absent option writes references with the routing base", async () => {
    const r = rig({ basePath: "/restact" });
    assert.equal((await inherited(r)).headers.get("content-location"), "/restact/v1/a:v/code");
  });

  it("an explicit empty string is not the same as absent", async () => {
    const r = rig({ basePath: "/restact", publicBasePath: "" });
    assert.equal((await inherited(r)).headers.get("content-location"), "/v1/a:v/code");
  });

  it("an explicit equal value changes nothing", async () => {
    const r = rig({ basePath: "/restact", publicBasePath: "/restact" });
    assert.equal((await inherited(r)).headers.get("content-location"), "/restact/v1/a:v/code");
  });
});

describe("publicBasePath is validated at construction with basePath's grammar", () => {
  const bad: unknown[] = [
    "restact", // no leading slash
    "/restact/", // trailing slash
    "/a//b", // empty segment
    "/a/./b",
    "/a/..",
    "/a/%2e%2e",
    "/a b",
    "/a?x=1",
    "/a#f",
    "https://evil.example/x",
    "//evil.example",
    5,
    null,
    {},
  ];
  for (const v of bad) {
    it(`refuses ${JSON.stringify(v)} as createCore refuses an invalid basePath`, () => {
      assert.throws(
        () => makeCore({ publicBasePath: v } as never),
        (e: unknown) => e instanceof TypeError && /publicBasePath/.test(e.message),
      );
    });
  }

  it("accepts the grammar's valid forms", () => {
    for (const v of ["", "/", "/restact", "/a/b", "/a:b", "/%7Ex"]) {
      // "/" is not a valid basePath either (a trailing empty segment), so it must be refused alike.
      if (v === "/") {
        assert.throws(() => makeCore({ basePath: v } as never), TypeError);
        assert.throws(() => makeCore({ publicBasePath: v } as never), TypeError);
      } else {
        assert.doesNotThrow(() => makeCore({ publicBasePath: v } as never), v);
      }
    }
  });
});

describe("the prefix is never read from a request header field", () => {
  const FIELDS: [string, string][] = [
    ["x-forwarded-prefix", "/evil"],
    ["x-forwarded-path", "/evil"],
    ["x-forwarded-uri", "/evil/v1/a/b:v/code"],
    ["x-original-url", "/evil/v1/a/b:v/code"],
    ["x-script-name", "/evil"],
    ["x-forwarded-host", "evil.example"],
    ["forwarded", 'for=1.2.3.4;host=evil.example;prefix="/evil"'],
  ];
  for (const [name, value] of FIELDS) {
    it(`${name} does not change a reference (split base)`, async () => {
      const r = rig({ basePath: "", publicBasePath: "/restact" });
      const res = await inherited(r, { [name]: value });
      assert.equal(res.headers.get("content-location"), "/restact/v1/a:v/code");
    });

    it(`${name} does not change a reference (default base)`, async () => {
      const r = rig({ basePath: "/restact" });
      const res = await inherited(r, { [name]: value });
      assert.equal(res.headers.get("content-location"), "/restact/v1/a:v/code");
    });
  }
});

describe("an HTTP verb's own Location is the verb's, whatever the public base", () => {
  const HTTP = { requestHeaders: [], produces: ["text/plain"], redirects: "same-origin" };
  it("a 303 keeps Location /x, with no public base added", async () => {
    let ran = 0;
    const runner = Object.assign(
      stubRunner((c) => {
        ran++;
        const i = c.opts.imports as {
          response: { setStatus(n: number): void; setHeader(n: string, v: string): void };
        };
        i.response.setStatus(303);
        i.response.setHeader("Location", "/x");
        return outOk("");
      }),
      { asyncImports: true, preempts: true, httpFrames: true },
    );
    const r = rig({ runner, httpVerbs: {}, basePath: "", publicBasePath: "/restact" });
    await putRaw(r, "a/b:h", { declarations: { kind: "action", httpVerb: HTTP } });
    const res = await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
    assert.equal(ran, 1, "the verb ran");
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/x");
  });
});

describe("MCP stays on the routing base", () => {
  it("tools/call invoke_verb works at <base>/mcp when the public base differs", async () => {
    const runner = Object.assign(composeStub(), { httpFrames: true });
    const r = rig({ runner, mcp: true, basePath: "", publicBasePath: "/restact" });
    await put(r, "a:v", { src: prog(["out", "ok"]) });
    const call = (p: string) =>
      r.core.fetch(
        new Request(`http://localhost${p}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-as": "alice" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "invoke_verb", arguments: { route: "a:v" } },
          }),
        }),
        {},
        null,
      );
    const ok = await call("/mcp");
    assert.equal(ok.status, 200);
    const out = (await ok.json()) as { result?: { isError?: boolean }; error?: unknown };
    assert.equal(out.error, undefined);
    assert.ok(out.result, "invoke_verb through the internal request reached the verb");
    assert.notEqual(out.result.isError, true);
    // The public base is not a route: /restact/mcp is no endpoint here.
    assert.notEqual((await call("/restact/mcp")).status, 200);
  });
});

// Pins what the core emits today, so a new reference added without the public base fails here. A response may carry
// Content-Location (verb property reads) and, for an HTTP verb, the verb's own Location; nothing else is a reference.
describe("the core emits no other URI reference", () => {
  it("no response header or body string names a route without the public base", async () => {
    const r = rig({ basePath: "", publicBasePath: "/restact" });
    await put(r, "a:v", { src: "S" });
    const reads: [string, string][] = [
      ["GET", "/a/b:v/code"],
      ["GET", "/a/b:v/meta"],
      ["GET", "/a/b:v/policy"],
      ["GET", "/a:v/meta"],
      ["GET", "/a"],
      ["GET", "/nope"],
      ["GET", "/modules"],
    ];
    const seen: string[] = [];
    const walk = (v: unknown) => {
      if (typeof v === "string") seen.push(v);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    for (const [m, p] of reads) {
      const res = await r.call(m, p, { as: "alice" });
      for (const f of ["link", "location", "refresh"]) {
        assert.equal(res.headers.get(f), null, `${m} ${p} sent ${f}`);
      }
      const cl = res.headers.get("content-location");
      if (cl !== null) assert.ok(cl.startsWith("/restact/v1/"), `Content-Location ${cl}`);
      const text = await res.text();
      try {
        walk(JSON.parse(text));
      } catch {
        // a code or text body is not a reference carrier
      }
    }
    const disc = await r.core.fetch(
      new Request("http://localhost/.well-known/restact", { headers: { "x-as": "alice" } }),
      {},
      "/.well-known/restact",
    );
    assert.equal(disc.status, 200);
    walk(await disc.json());
    const refs = seen.filter((s) => /^\/(v1|restact|\.well-known)(\/|$)/.test(s));
    assert.deepEqual(refs, [], "a body string that is a URI reference must carry the public base");
  });
});
