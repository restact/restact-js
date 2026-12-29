// #37: basePath routes, publicBasePath writes every URI reference the core emits (protocol draft, base-url,
// "Paths in messages"). The prefix comes from configuration only, never from a request header field.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calls, composeStub, prog } from "./compose.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { makeCore, outOk, stubRunner } from "./helpers.ts";
import { put, putFn, putRaw, who } from "./invoke.helpers.ts";

type McpItem = { resource?: { uri: string } };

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
      assert.equal(res.headers.get("content-location"), `${pub}/act/a:v/code`);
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
      const p = `${pub}${base}/act/a/b:v/code`;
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
    assert.equal((await inherited(r)).headers.get("content-location"), "/restact/act/a:v/code");
  });

  it("an explicit empty string is not the same as absent", async () => {
    const r = rig({ basePath: "/restact", publicBasePath: "" });
    assert.equal((await inherited(r)).headers.get("content-location"), "/act/a:v/code");
  });

  it("an explicit equal value changes nothing", async () => {
    const r = rig({ basePath: "/restact", publicBasePath: "/restact" });
    assert.equal((await inherited(r)).headers.get("content-location"), "/restact/act/a:v/code");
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
    ["x-forwarded-uri", "/evil/act/a/b:v/code"],
    ["x-original-url", "/evil/act/a/b:v/code"],
    ["x-script-name", "/evil"],
    ["x-forwarded-host", "evil.example"],
    ["forwarded", 'for=1.2.3.4;host=evil.example;prefix="/evil"'],
  ];
  for (const [name, value] of FIELDS) {
    it(`${name} does not change a reference (split base)`, async () => {
      const r = rig({ basePath: "", publicBasePath: "/restact" });
      const res = await inherited(r, { [name]: value });
      assert.equal(res.headers.get("content-location"), "/restact/act/a:v/code");
    });

    it(`${name} does not change a reference (default base)`, async () => {
      const r = rig({ basePath: "/restact" });
      const res = await inherited(r, { [name]: value });
      assert.equal(res.headers.get("content-location"), "/restact/act/a:v/code");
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

describe("a verb's relative Location carries the public base", () => {
  const CASES: [string, string | undefined][] = [
    ["", "/restact"],
    ["/restact", ""],
    ["/api", "/pub"],
    ["/restact", undefined],
  ];
  async function placed(base: string, pub: string | undefined) {
    const runner = Object.assign(composeStub(), { httpFrames: true });
    const r = rig({
      runner,
      httpVerbs: {},
      mcp: true,
      basePath: base,
      ...(pub === undefined ? {} : { publicBasePath: pub }),
    });
    await put(r, "orders:place", {
      src: prog(["res", "status", 201], ["res", "field", "Location", "orders/17"], ["out", "x"]),
      query: "http=true",
    });
    return (path: string, headers: Record<string, string>, body: string) =>
      r.core.fetch(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "x-as": "alice", ...headers },
          body,
        }),
        {},
        path,
      );
  }
  for (const [base, pub] of CASES) {
    const label = `basePath ${JSON.stringify(base)}, publicBasePath ${JSON.stringify(pub)}`;
    const want = `${pub ?? base}/act/orders/17`;
    it(`over HTTP: ${label}`, async () => {
      const post = await placed(base, pub);
      for (const headers of [{}, { "x-forwarded-prefix": "/evil" }] as Record<string, string>[]) {
        const res = await post(`${base}/act/orders:place`, headers, "x");
        assert.equal(res.status, 201, await res.clone().text());
        assert.equal(res.headers.get("location"), want);
      }
    });

    it(`through MCP call_action: ${label}`, async () => {
      const post = await placed(base, pub);
      const res = await post(
        `${base}/mcp`,
        { "content-type": "application/json" },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "call_action", arguments: { route: "orders:place" } },
        }),
      );
      const { result } = (await res.json()) as {
        result: {
          content: { text?: string }[];
          structuredContent?: { location?: string };
          _meta?: { "restact/http-response"?: { location?: string } };
        };
      };
      assert.equal(result.structuredContent?.location, want, JSON.stringify(result));
      assert.equal(result._meta?.["restact/http-response"]?.location, want);
      assert.equal(result.content[0]?.text, `the verb answered 201; Location: ${want}`);
    });
  }
});

describe("host.apiRoot() is the public base path followed by /act, in every frame", () => {
  // [routing base, public base (absent: the routing base), the value]
  const CASES: [string, string | undefined, string][] = [
    ["", "/restact", "/restact/act"],
    ["/restact", "", "/act"],
    ["", undefined, "/act"],
    ["/restact", undefined, "/restact/act"],
    ["/api", "/pub", "/pub/act"],
  ];
  const FORGED = {
    "x-forwarded-prefix": "/evil",
    "x-forwarded-host": "evil.example",
    host: "evil.example",
  };
  for (const [base, pub, want] of CASES) {
    it(`basePath ${JSON.stringify(base)}, publicBasePath ${JSON.stringify(pub)}: ${want}`, async () => {
      const runner = Object.assign(composeStub(), { httpFrames: true });
      const r = rig({
        runner,
        httpVerbs: {},
        mcp: true,
        publicOrigin: "https://pub.example",
        basePath: base,
        ...(pub === undefined ? {} : { publicBasePath: pub }),
      });
      await putFn(r, "a:child", {
        src: prog(["host", "apiRoot"], ["out", "c"]),
        query: "http=true",
      });
      await put(r, "a:root", {
        src: prog(["host", "apiRoot"], ["call", "a:child"]),
        query: `${calls("a:child")}&http=true`,
      });
      const post = (path: string, headers: Record<string, string>, body: string) =>
        r.core.fetch(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "x-as": "alice", ...headers },
            body,
          }),
          {},
          path,
        );
      const values = () => runner.seen.splice(0).map((s) => s.value);

      for (const headers of [{}, FORGED] as Record<string, string>[]) {
        for (const path of ["/act/a:root", "/act/a/b:root"]) {
          assert.equal((await post(`${base}${path}`, headers, "x")).status, 200, path);
          assert.deepEqual(values(), [want, want], `${path}: the root and the composed call`);
        }
        const res = await post(
          `${base}/mcp`,
          { "content-type": "application/json", ...headers },
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "call_action", arguments: { route: "a:root" } },
          }),
        );
        assert.equal(res.status, 200);
        assert.deepEqual(values(), [want, want], "through MCP call_action");
      }
      const out = await r.core.invoke("a:root", new Uint8Array(), { principal: who("alice") });
      assert.equal(out.ok, true, "core.invoke");
      assert.deepEqual(values(), [want, want], "through core.invoke");
    });
  }

  // #939: ambient, so http=true, the kind and httpVerbs change neither whether it answers nor the value.
  for (const [name, httpVerbs, http] of [
    ["an HTTP verb", {}, "http=true"],
    ["a plain verb", {}, ""],
    ["a verb on a core without httpVerbs", undefined, ""],
  ] as const) {
    it(`${name}: a function, an action and a composed plain child read one value, whatever the caller forwards`, async () => {
      const runner = Object.assign(composeStub(), { httpFrames: true });
      const r = rig({
        runner,
        ...(httpVerbs ? { httpVerbs } : {}),
        basePath: "/api",
        publicBasePath: "/pub",
      });
      await putFn(r, "a:child", { src: prog(["host", "apiRoot"], ["out", "c"]) });
      const src = prog(["host", "apiRoot"], ["call", "a:child"]);
      const query = [calls("a:child"), http].filter(Boolean).join("&");
      await putFn(r, "a:fn", { src, query });
      await put(r, "a:act", { src, query });
      for (const [method, route] of [
        ["GET", "a:fn"],
        ["POST", "a:act"],
      ] as const) {
        for (const headers of [{}, FORGED] as Record<string, string>[]) {
          const p = `/api/act/${route}`;
          const res = await r.core.fetch(
            new Request(`http://localhost${p}`, {
              method,
              headers: { "x-as": "alice", ...headers },
              ...(method === "POST" ? { body: "x" } : {}),
            }),
            {},
            p,
          );
          assert.equal(res.status, 200, `${route}: ${await res.clone().text()}`);
          assert.deepEqual(
            runner.seen.splice(0).map((s) => s.value),
            ["/pub/act", "/pub/act"],
            route,
          );
        }
      }
    });
  }

  it("a frame that runs as its verb's owner reads the same value", async () => {
    const runner = Object.assign(composeStub(), { httpFrames: true });
    const r = rig({ runner, runsAsOwner: true, basePath: "/api", publicBasePath: "/pub" });
    await putRaw(r, "k:v", {
      owner: "alice",
      codeBy: "alice",
      policy: { execute: ["public"] },
      src: prog(["host", "apiRoot"], ["out", "ok"]),
      declarations: { kind: "action", runsAs: "owner", runsAsBy: "alice" },
    });
    const res = await r.core.fetch(
      new Request("http://localhost/api/act/k:v", {
        method: "POST",
        headers: { "x-as": "bob" },
        body: "x",
      }),
      {},
      "/api/act/k:v",
    );
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(
      runner.seen.map((s) => s.value),
      ["/pub/act"],
    );
  });
});

describe("MCP stays on the routing base", () => {
  it("tools/call call_action works at <base>/mcp when the public base differs", async () => {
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
            params: { name: "call_action", arguments: { route: "a:v" } },
          }),
        }),
        {},
        null,
      );
    const ok = await call("/mcp");
    assert.equal(ok.status, 200);
    const out = (await ok.json()) as { result?: { isError?: boolean }; error?: unknown };
    assert.equal(out.error, undefined);
    assert.ok(out.result, "call_action through the internal request reached the verb");
    assert.notEqual(out.result.isError, true);
    // The public base is not a route: /restact/mcp is no endpoint here.
    assert.notEqual((await call("/restact/mcp")).status, 200);
  });
});

// Pins what the core emits today, so a new reference added without the public base fails here. A response may carry
// Content-Location (verb property reads) and, for an HTTP verb, the verb's own Location; an MCP binary result carries
// a resource uri. Nothing else is a reference.
// A reference is a body or header string that is a path or an absolute URL; it is wrong when its path is a route
// (/act, /.well-known, /mcp) with no public prefix in front. A reference under /restact is the correct form.
const ROUTE_REF = /^(?:https?:\/\/[^/\s]+)?\/(?:act|\.well-known|mcp)(?:[/:?#]|$)/;
const bare = (strings: string[]) => strings.filter((x) => ROUTE_REF.test(x));

async function mcp(r: Rig, name: string, args: Record<string, string>) {
  const res = await r.core.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "x-as": "alice" },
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
  assert.equal(res.status, 200);
  return (await res.json()) as { result?: { content: McpItem[] }; error?: unknown };
}

describe("the core emits no other URI reference", () => {
  it("no response header or body string names a route without the public base", async () => {
    const r = rig({ mcp: true, basePath: "", publicBasePath: "/restact" });
    // A binary non-image output makes call_action answer an embedded resource, the one MCP reference carrier.
    await put(r, "a:v", { src: "S", query: "produces=application%2Fx-thing" });
    r.stub.handler = () => outOk(new Uint8Array([0xff, 0xfe, 0x89, 0x00]));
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
      if (cl !== null) assert.ok(cl.startsWith("/restact/act/"), `Content-Location ${cl}`);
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
    // The MCP results carry the same references; walk every string of each, resource uris included.
    for (const [name, args] of [
      ["list_verbs", {}],
      ["get_object", { path: "/a" }],
      ["get_object", { path: "/nope" }],
      ["call_action", { route: "a:v" }],
    ] as [string, Record<string, string>][]) {
      const out = await mcp(r, name, args);
      assert.ok(out.result, `${name} answered a result`);
      walk(out.result);
    }
    assert.ok(
      seen.some((x) => x.endsWith("/act/a:v")),
      "the MCP resource uri was among the scanned strings",
    );
    assert.deepEqual(
      bare(seen),
      [],
      "a body string that is a URI reference must carry the public base",
    );
  });

  // The scan above would pass on a core that emits nothing; this pins that its pattern sees a bare reference.
  it("the scan pattern flags a bare path and a bare absolute URL and accepts a public one", () => {
    assert.deepEqual(
      bare(["/act/a:v", "http://h/act/a:v", "/restact/act/a:v", "http://h/restact/act/a:v"]),
      ["/act/a:v", "http://h/act/a:v"],
    );
  });
});

describe("MCP resource uri is an emitted reference and carries the public base", () => {
  it("call_action with a binary non-image output names the public base", async () => {
    const r = rig({ mcp: true, basePath: "", publicBasePath: "/restact" });
    await put(r, "a:v", { query: "produces=application%2Fx-thing" });
    let ran = 0;
    r.stub.handler = () => {
      ran++;
      return outOk(new Uint8Array([0xff, 0xfe, 0x89, 0x00]));
    };
    const out = await mcp(r, "call_action", { route: "a:v" });
    assert.equal(ran, 1, "the verb ran");
    const item = out.result?.content[0];
    assert.ok(item?.resource, "a binary non-image output is an embedded resource");
    assert.equal(item.resource.uri, "http://localhost/restact/act/a:v");
  });

  // get_object cannot reach a binary body today: an object read is always JSON text (objects.ts does not advertise
  // binary-values), so there is no resource.uri to pin there.
});

// #347: behind a proxy that rewrites Host and ends TLS, the uri names the configured public origin.
const PUB = "https://pub.example";
const BIN = { query: "produces=application%2Fx-thing" };
const HTTP_BIN = {
  requestHeaders: [],
  produces: ["application/x-thing"],
  redirects: "same-origin",
};

async function mcpAt(
  r: Rig,
  url: string,
  name: string,
  args: Record<string, string>,
  headers: Record<string, string> = {},
) {
  const res = await r.core.fetch(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-as": "alice", ...headers },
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
  assert.equal(res.status, 200);
  return (await res.json()) as { result?: { content: McpItem[] }; error?: unknown };
}

const UP = "http://upstream:3000/mcp";

function binRig(over: Parameters<typeof rig>[0] = {}) {
  const r = rig({
    mcp: true,
    basePath: "",
    publicBasePath: "/restact",
    hosts: ["upstream", "localhost"],
    ...over,
  });
  return r;
}

async function binaryUri(r: Rig, headers: Record<string, string> = {}, url = UP) {
  await put(r, "a:v", BIN);
  r.stub.handler = () => outOk(new Uint8Array([0xff, 0xfe, 0x89, 0x00]));
  const out = await mcpAt(r, url, "call_action", { route: "a:v" }, headers);
  const item = out.result?.content[0];
  assert.ok(item?.resource, "a binary non-image output is an embedded resource");
  return item.resource.uri;
}

describe("publicOrigin names the origin of an emitted uri", () => {
  it("call_action: the public origin and base, not the upstream authority", async () => {
    const uri = await binaryUri(binRig({ publicOrigin: PUB }));
    assert.equal(uri, `${PUB}/restact/act/a:v`);
    assert.doesNotMatch(uri, /upstream|3000/);
  });

  it("an HTTP verb's binary result", async () => {
    const runner = Object.assign(
      stubRunner((c) => {
        const i = c.opts.imports as { response: { setStatus(n: number): void } };
        i.response.setStatus(200);
        return outOk(new Uint8Array([0xff, 0xfe, 0x89, 0x00]));
      }),
      { asyncImports: true, preempts: true, httpFrames: true },
    );
    const r = binRig({ runner, httpVerbs: {}, publicOrigin: PUB });
    await putRaw(r, "a/b:h", { declarations: { kind: "action", httpVerb: HTTP_BIN } });
    const out = await mcpAt(r, UP, "call_action", { route: "a/b:h" });
    const item = out.result?.content.find((c) => c.resource);
    assert.ok(item?.resource, "the HTTP verb's binary body is an embedded resource");
    assert.equal(item.resource.uri, `${PUB}/restact/act/a/b:h`);
    assert.doesNotMatch(item.resource.uri, /upstream|3000/);
  });

  // get_object emits no binary uri today, so this pins only routing and that the result names no upstream authority.
  it("get_object finds the object through the routing URL and names no upstream authority", async () => {
    const r = binRig({ publicOrigin: PUB });
    const made = await r.call("PUT", "/a", { as: "alice", body: { x: 1 } });
    assert.ok([200, 201].includes(made.status), "the object is stored");
    const out = await mcpAt(r, UP, "get_object", { path: "/a" });
    assert.ok(out.result, "get_object answered");
    assert.notEqual((out.result as { isError?: boolean }).isError, true, "the object was found");
    assert.doesNotMatch(JSON.stringify(out.result), /upstream|3000/);
  });

  it("unset keeps the request's own origin", async () => {
    assert.equal(await binaryUri(binRig()), "http://upstream:3000/restact/act/a:v");
  });
});

describe("no request field steers the origin of an emitted uri", () => {
  const FIELDS: [string, string][] = [
    ["forwarded", "proto=https;host=evil.example"],
    ["x-forwarded-host", "evil.example"],
    ["x-forwarded-proto", "https"],
    ["x-forwarded-prefix", "/evil"],
  ];
  for (const [name, value] of FIELDS) {
    it(`${name} changes no uri, set`, async () => {
      const uri = await binaryUri(binRig({ publicOrigin: PUB }), { [name]: value });
      assert.equal(uri, `${PUB}/restact/act/a:v`);
    });
    it(`${name} changes no uri, unset`, async () => {
      const uri = await binaryUri(binRig(), { [name]: value });
      assert.equal(uri, "http://upstream:3000/restact/act/a:v");
    });
  }

  it("the request URL's authority changes the uri only when publicOrigin is unset", async () => {
    const at = "http://localhost:6666/mcp";
    const set = await binaryUri(binRig({ publicOrigin: PUB, hosts: ["localhost"] }), {}, at);
    assert.equal(set, `${PUB}/restact/act/a:v`);
    const unset = await binaryUri(binRig({ hosts: ["localhost"] }), {}, at);
    assert.equal(unset, "http://localhost:6666/restact/act/a:v");
  });
});
