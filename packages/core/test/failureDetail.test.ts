// ADR 0045: the runtime's message and position of a failed verb go only to a caller the core would let replace that
// verb's code; everyone else gets a fixed detail and no part of either. A stub runner stands in for the runtime.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeRunner } from "../../runner/test/invoke-helpers.ts";
import type { ObjectStore } from "../src/index.ts";
import { type CallInit, type Rig, rig } from "./dataPlane.helpers.ts";
import { putCode, putPolicy } from "./deploy.helpers.ts";
import { outErr, outOk } from "./helpers.ts";
import { put, putPublic, putRaw, who } from "./invoke.helpers.ts";
import { spyPuts } from "./wasm.helpers.ts";

const SECRET = "SECRET-7f3a";
const MESSAGE = `Error: ${SECRET}\n    at invoke (eval_script:3:10)\n`;
const SCRIPT_DETAIL = "the verb's script failed";
const MEMBER = { message: MESSAGE, source: { name: "a:v" }, line: 3, column: 10 };

async function world(o: Parameters<typeof rig>[0] = {}, route = "a:v", message = MESSAGE) {
  const r = rig(o);
  await putPublic(r, route);
  r.stub.handler = () => outErr("script-error", message);
  return r;
}

// Runs the verb and checks what every caller gets; hands back the parsed body and its raw text.
async function failed(r: Rig, as: CallInit["as"], path = "/a:v") {
  const before = r.stub.calls.length;
  const res = await r.call("POST", path, { ...(as === null ? {} : { as }), body: "x" });
  assert.equal(r.stub.calls.length, before + 1, "the verb ran (the intercept fired)");
  assert.equal(res.status, 422);
  const raw = await res.text();
  const body = JSON.parse(raw) as Record<string, unknown>;
  assert.equal(body.restact_code, "script-error");
  assert.equal(body.detail, SCRIPT_DETAIL);
  return { raw, body };
}

function withheld(got: { raw: string; body: Record<string, unknown> }) {
  assert.equal(got.body.restact_failure, undefined);
  assert.doesNotMatch(got.raw, /SECRET|7f3a|eval_script/);
}

const memberOf = async (r: Rig, as: CallInit["as"], path?: string) =>
  (await failed(r, as, path)).body.restact_failure;

// The gate must agree with the handler, so each grant case states what the PUT itself answers.
const mayReplace = async (r: Rig, as: CallInit["as"]) =>
  (await putCode(r, "/a:v", { ...(as === null ? {} : { as }) })).ok;

describe("who receives restact_failure", () => {
  it("the owner does; another caller and an anonymous caller find no part of it anywhere", async () => {
    const r = await world();
    assert.deepEqual(await memberOf(r, "alice"), MEMBER);
    withheld(await failed(r, "bob"));
    assert.equal(await mayReplace(r, "bob"), false, "control: bob may not replace the code");
    await putPolicy(r, "/a:v", { execute: ["public"] });
    withheld(await failed(r, null));
  });

  it("a stored route that takes no new code keeps the same failure-detail permissions", async () => {
    const r = rig({ objectBinding: "implicit", noAnchors: true });
    const route = "a\u200bb:v";
    await putRaw(r, route, { policy: { execute: ["public"] } });
    r.stub.handler = () => outErr("script-error", MESSAGE);
    const path = `/${route}`;
    assert.equal((await putCode(r, path, { as: "alice" })).status, 400);
    assert.deepEqual(await memberOf(r, "alice", path), { ...MEMBER, source: { name: route } });
    withheld(await failed(r, "bob", path));
  });

  it("a write grantee does", async () => {
    const r = await world({ objectBinding: "implicit" });
    withheld(await failed(r, "bob"));
    await putPolicy(r, "/a:v", { write: ["sub:bob"] });
    assert.deepEqual(await memberOf(r, "bob"), MEMBER);
    assert.equal(await mayReplace(r, "bob"), true, "control: the PUT admits bob");
  });

  it("an anonymous caller gets nothing under write: public, since the PUT refuses anonymous", async () => {
    const r = await world({ objectBinding: "implicit" });
    await putPolicy(r, "/a:v", { execute: ["public"], write: ["public"] });
    withheld(await failed(r, null));
    assert.deepEqual(await memberOf(r, "bob"), MEMBER, "control: the grant is live");
    assert.equal(await mayReplace(r, null), false);
  });
});

describe("what the member holds", () => {
  it("the innermost frame of the trailing stack, not an at line quoted in the text", async () => {
    const message =
      "Error: SECRET\n    at x (eval_script:99:99)\nmore\n    at f (eval_script:2:5)\n    at invoke (eval_script:7:3)\n";
    const r = await world({}, "a:v", message);
    assert.deepEqual(await memberOf(r, "alice"), {
      message,
      source: { name: "a:v" },
      line: 2,
      column: 5,
    });
  });

  it("has the message alone, with no position members, when the text ends in no stack", async () => {
    const message = `${SECRET} thrown value`;
    const r = await world({}, "a:v", message);
    assert.deepEqual(await memberOf(r, "alice"), { message });
  });

  // Positions count from 1, so a zero is not one: a script can write any stack text.
  for (const at of ["eval_script:0:0", "eval_script:0:5", "eval_script:0"]) {
    it(`has the message alone when the stack names ${at}`, async () => {
      const message = `Error: ${SECRET}\n    at invoke (${at})\n`;
      const r = await world({}, "a:v", message);
      assert.deepEqual(await memberOf(r, "alice"), { message });
    });
  }

  it("is absent for an empty message", async () => {
    const r = await world({}, "a:v", "");
    assert.equal(await memberOf(r, "alice"), undefined);
  });

  it("names a pattern verb by its pattern", async () => {
    const r = await world({}, "orders/{id}:view");
    const got = (await memberOf(r, "alice", "/orders/42:view")) as { source?: unknown };
    assert.deepEqual(got?.source, { name: "orders/{id}:view" });
  });

  it("carries the line and column the real runner reports for a throw at a known place", async () => {
    const r = rig({ runner: await makeRunner() });
    await put(r, "a:v", {
      src: `function invoke(input) {\n  throw new Error("${SECRET}");\n}`,
    });
    const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
    const f = ((await res.json()) as { restact_failure?: Record<string, unknown> }).restact_failure;
    assert.ok(f, "the owner gets the member");
    assert.match(String(f.message), /SECRET-7f3a/);
    const at = /eval_script:(\d+):(\d+)/.exec(String(f.message));
    assert.equal(f.line, 2, "the throw is on the source's second line");
    assert.deepEqual([f.line, f.column], [Number(at?.[1]), Number(at?.[2])]);
  });

  it("is never made from a verb's own returned error, whose text still reaches everyone", async () => {
    const r = await world();
    r.stub.handler = () => outErr("conflict", "the item is taken");
    for (const as of ["alice", "bob"]) {
      const res = await r.call("POST", "/a:v", { as, body: "x" });
      assert.equal(res.status, 409);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.detail, "the item is taken", as);
      assert.equal(body.restact_failure, undefined, as);
    }
  });
});

describe("the gate fails closed", () => {
  it("a read-only verb store: no caller may replace the code, so none gets the member", async () => {
    const r = rig({ objectBinding: "implicit", verbs: spyPuts(true).wrap });
    await r.innerVerbs.put?.(
      {
        pattern: "a",
        name: "v",
        declarations: { kind: "action" },
        owner: "alice",
        lang: "text/javascript",
        code: new TextEncoder().encode("raw"),
      },
      null,
    );
    r.stub.handler = () => outErr("script-error", MESSAGE);
    withheld(await failed(r, "alice"));
  });

  // Strict binding reads the anchor to decide the PUT; `fault` breaks that read only once the verb has run.
  for (const [name, fault] of [
    [
      "a failed anchor read",
      () => {
        throw new Error("store down");
      },
    ],
    [
      "an anchor record whose getter throws",
      () => ({
        get owner(): string {
          throw new Error("unreadable");
        },
        version: "1",
      }),
    ],
  ] as const) {
    it(`${name} withholds the member and leaves the answer otherwise as it was`, async () => {
      let armed = false;
      let hits = 0;
      const faulty = (inner: ObjectStore): ObjectStore =>
        new Proxy(inner, {
          get(t, k) {
            const v = Reflect.get(t, k, t);
            if (typeof v !== "function") return v;
            return (...a: unknown[]) => {
              if (armed && (k === "getAccess" || k === "getObject")) {
                hits++;
                return fault();
              }
              return v.apply(t, a);
            };
          },
        });
      const r = await world({ objects: faulty, objectBinding: "strict" });
      const ok = await failed(r, "alice");
      assert.deepEqual(ok.body.restact_failure, MEMBER, "control: the sound store admits alice");
      r.stub.handler = () => {
        armed = true;
        return outErr("script-error", MESSAGE);
      };
      const got = await failed(r, "alice");
      assert.ok(hits > 0, "the anchor read was reached");
      withheld(got);
      const { restact_failure: _m, ...rest } = ok.body;
      assert.deepEqual(got.body, rest);
    });
  }
});

// The runner quotes a returned key in its invalid-verb-response text, so that text is the runtime's message too.
describe("a response the server cannot send", () => {
  const FIXED = "the verb returned a response the server cannot send";

  async function sent(src: string) {
    const r = rig({ runner: await makeRunner(), httpVerbs: {} });
    await put(r, "a:v", { src, query: "http=true" });
    await putPolicy(r, "/a:v", { execute: ["public"] });
    return async (as: CallInit["as"]) => {
      const res = await r.call("POST", "/a:v", { ...(as === null ? {} : { as }), body: "x" });
      assert.equal(res.status, 500);
      const raw = await res.text();
      const body = JSON.parse(raw) as Record<string, unknown>;
      assert.equal(body.restact_code, "invalid-verb-response");
      return { raw, body };
    };
  }

  it("a malformed handle result: only the owner is told the returned key", async () => {
    const call = await sent(`function handle(i) { return { "${SECRET}": 1 }; }`);
    for (const as of ["bob", null]) {
      const { raw, body } = await call(as);
      assert.doesNotMatch(raw, /SECRET|7f3a|restact_failure/, String(as));
      assert.equal(body.detail, FIXED, String(as));
    }
    const mine = (await call("alice")).body;
    assert.equal(mine.detail, FIXED);
    const member = mine.restact_failure as { message?: string } | undefined;
    assert.match(String(member?.message), /handle returned 'SECRET-7f3a'/);
    assert.deepEqual(Object.keys(member ?? {}), ["message"], "no position without a stack");
  });

  it("control: a refused setter is the core's text, which names the rule to every caller", async () => {
    const call = await sent("function handle(i) { response.setStatus(299); return {}; }");
    const mine = (await call("alice")).body;
    const theirs = (await call("bob")).body;
    assert.match(String(theirs.detail), /299|status/i);
    assert.equal(theirs.detail, mine.detail);
    assert.equal(theirs.restact_failure, undefined);
    assert.equal(mine.restact_failure, undefined);
  });
});

describe("core.invoke", () => {
  it("carries failure on a refused result for an admitted principal, and not for another", async () => {
    const r = await world();
    const run = async (sub: string) => {
      const out = await r.core.invoke("a:v", new Uint8Array(), { principal: who(sub) });
      assert.equal(out.ok, false);
      return out as { status: number; code: string; detail?: string; failure?: unknown };
    };
    const mine = await run("alice");
    assert.deepEqual([mine.status, mine.detail], [422, SCRIPT_DETAIL]);
    assert.deepEqual(mine.failure, MEMBER);
    const theirs = await run("bob");
    assert.deepEqual([theirs.status, theirs.detail], [422, SCRIPT_DETAIL]);
    assert.equal(theirs.failure, undefined);
    assert.doesNotMatch(JSON.stringify(theirs), /SECRET|eval_script/);
  });

  it("control: a successful result carries none", async () => {
    const r = await world();
    r.stub.handler = () => outOk("fine");
    const out = await r.core.invoke("a:v", new Uint8Array(), { principal: who("alice") });
    assert.equal(out.ok, true);
    assert.equal("failure" in out, false);
  });
});
