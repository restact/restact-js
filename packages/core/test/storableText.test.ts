// #162: text a SQL store cannot hold as one distinct key (U+0000, an ill-formed string) is refused in the core, before
// any store call, so no store can collide two keys or answer 503 where memoryStore answers 200. Member names and string
// values in JSON bodies are out of scope (a JSON body escapes both). Where a lone surrogate cannot arrive over HTTP
// (decodeURIComponent throws) it is tested at the seam it can reach: a verb's import, a compose target, core.invoke,
// a provider's sub, a facet tool's path.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { concreteRoute, parseObjectPath, parseRoute, splitObjectPath } from "../src/path.ts";
import { calls, composeRig, post, prog, put as putC } from "./compose.helpers.ts";
import { aliceOperator, type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putRaw, who } from "./invoke.helpers.ts";
import { objectRig, refusal, run } from "./object.helpers.ts";

// Built from code units so no source line holds an ill-formed literal.
const NUL = String.fromCharCode(0);
const LONE = String.fromCharCode(0xd800);
const BAD: [string, string][] = [
  ["U+0000", NUL],
  ["a lone surrogate", LONE],
];
// Well-formed non-ASCII control text: a BMP letter and an astral code point.
const CAFE = "caf\xe9";
const ASTRAL = String.fromCodePoint(0x1f600);
const PUB = { read: ["public"], write: ["public"] };

const untouched = (r: Rig) => {
  assert.deepEqual(r.spy.calls, [], "no object store call");
  assert.deepEqual(r.verbs.calls, [], "no verb store call");
};

describe("the grammar functions", () => {
  for (const [what, bad] of BAD) {
    it(`splitObjectPath refuses ${what} in an object path and in a verb pattern`, () => {
      assert.equal(splitObjectPath(`/a${bad}b`, 1024).kind, "invalid");
      assert.equal(splitObjectPath(`/a${bad}b/c:v`, 1024).kind, "invalid");
    });
    it(`parseRoute and concreteRoute refuse ${what} in a pattern`, () => {
      assert.equal(parseRoute(`a${bad}b:v`, 1024), undefined);
      assert.equal(concreteRoute(`a${bad}b:v`, 1024), undefined);
    });
  }
  it("parseObjectPath refuses %00 after decoding", () => {
    assert.equal(parseObjectPath("/a%00b", 1024).kind, "invalid");
    assert.equal(parseObjectPath("/a%00b:v", 1024).kind, "invalid");
  });
  it("well-formed non-ASCII text is still a path and a route", () => {
    assert.deepEqual(splitObjectPath(`/${CAFE}/${ASTRAL}`, 1024), {
      kind: "object",
      path: `/${CAFE}/${ASTRAL}`,
    });
    assert.deepEqual(parseRoute(`${CAFE}:v`, 1024), { pattern: CAFE, name: "v" });
  });
});

describe("the data plane", () => {
  for (const m of ["GET", "HEAD", "PUT", "DELETE"]) {
    it(`${m} of a path with %00 is 400 invalid-input and reaches no store`, async () => {
      const r = rig();
      const res = await r.call(m, "/pets/a%00b", {
        as: "alice",
        ...(m === "PUT" ? { body: {} } : {}),
      });
      assert.equal(res.status, 400);
      if (m !== "HEAD") await assertProblem(res, 400, "invalid-input");
      untouched(r);
    });
  }

  it("a verb route whose pattern holds %00 is 400 invalid-input and reaches no store", async () => {
    const r = rig();
    const res = await r.call("POST", "/pets/a%00b:v", { as: "alice", body: "x" });
    await assertProblem(res, 400, "invalid-input");
    untouched(r);
  });

  it("the refusal never echoes the path", async () => {
    const r = rig();
    const res = await r.call("GET", "/secret%00path", { as: "alice" });
    const body = await assertProblem(res, 400, "invalid-input");
    assert.doesNotMatch(JSON.stringify(body), /secret/);
  });

  it("a well-formed non-ASCII path is still served, and the spy sees it", async () => {
    const r = rig();
    await seed(r.inner, `/${CAFE}`, { policy: PUB, members: { n: 1 } });
    r.spy.calls.length = 0;
    const res = await r.call("GET", `/${encodeURIComponent(CAFE)}`, { as: "alice" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { n: 1 });
    assert.ok(r.spy.calls.length > 0);
  });
});

describe("deploy parsing", () => {
  const mk = () =>
    composeRig({ objectBinding: "implicit", noAnchors: true, operator: aliceOperator });
  const refusedParam = async (res: Response, param: string) => {
    const b = await assertProblem(res, 400, "invalid-input");
    const errs = b.errors as { source?: { parameter?: string } }[] | undefined;
    assert.ok(
      errs?.some((e) => e.source?.parameter === param),
      `errors name ${param}`,
    );
  };

  // Only U+0000: a lone surrogate cannot be form-encoded into a query, and encodeURIComponent throws on it.
  for (const [what, bad] of BAD.slice(0, 1)) {
    it(`?verb= with ${what} in its pattern is 400 invalid-input naming verb; nothing is stored`, async () => {
      const r = mk();
      await refusedParam(await deploy(r, `a${bad}b:v`, { as: "alice" }), "verb");
      assert.deepEqual(r.spy.calls, [], "no object store call");
      assert.deepEqual(r.verbs.calls, [], "no verb store call");
    });

    it(`a calls edge with ${what} is 400 invalid-input naming calls; nothing is stored`, async () => {
      const r = mk();
      const res = await deploy(r, "p:v", {
        as: "alice",
        query: calls(`a${bad}b:w`),
        src: prog(["out", "x"]),
      });
      await refusedParam(res, "calls");
      assert.deepEqual(r.verbs.calls, [], "no verb store call");
    });
  }

  it("a well-formed non-ASCII pattern and edge still deploy", async () => {
    const r = mk();
    const res = await deploy(r, `${CAFE}:v`, {
      as: "alice",
      query: calls("na\xefve:w"),
      src: prog(["out", "x"]),
    });
    assert.equal(res.status, 201, await res.clone().text());
    assert.ok(r.verbs.calls.length > 0, "the spy sees the store write");
  });
});

describe("a path a verb names through the object import", () => {
  for (const [what, bad] of BAD) {
    const at = `a${bad}b`;
    it(`reads none, writes forbidden and shapes empty for ${what}, with no store call`, async () => {
      const r = objectRig();
      r.use(async (o) => [
        await o.getAt?.(at, "n"),
        await o.shapeAt?.(at),
        await refusal(() => o.setAt?.(at, "v", { tag: "text", val: "x" })),
        await refusal(() => o.setAtIf?.(at, "v", { tag: "text", val: "x" }, undefined)),
        await refusal(() => o.removeAt?.(at, "v")),
      ]);
      await put(r, "k:go");
      r.spy.calls.length = 0;
      const out = (await run(r, "k:go")).out as unknown[];
      assert.equal(out[0], "<none>");
      assert.deepEqual(out[1], { properties: [], children: [], verbs: [] });
      assert.deepEqual(
        out.slice(2).map((x) => (x as { code: string }).code),
        ["forbidden", "forbidden", "forbidden"],
      );
      assert.deepEqual(r.spy.calls, []);
    });
  }

  it("a well-formed non-ASCII path is read, and the spy sees it", async () => {
    const r = objectRig();
    await seed(r.inner, `/${CAFE}`, { policy: PUB, members: { n: 1 } });
    r.use(async (o) => o.getAt?.(CAFE, "n"));
    await put(r, "k:go");
    r.spy.calls.length = 0;
    assert.deepEqual((await run(r, "k:go")).out, { tag: "json", val: "1" });
    assert.ok(r.spy.calls.length > 0);
  });
});

describe("a compose target", () => {
  // The malformed-route answer today: a target that is no declared edge is 403 not-declared and runs no child.
  it("pins today's answer for a malformed target (a//b)", async () => {
    const r = composeRig();
    await putRaw(r, "p:v", {
      declarations: { kind: "action", callGraph: [{ verb: "a//b:v", kind: "action" }] },
      src: prog(["call", "a//b:v"]),
    });
    await assertProblem(await post(r, "p:v"), 403, "not-declared");
    assert.equal(r.stub.calls.length, 1, "no child ran");
  });

  for (const [what, bad] of BAD) {
    it(`a target with ${what}, even a recorded edge, is 403 not-declared with no child and no lookup`, async () => {
      const r = composeRig();
      const target = `a${bad}b:v`;
      await putRaw(r, target, { src: prog(["out", "child"]) });
      await putRaw(r, "p:v", {
        declarations: { kind: "action", callGraph: [{ verb: target, kind: "action" }] },
        src: prog(["call", target]),
      });
      r.verbs.calls.length = 0;
      r.stub.calls.length = 0;
      await assertProblem(await post(r, "p:v"), 403, "not-declared");
      assert.deepEqual(r.verbs.calls, ["candidates", "get"], "only the root was resolved");
      assert.equal(r.stub.calls.length, 1, "no child ran");
    });
  }

  it("a well-formed non-ASCII target still runs", async () => {
    const r = composeRig();
    await putC(r, `${CAFE}:v`, { src: prog(["out", "child"]) });
    await putC(r, "p:v", { src: prog(["call", `${CAFE}:v`]), query: calls(`${CAFE}:v`) });
    const res = await post(r, "p:v");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.stub.calls.length, 2, "the child ran");
  });
});

describe("the MCP facet tools", () => {
  const call = async (r: Rig, name: string, args: unknown, rawBody?: string) => {
    const res = await r.core.fetch(
      new Request("http://localhost/restact/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body:
          rawBody ??
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
      }),
      {},
      null,
    );
    return (await res.json()) as {
      result?: {
        isError?: boolean;
        structuredContent?: { status?: number; restact_code?: string };
      };
      error?: { code: number };
    };
  };
  const cases: [string, unknown][] = [
    ["get_object", { path: `/a${NUL}b` }],
    ["call_function", { route: `a${NUL}b:v` }],
    ["call_action", { route: `a${NUL}b:v` }],
  ];
  for (const [name, args] of cases) {
    it(`${name} with U+0000 is an isError 400 invalid-input and reaches no store`, async () => {
      const r = rig({ mcp: true });
      const out = await call(r, name, args);
      assert.equal(out.error, undefined, JSON.stringify(out.error));
      assert.equal(out.result?.isError, true);
      assert.equal(out.result?.structuredContent?.status, 400);
      assert.equal(out.result?.structuredContent?.restact_code, "invalid-input");
      untouched(r);
    });
  }

  it("a lone surrogate in a tool argument is a -32700 parse error and reaches no store", async () => {
    const r = rig({ mcp: true });
    // A JSON escape written out by hand, so the body holds the six characters of the escape.
    const esc = String.fromCharCode(92) + "ud800";
    const body = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_object","arguments":{"path":"/a${esc}b"}}}`;
    const out = await call(r, "get_object", null, body);
    assert.equal(out.error?.code, -32700);
    untouched(r);
  });
});

describe("core.invoke", () => {
  it("pins today's answer for a malformed route (a//b): 400 invalid-input", async () => {
    const r = composeRig();
    const out = await r.core.invoke("a//b:v", new Uint8Array(), { principal: who("alice") });
    assert.deepEqual(out, { ok: false, status: 400, code: "invalid-input" });
  });

  for (const [what, bad] of BAD) {
    it(`a route with ${what} answers as a malformed route, with no lookup`, async () => {
      const r = composeRig();
      await putRaw(r, `a${bad}b:v`, { src: prog(["out", "x"]) });
      r.verbs.calls.length = 0;
      const route = `a${bad}b:v`;
      const out = await r.core.invoke(route, new Uint8Array(), { principal: who("alice") });
      assert.deepEqual(out, { ok: false, status: 400, code: "invalid-input" });
      assert.deepEqual(r.verbs.calls, []);
      assert.equal(r.stub.calls.length, 0);
    });
  }

  it("a well-formed non-ASCII route still runs", async () => {
    const r = composeRig();
    await putC(r, `${CAFE}:v`, { src: prog(["out", "ok"]) });
    const out = await r.core.invoke(`${CAFE}:v`, new Uint8Array(), { principal: who("alice") });
    assert.equal(out.ok, true);
  });
});

describe("a principal whose sub holds either", () => {
  // Today a malformed principal is 500 internal over HTTP and { ok: false, 500, internal } from core.invoke; a sub
  // that is not storable is refused the same way, so no stored owner can come from it.
  it("pins today's answer for a malformed principal (empty sub)", async () => {
    const r = rig();
    const res = await r.call("GET", "/pets/fido", { as: JSON.stringify({ sub: "" }) });
    await assertProblem(res, 500, "internal");
    const c = composeRig();
    assert.deepEqual(await c.core.invoke("p:v", new Uint8Array(), { principal: who("") }), {
      ok: false,
      status: 500,
      code: "internal",
    });
  });

  for (const [what, bad] of BAD) {
    const sub = `al${bad}ice`;
    it(`a provider's sub with ${what} is 500 internal over HTTP, with no store call`, async () => {
      const r = rig();
      const res = await r.call("GET", "/pets/fido", { as: JSON.stringify({ sub }) });
      await assertProblem(res, 500, "internal");
      untouched(r);
    });

    it(`the same on a write, so no owner is ever stored (${what})`, async () => {
      const r = rig();
      const res = await r.call("PUT", "/pets/fido", {
        as: JSON.stringify({ sub }),
        body: { n: 1 },
      });
      await assertProblem(res, 500, "internal");
      untouched(r);
    });

    it(`core.invoke's principal with ${what} is { ok: false, 500, internal } and runs nothing`, async () => {
      const r = composeRig();
      await putC(r, "p:v", { src: prog(["out", "x"]) });
      r.stub.calls.length = 0;
      const out = await r.core.invoke("p:v", new Uint8Array(), { principal: who(sub) });
      assert.deepEqual(out, { ok: false, status: 500, code: "internal" });
      assert.equal(r.stub.calls.length, 0);
    });
  }

  it("a well-formed non-ASCII sub is still served, and the spy sees the read", async () => {
    const r = rig();
    await seed(r.inner, "/pets/fido", { policy: PUB, members: { n: 1 } });
    r.spy.calls.length = 0;
    const res = await r.call("GET", "/pets/fido", { as: JSON.stringify({ sub: "zo\xeb" }) });
    assert.equal(res.status, 200);
    assert.ok(r.spy.calls.length > 0);
  });
});
