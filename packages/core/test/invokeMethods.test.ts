// ADR 0009 section 2: the method taxonomy, ?input= and preconditions. Line numbers are the draft's.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isPrivate, type Rig, varyHas } from "./dataPlane.helpers.ts";
import { allowOf, rig } from "./deploy.helpers.ts";
import { input, put, putFn, verbProblem, weak } from "./invoke.helpers.ts";

const none = (r: Rig) => assert.deepEqual(r.stub.calls, [], "the runner must not be called");

describe("a function is GET or HEAD, an action is POST (l.669-702)", () => {
  it("GET on an action is 405 with Allow: POST, OPTIONS, and the runner is not called", async () => {
    const r = rig();
    await put(r, "a:v");
    const res = await r.call("GET", "/a:v", { as: "alice" });
    await verbProblem(res, 405, "method-not-allowed");
    assert.deepEqual([...allowOf(res)].sort(), ["OPTIONS", "POST"]);
    none(r);
  });

  it("POST on a function is 405 with Allow: GET, HEAD, OPTIONS", async () => {
    const r = rig();
    await putFn(r, "a:v");
    const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
    await verbProblem(res, 405, "method-not-allowed");
    assert.deepEqual([...allowOf(res)].sort(), ["GET", "HEAD", "OPTIONS"]);
    none(r);
  });

  for (const method of ["PUT", "DELETE"]) {
    for (const kind of ["action", "function"] as const) {
      it(`${method} on a ${kind} is 405 with its Allow`, async () => {
        const r = rig();
        await put(r, "a:v", { kind });
        const res = await r.call(method, "/a:v", {
          as: "alice",
          ...(method === "PUT" ? { body: "x" } : {}),
        });
        await verbProblem(res, 405, "method-not-allowed");
        const want = kind === "action" ? ["OPTIONS", "POST"] : ["GET", "HEAD", "OPTIONS"];
        assert.deepEqual([...allowOf(res)].sort(), want);
        none(r);
      });
    }
  }

  it("OPTIONS answers 204 with the kind's Allow (l.1783-1786)", async () => {
    const r = rig();
    await put(r, "a:act");
    await putFn(r, "a:fn");
    const act = await r.call("OPTIONS", "/a:act");
    assert.equal(act.status, 204);
    assert.deepEqual([...allowOf(act)].sort(), ["OPTIONS", "POST"]);
    const fn = await r.call("OPTIONS", "/a:fn");
    assert.equal(fn.status, 204);
    assert.deepEqual([...allowOf(fn)].sort(), ["GET", "HEAD", "OPTIONS"]);
    none(r);
  });

  it("every method on a route that resolves to nothing is 404, OPTIONS included", async () => {
    const r = rig();
    for (const m of ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"]) {
      const res = await r.call(m, "/nothing:v", { as: "alice" });
      assert.equal(res.status, 404, m);
    }
  });

  it("HEAD runs the function and answers 200 with Content-Type and ETag and no body", async () => {
    const r = rig();
    await putFn(r, "a:v", { query: "produces=text/plain" });
    const res = await r.call("HEAD", "/a:v?input=x", { as: "alice" });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(res.headers.get("etag"), weak("out"));
    assert.equal(await res.text(), "");
    assert.equal(r.stub.calls.length, 1, "HEAD ran the verb");
    assert.equal(input(r), "x");
  });
});

describe("the input query parameter (l.689-698)", () => {
  const run = async (q: string) => {
    const r = rig();
    await putFn(r, "a:v");
    const res = await r.call("GET", `/a:v${q}`, { as: "alice" });
    return { r, res };
  };

  for (const [q, want] of [
    ["?input=alpha%20beta", "alpha beta"],
    ["?input=alpha+beta", "alpha beta"],
    ["?input=%C3%A9", "é"],
    ["?input", ""],
    ["?input=", ""],
    ["", ""],
    ["?other=1", ""],
  ] as const) {
    it(`${JSON.stringify(q)} hands the verb ${JSON.stringify(want)}`, async () => {
      const { r, res } = await run(q);
      assert.equal(res.status, 200);
      assert.equal(r.stub.calls.length, 1);
      assert.equal(input(r), want);
    });
  }

  it("hands the verb the percent-decoded bytes, not a UTF-8 round trip", async () => {
    const { r } = await run("?input=%00%01a");
    assert.deepEqual([...(r.stub.calls[0]?.input ?? [])], [0, 1, 0x61]);
  });

  for (const q of ["?input=%FF", "?input=a&input=b", "?input&input"]) {
    it(`${q} is 400 invalid-input and the runner is not called`, async () => {
      const { r, res } = await run(q);
      await verbProblem(res, 400, "invalid-input");
      none(r);
    });
  }

  // The Fetch standard forbids a body on GET, so the core sees only the header fields that announce one.
  for (const [name, headers, q] of [
    ["Content-Length: 5 with ?input=", { "content-length": "5" }, "?input=x"],
    ["Transfer-Encoding with ?input=", { "transfer-encoding": "chunked" }, "?input=x"],
  ] as const) {
    it(`GET with ${name} is 400 and the runner is not called (l.693-695)`, async () => {
      const r = rig();
      await putFn(r, "a:v");
      await verbProblem(
        await r.call("GET", `/a:v${q}`, { as: "alice", headers }),
        400,
        "invalid-input",
      );
      none(r);
    });
  }

  it("GET with Content-Length: 0 runs", async () => {
    const r = rig();
    await putFn(r, "a:v");
    const res = await r.call("GET", "/a:v?input=x", {
      as: "alice",
      headers: { "content-length": "0" },
    });
    assert.equal(res.status, 200);
    assert.equal(input(r), "x");
  });

  it("GET with content and no input parameter is 400 and the detail names ?input= (N2)", async () => {
    const r = rig();
    await putFn(r, "a:v");
    const res = await r.call("GET", "/a:v", { as: "alice", headers: { "content-length": "5" } });
    const body = await verbProblem(res, 400, "invalid-input");
    assert.match(String(body.detail), /\?input=/);
    none(r);
  });

  it("POST to an action with ?input= is 400 naming input, and the runner is not called", async () => {
    const r = rig();
    await put(r, "a:v");
    const res = await r.call("POST", "/a:v?input=x", { as: "alice", body: "b" });
    const body = await verbProblem(res, 400, "invalid-input");
    assert.match(JSON.stringify(body), /input/);
    none(r);
  });

  it("an action's input is the request body, bytes as sent", async () => {
    const r = rig();
    await put(r, "a:v");
    const res = await r.core.fetch(
      new Request("http://localhost/restact/act/a:v", {
        method: "POST",
        headers: { "x-as": "alice", "content-type": "application/octet-stream" },
        body: new Uint8Array([0xff, 0, 1]),
      }),
      {},
      "/restact/act/a:v",
    );
    assert.equal(res.status, 200);
    assert.deepEqual([...(r.stub.calls[0]?.input ?? [])], [0xff, 0, 1]);
  });

  for (const h of ["if-match", "if-none-match"]) {
    it(`POST to an action with ${h} is 400 and the verb does not run (l.1551-1553)`, async () => {
      const r = rig();
      await put(r, "a:v");
      await verbProblem(
        await r.call("POST", "/a:v", { as: "alice", body: "x", headers: { [h]: "*" } }),
        400,
        "invalid-input",
      );
      none(r);
    });
  }
});

describe("a function's entity tag and preconditions (l.676-682)", () => {
  const tag = weak("out");
  const setup = async () => {
    const r = rig({ identityFields: ["cookie"] });
    await putFn(r, "a:v");
    return r;
  };
  const get = (r: Rig, headers: Record<string, string> = {}) =>
    r.call("GET", "/a:v", { as: "alice", headers });

  it("the 200 carries a weak ETag over the output", async () => {
    const r = await setup();
    const res = await get(r);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("etag"), tag);
  });

  for (const inm of [tag, "*", tag.slice(2), `"nope", ${tag}`]) {
    it(`If-None-Match: ${inm} is 304 with ETag, Cache-Control and Vary, after the run`, async () => {
      const r = await setup();
      const res = await get(r, { "if-none-match": inm });
      assert.equal(res.status, 304);
      assert.equal(res.headers.get("etag"), tag);
      assert.ok(isPrivate(res), "Cache-Control: private");
      assert.ok(varyHas(res, "authorization") && varyHas(res, "cookie"));
      assert.equal(await res.text(), "");
      assert.equal(r.stub.calls.length, 1, "the output is what the tag is over, so the verb ran");
    });
  }

  it("a tag that does not match gives 200", async () => {
    const r = await setup();
    assert.equal((await get(r, { "if-none-match": 'W/"other"' })).status, 200);
  });

  it("If-Match with the tag is 412, since a weak tag never matches strongly (RFC 9110 13.1.1)", async () => {
    const r = await setup();
    const res = await get(r, { "if-match": tag });
    await verbProblem(res, 412, "precondition-failed");
    assert.equal(r.stub.calls.length, 1);
  });

  it("If-Match: * passes", async () => {
    const r = await setup();
    assert.equal((await get(r, { "if-match": "*" })).status, 200);
  });
});

describe("the order of refusals on a bare verb path", () => {
  it("a GET with both inputs on an unresolved route is 400, before the 404", async () => {
    const r = rig();
    const res = await r.call("GET", "/nothing:v?input=x", {
      as: "alice",
      headers: { "content-length": "5" },
    });
    await verbProblem(res, 400, "invalid-input");
  });

  it("a GET on an action by a caller without execute is 405, before authority", async () => {
    const r = rig();
    await put(r, "a:v", { query: "exec=owner" });
    await verbProblem(await r.call("GET", "/a:v", { as: "bob" }), 405, "method-not-allowed");
    none(r);
  });

  it("a POST with If-Match by a caller without execute is 400, before authority", async () => {
    const r = rig();
    await put(r, "a:v", { query: "exec=owner" });
    const res = await r.call("POST", "/a:v", {
      as: "bob",
      body: "x",
      headers: { "if-match": "*" },
    });
    await verbProblem(res, 400, "invalid-input");
    none(r);
  });

  it("a POST by a caller without execute is 403 and the runner is not called", async () => {
    const r = rig();
    await put(r, "a:v", { query: "exec=owner" });
    await verbProblem(await r.call("POST", "/a:v", { as: "bob", body: "x" }), 403, "forbidden");
    none(r);
  });
});
