// ADR 0009 review round 1: pins for defects found after the first implementation. Draft line numbers are
// draft-byrd-restact-protocol-00.md.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { putCode, rig, stored } from "./deploy.helpers.ts";
import { outOk } from "./helpers.ts";
import { MAX_SOURCE, put, putFn, putRaw, text, verbProblem } from "./invoke.helpers.ts";

const PROBLEM_JSON = "produces=application%2Fproblem%2Bjson";

describe("a verb's own problem+json output is its result, not a core problem (ADR 0009 section 3)", () => {
  for (const [name, out] of [
    ["non-JSON bytes", "not json at all"],
    ["a JSON document", '{"title":"mine"}'],
  ] as const) {
    it(`an action producing problem+json answers ${name} unchanged, with no restact_verb`, async () => {
      const r = rig();
      await put(r, "a:v", { query: PROBLEM_JSON });
      r.stub.handler = () => outOk(out);
      const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), out);
    });

    it(`a function producing problem+json answers ${name} unchanged`, async () => {
      const r = rig();
      await putFn(r, "a:f", { query: PROBLEM_JSON });
      r.stub.handler = () => outOk(out);
      const res = await r.call("GET", "/a:f", { as: "alice" });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), out);
    });
  }
});

describe("source size on PUT .../code (ADR 0009 section 4)", () => {
  it("256 KiB + 1 is 413 and leaves the stored code unchanged", async () => {
    const r = rig();
    await put(r, "a:v", { src: "OLD" });
    const res = await putCode(r, "/a:v", { as: "alice", src: "x".repeat(MAX_SOURCE + 1) });
    await assertStatus(res, 413);
    assert.equal(text((await stored(r))[0]?.code as Uint8Array), "OLD");
  });

  it("exactly 256 KiB succeeds", async () => {
    const r = rig();
    await put(r, "a:v", { src: "OLD" });
    const res = await putCode(r, "/a:v", { as: "alice", src: "x".repeat(MAX_SOURCE) });
    assert.equal(res.status, 200);
    assert.equal((await stored(r))[0]?.code.length, MAX_SOURCE);
  });
});
const assertStatus = async (res: Response, status: number) =>
  assert.equal(res.status, status, await res.clone().text());

describe("guards: correct today, each pinned against a mutation", () => {
  it("resolution depth beats a literal earlier in the path (l.784-787)", async () => {
    const r = rig();
    await putFn(r, "x:v", { src: "SHALLOW" });
    await putFn(r, "{id}/y:v", { src: "DEEP" });
    assert.equal((await r.call("GET", "/x/y:v")).status, 200);
    assert.deepEqual(
      r.stub.calls.map((c) => c.source),
      ["DEEP"],
    );
  });

  it("a stored produces that is not one media type is served as an attachment (l.2008-2012)", async () => {
    const r = rig();
    await putRaw(r, "a:v", { declarations: { kind: "action", produces: "text/plain, text/html" } });
    const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-disposition"), "attachment");
  });

  it("a record written out of band with maxDurationSeconds 60 runs under the 30 s ceiling (l.1158)", async () => {
    const r = rig();
    await putRaw(r, "a:v", {
      declarations: { kind: "action", capabilities: { maxDurationSeconds: 60 } },
    });
    assert.equal((await r.call("POST", "/a:v", { as: "alice", body: "x" })).status, 200);
    assert.equal(r.stub.calls[0]?.opts.deadlineMs, 30000);
  });

  it("a runner whose invoke rejects is 500 internal", async () => {
    const r = rig();
    await put(r, "a:v");
    r.stub.invoke = () => Promise.reject(new Error("boom"));
    await verbProblem(await r.call("POST", "/a:v", { as: "alice", body: "x" }), 500, "internal");
  });

  it("a log sink that throws does not change the answer", async () => {
    const r = rig({
      log: () => {
        throw new Error("sink");
      },
    });
    await put(r, "a:v");
    r.stub.handler = (c) => {
      c.opts.onLog?.({ stream: "log", line: "x", truncated: false });
      return outOk("out");
    };
    const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "out");
    assert.equal(r.stub.calls.length, 1, "the runner ran, so the sink was reachable");
  });

  it("stored source that is not UTF-8 is 500 internal and the runner is not called", async () => {
    const r = rig();
    const v = await r.innerVerbs.put?.(
      {
        pattern: "a",
        name: "v",
        declarations: { kind: "action" },
        owner: "alice",
        lang: "text/javascript",
        code: new Uint8Array([0xff, 0xfe, 0x80]),
      },
      null,
    );
    assert.equal(typeof v, "string");
    await verbProblem(await r.call("POST", "/a:v", { as: "alice", body: "x" }), 500, "internal");
    assert.deepEqual(r.stub.calls, []);
  });
});

describe("the log frame's route is the invoked route (ADR 0009 section 3)", () => {
  it("/pets/rex:noise on a pets/{id}:noise definition logs pets/rex:noise", async () => {
    const seen: string[] = [];
    const r = rig({ log: (_e, f) => seen.push(f.route) });
    await put(r, "pets/{id}:noise");
    r.stub.handler = (c) => {
      c.opts.onLog?.({ stream: "log", line: "x", truncated: false });
      return outOk("o");
    };
    await r.call("POST", "/pets/rex:noise", { as: "alice", body: "x" });
    assert.deepEqual(seen, ["pets/rex:noise"]);
  });
});

describe("restact_verb names the property on a verb property path (draft l.1658-1660, restactd)", () => {
  it("is :v/code on a refused read of the code", async () => {
    const r = rig();
    await put(r, "a:v");
    await r.call("PUT", "/a:v/policy", { as: "alice", body: { read: ["owner"] } });
    await verbProblem(await r.call("GET", "/a:v/code", { as: "bob" }), 403, "forbidden", ":v/code");
  });

  it("is :v/policy on a refused policy write", async () => {
    const r = rig();
    await put(r, "a:v");
    await verbProblem(
      await r.call("PUT", "/a:v/policy", { as: "bob", body: { read: ["owner"] } }),
      403,
      "forbidden",
      ":v/policy",
    );
  });

  it("stays :v on the bare verb path", async () => {
    const r = rig();
    await put(r, "a:v", { query: "exec=owner" });
    await verbProblem(
      await r.call("POST", "/a:v", { as: "bob", body: "x" }),
      403,
      "forbidden",
      ":v",
    );
  });
});
