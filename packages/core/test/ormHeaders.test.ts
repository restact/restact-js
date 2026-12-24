// A custom store may answer candidates with class instances whose fields are prototype getters (an ORM row). The
// core must read them like plain objects; a getter that throws still fails closed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbHeader, VerbStore } from "../src/index.ts";
import { act, composeRig, IN_PROCESS, post } from "./compose.helpers.ts";
import { rig } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putFn, putPublic, putRaw, who } from "./invoke.helpers.ts";
import { objectRig, run } from "./object.helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);

class Row {
  #h: VerbHeader;
  constructor(h: VerbHeader) {
    this.#h = h;
  }
  get pattern() {
    return this.#h.pattern;
  }
  get name() {
    return this.#h.name;
  }
  get declarations() {
    return this.#h.declarations;
  }
  get owner() {
    return this.#h.owner;
  }
  get policy() {
    return this.#h.policy;
  }
  get version() {
    return this.#h.version;
  }
}

// The rows are class instances with no own data properties, so a spread of one is empty.
function orm(counter: { asked: number } = { asked: 0 }) {
  return (v: VerbStore): VerbStore => ({
    ...v,
    candidates: (p, n) => {
      counter.asked++;
      const out = v.candidates(p, n) as VerbHeader[];
      return out.map((h) => new Row(h) as unknown as VerbHeader);
    },
  });
}

describe("candidates answered with prototype-getter rows", () => {
  it("the fixture rows have no own properties, so the test is about getters", () => {
    const row = new Row({ pattern: "a", name: "v", declarations: {}, owner: "o", version: "1" });
    assert.deepEqual(Object.keys(row), []);
    assert.equal(row.pattern, "a");
  });

  it("an invocation resolves and runs over HTTP and core.invoke", async () => {
    const c = { asked: 0 };
    const r = rig({ verbs: orm(c) });
    await putFn(r, "a:v", { src: "S" });
    c.asked = 0;
    const res = await r.call("GET", "/a/b:v", { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    const out = await r.core.invoke("a/b:v", enc("x"), { principal: who("alice") });
    assert.equal(out.ok, true);
    assert.deepEqual(
      r.stub.calls.map((x) => x.source),
      ["S", "S"],
    );
    assert.equal(c.asked, 2, "the rows came from the intercepted candidates");
  });

  it("a composed child resolves", async () => {
    const c = { asked: 0 };
    const r = composeRig({ verbs: orm(c) });
    await put(r, "c:v", { src: JSON.stringify([["out", "child"]]) });
    await act(r, "p:v", [["call", "c/d:v"]], ["c/d:v"]);
    c.asked = 0;
    const res = await post(r, "p:v");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(c.asked, 2, "one candidates call for the parent and one for the child");
  });

  for (const [name, flags] of [
    ["the pool", undefined],
    ["in process", IN_PROCESS],
  ] as const) {
    for (const call of ["shape", "shapeAt"] as const) {
      it(`${name}: ${call} lists the verb and applies its policy to a caller who may not see it`, async () => {
        const c = { asked: 0 };
        const r = objectRig({ ...(flags ? { flags } : {}), verbs: orm(c) });
        r.use((o) => (call === "shape" ? o.shape?.() : o.shapeAt?.("p/q")));
        await putPublic(r, "p/q:go");
        await putPublic(r, "p:x");
        await putRaw(r, "p/q:y", { policy: { read: ["owner"], execute: ["owner"] } });
        await putPublic(r, "p/{id}:y");
        c.asked = 0;
        const seen = async (as: string) => {
          const res = await run(r, "p/q:go", as);
          assert.equal(res.status, 200, JSON.stringify(res.out));
          return (res.out as { verbs: string[] }).verbs;
        };
        const bob = await seen("bob");
        const alice = await seen("alice");
        assert.ok(c.asked >= 2, "the rows came from the intercepted candidates");
        assert.ok(bob.includes("x") && !bob.includes("y"), `bob: ${bob}`);
        assert.ok(alice.includes("x") && alice.includes("y"), `alice: ${alice}`);
      });
    }
  }

  it("a getter that throws on a row is still 503 and its text is not the answer", async () => {
    const r = rig({
      verbs: (v) => ({
        ...v,
        candidates: (p, n) => {
          const real = v.candidates(p, n) as VerbHeader[];
          const bad = Object.create(
            {
              get pattern(): string {
                throw new Error("HOST-SECRET");
              },
            },
            { name: { get: () => "v" } },
          );
          return [...real.map((h) => new Row(h) as unknown as VerbHeader), bad];
        },
      }),
    });
    await putFn(r, "a:v", { src: "S" });
    const res = await r.call("GET", "/a/b:v", { as: "alice" });
    const text = await res.clone().text();
    await assertProblem(res, 503, "unavailable");
    assert.ok(!text.includes("HOST-SECRET"));
    assert.deepEqual(r.stub.calls, []);
  });
});
