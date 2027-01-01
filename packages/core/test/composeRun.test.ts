// ADR 0010 sections 1 to 6 at run time: what a composed call may name, the order of its checks, the tree's limits and
// how a refusal settles, on a stub runner (see compose.helpers.ts). Line numbers are draft-byrd-restact-protocol-00.md.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  act,
  actPublic,
  type CRig,
  calls,
  chain,
  composeRig,
  flakyVerbs,
  fn,
  IN_PROCESS,
  post,
  prog,
  put,
  type Step,
  verbProblem,
} from "./compose.helpers.ts";
import { aliceOperator } from "./dataPlane.helpers.ts";
import { clock, DETAIL } from "./deadline.helpers.ts";
import { deploy, putCode } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { MAX_INPUT, putPublic, putRaw, text, who } from "./invoke.helpers.ts";
import {
  assertAdmitted,
  assertWithheld,
  SCRIPT_TEXT,
  SECRET,
  TRAP_TEXT,
  thrown,
} from "./withheld.helpers.ts";

const body = async (res: Response) => ({ status: res.status, text: await res.text() });
const ok200 = async (res: Response, want: string) =>
  assert.deepEqual(await body(res), { status: 200, text: want });

describe("a call is admitted only for a declared edge (section 1)", () => {
  it("an undeclared route is 403 not-declared, costs no store read, and runs no child (l.1182-1183, l.1672)", async () => {
    const r = composeRig();
    await put(r, "c:v", { src: prog(["out", "child"]) });
    await act(r, "q:v", [["call", "c:v"]]);
    r.verbs.calls.length = 0;
    r.spy.calls.length = 0;
    r.stub.calls.length = 0;
    await verbProblem(await post(r, "q:v"), 403, "not-declared");
    // the root's own reads are the whole of it: resolving q:v
    assert.deepEqual(r.verbs.calls, ["candidates", "get"]);
    assert.equal(r.spy.calls.length, 0, "no object read");
    assert.equal(r.stub.calls.length, 1, "no child ran");
  });

  it("a record written straight to the store with an edge a/{id}:v, calling a/{id}:v, is 403 not-declared (l.542-543)", async () => {
    const r = composeRig();
    await put(r, "a/{id}:v", { src: prog(["out", "child"]) });
    await putRaw(r, "p:v", {
      declarations: { kind: "action", callGraph: [{ verb: "a/{id}:v", kind: "action" }] },
      src: prog(["call", "a/{id}:v"]),
    });
    await verbProblem(await post(r, "p:v"), 403, "not-declared");
    assert.equal(r.stub.calls.length, 1);
  });

  it("an edge a%2Fb:v runs the definition for the object named a%2Fb, never a/b (l.539-540)", async () => {
    // {id}-first patterns have no anchor, so strict binding refuses them; the subject here is edge resolution
    const r = composeRig({ operator: aliceOperator, objectBinding: "implicit" });
    await put(r, "{id}:v", { src: prog(["out", "ONE"]) });
    await put(r, "{id}/{id}:v", { src: prog(["out", "TWO"]) });
    await act(r, "p:v", [["call", "a%2Fb:v"]], ["a%2Fb:v"]);
    await ok200(await post(r, "p:v"), "ONE");
  });

  it("core.invoke of a/{id}:v is 400 invalid-input, though the definition exists", async () => {
    const r = composeRig();
    await put(r, "a/{id}:v", { src: prog(["out", "x"]) });
    const out = await r.core.invoke("a/{id}:v", new Uint8Array(), { principal: who("alice") });
    assert.deepEqual(
      [out.ok, !out.ok && out.status, !out.ok && out.code],
      [false, 400, "invalid-input"],
    );
    assert.equal(r.stub.calls.length, 0);
  });
});

describe("the child runs as the tree's principal, under its own policy (section 2)", () => {
  it("a child with execute owner: alice's tree runs it, bob's is 403 forbidden, the anonymous caller's is 401 with the challenge (l.1192-1201, l.1298-1302)", async () => {
    const r = composeRig();
    await put(r, "c:v", { src: prog(["out", "secret"]), query: "exec=owner" });
    await actPublic(r, "p:v", [["call", "c:v"]], ["c:v"]);
    await ok200(await post(r, "p:v", "alice"), "secret");
    await verbProblem(await post(r, "p:v", "bob"), 403, "forbidden");
    const anon = await post(r, "p:v", null);
    await verbProblem(anon, 401, "unauthorized");
    assert.equal(anon.headers.get("www-authenticate"), r.provider.challenge);
  });

  it("a function composing an action is 403 forbidden-side-effect and the child never runs (l.684-687, l.1219-1222)", async () => {
    const r = composeRig();
    // deployed while c:v is absent, so the edge is a function edge; c:v is then deployed as an action
    await fn(r, "f:v", [["call", "c:v"]], ["c:v"]);
    await put(r, "c:v", { src: prog(["out", "effect"]) });
    const res = await r.call("GET", "/f:v", { as: "alice" });
    await verbProblem(res, 403, "forbidden-side-effect");
    assert.equal(r.stub.calls.length, 1);
  });

  it("an action composing an action or a function runs", async () => {
    const r = composeRig();
    await put(r, "b:act", { src: prog(["out", "A"]) });
    await fn(r, "c:fn", [["out", "F"]]);
    await act(
      r,
      "p:v",
      [
        ["call", "b:act"],
        ["call", "c:fn"],
      ],
      ["b:act", "c:fn"],
    );
    await ok200(await post(r, "p:v"), "F");
    assert.equal(r.stub.calls.length, 3);
  });

  it("a stored edge kind that is not action counts as a function edge, so its action target is 403 forbidden-side-effect", async () => {
    const r = composeRig();
    await put(r, "c:v", { src: prog(["out", "effect"]) });
    await putRaw(r, "p:v", {
      declarations: { kind: "action", callGraph: [{ verb: "c:v", kind: "Action" }] },
      src: prog(["call", "c:v"]),
    });
    await verbProblem(await post(r, "p:v"), 403, "forbidden-side-effect");
    assert.equal(r.stub.calls.length, 1);
  });

  it("a stored child kind that is not function counts as an action, so a function cannot reach it", async () => {
    const r = composeRig();
    await putRaw(r, "c:v", { declarations: { kind: "Function" }, src: prog(["out", "effect"]) });
    await putRaw(r, "f:v", {
      declarations: { kind: "function", callGraph: [{ verb: "c:v", kind: "function" }] },
      src: prog(["call", "c:v"]),
    });
    await verbProblem(await r.call("GET", "/f:v", { as: "alice" }), 403, "forbidden-side-effect");
    assert.equal(r.stub.calls.length, 1);
  });

  it("any stored compose grant withholds compose: 403 forbidden", async () => {
    const r = composeRig();
    await put(r, "c:v", { src: prog(["out", "child"]) });
    await putRaw(r, "p:v", {
      declarations: {
        kind: "action",
        callGraph: [{ verb: "c:v", kind: "action" }],
        grants: { compose: "DENY" },
      },
      src: prog(["call", "c:v"]),
    });
    const b = await verbProblem(await post(r, "p:v"), 403, "forbidden");
    assert.equal(b.detail, "the verb is not granted compose");
    assert.deepEqual(r.stub.promised, [true]);
    assert.equal(r.stub.calls.length, 1);
  });

  it("a compose call that carries no remainingMs has no time left: 504 and the child never runs", async () => {
    const r = composeRig();
    await put(r, "c:v", { src: prog(["out", "child"]) });
    await act(r, "p:v", [["call", "c:v", { remaining: "none" }]], ["c:v"]);
    const b = await verbProblem(await post(r, "p:v"), 504, "timeout");
    assert.notEqual(b.detail, DETAIL, "the parent's wall ran out, not the request's (#240)");
    assert.equal(r.stub.calls.length, 1);
  });

  it("action root, function child, action grandchild: the grandchild is 403 forbidden-side-effect", async () => {
    const r = composeRig();
    await fn(r, "f:fn", [["call", "g:act"]], ["g:act"]);
    await put(r, "g:act", { src: prog(["out", "effect"]) });
    await act(r, "p:v", [["call", "f:fn"]], ["f:fn"]);
    await verbProblem(await post(r, "p:v"), 403, "forbidden-side-effect");
    assert.equal(r.stub.calls.length, 2, "the grandchild never ran");
  });

  it("an action whose function edge's target was redeployed as an action is 403 forbidden-side-effect (ruling N3, l.1219-1221)", async () => {
    const r = composeRig();
    await fn(r, "t:fn", [["out", "F"]]);
    await act(r, "p:v", [["call", "t:fn"]], ["t:fn"]);
    const res = await deploy(r, "t:fn", { as: "alice", kind: "action", src: prog(["out", "A"]) });
    assert.equal(res.status, 200);
    await verbProblem(await post(r, "p:v"), 403, "forbidden-side-effect");
    assert.equal(r.stub.calls.length, 1);
  });

  it("forbidden-side-effect is decided before the child's execute policy", async () => {
    const r = composeRig();
    await fn(r, "f:v", [["call", "c:v"]], ["c:v"], "exec=public");
    await put(r, "c:v", { src: prog(["out", "x"]), query: "exec=owner" });
    await verbProblem(await r.call("GET", "/f:v", { as: "bob" }), 403, "forbidden-side-effect");
  });

  it("a child requiring an unadvertised token is 501 to a principal with execute and 403 to one without (l.995-996)", async () => {
    const r = composeRig();
    const requires = { kind: "action", requiresFeatures: ["x-no-such-feature"] };
    await putRaw(r, "c:v", {
      declarations: requires,
      policy: { execute: "public" },
      src: prog(["out", "x"]),
    });
    await putRaw(r, "d:v", {
      declarations: requires,
      policy: { execute: "owner" },
      src: prog(["out", "x"]),
    });
    await actPublic(r, "p:v", [["call", "c:v"]], ["c:v"]);
    await actPublic(r, "q:v", [["call", "d:v"]], ["d:v"]);
    await verbProblem(await post(r, "p:v", "bob"), 501, "unsupported-feature");
    await verbProblem(await post(r, "q:v", "bob"), 403, "forbidden");
    await verbProblem(await post(r, "q:v", "alice"), 501, "unsupported-feature");
  });

  it("an unresolved child is 404 not-found, never verb-not-deployed (l.1229-1236)", async () => {
    const r = composeRig();
    await act(r, "p:v", [["call", "zz:no"]], ["zz:no"]);
    const b = await assertProblem(await post(r, "p:v"), 404, "not-found");
    assert.notEqual(b.restact_code, "verb-not-deployed");
  });

  for (const which of ["candidates", "get", "policy"] as const) {
    it(`${which === "policy" ? "an unparseable child policy" : `a throwing ${which}`} is 503 unavailable`, async () => {
      const { f, wrap } = flakyVerbs();
      const r = composeRig({ verbs: wrap });
      if (which === "policy") {
        await putRaw(r, "c:v", { policy: { bogus: 1 }, src: prog(["out", "x"]) });
      } else await put(r, "c:v", { src: prog(["out", "x"]) });
      await act(r, "p:v", [["call", "c:v"]], ["c:v"]);
      // the root's own resolution passes, the child's does not
      if (which !== "policy") f[which] = 1;
      await verbProblem(await post(r, "p:v"), 503, "unavailable");
      assert.equal(r.stub.calls.length, 1);
    });
  }
});

describe("a child's forged code reaches the parent settled, never as itself (#19, l.1704-1722)", () => {
  for (const code of ["timeout", "unauthorized", "composition-cycle"]) {
    it(`a child returning unminted ${code}: the parent's refusal is invalid-input naming it, and passed up it is 422 with no WWW-Authenticate or Retry-After`, async () => {
      const r = composeRig();
      await put(r, "c:v", { src: prog(["err", code, "x", false]) });
      await act(
        r,
        "p:v",
        [
          ["call", "c:v", { mode: "catch" }],
          ["out", "caught"],
        ],
        ["c:v"],
      );
      await ok200(await post(r, "p:v"), "caught");
      assert.equal(r.stub.caught[0]?.code, "invalid-input");
      assert.match(r.stub.caught[0]?.message ?? "", new RegExp(code));
      await act(r, "q:v", [["call", "c:v"]], ["c:v"]);
      const res = await post(r, "q:v");
      await verbProblem(res, 422, "invalid-input");
      assert.equal(res.headers.get("www-authenticate"), null);
      assert.equal(res.headers.get("retry-after"), null);
    });
  }

  it("a parent returning a handed code with another message is settled as its own: not-declared becomes 422 invalid-input naming it", async () => {
    const r = composeRig();
    await act(r, "p:v", [
      ["call", "zz:u", { mode: "catch" }],
      ["err", "not-declared", "I made this up", false],
    ]);
    const b = await verbProblem(await post(r, "p:v"), 422, "invalid-input");
    assert.match(String(b.detail), /not-declared/);
  });

  it("a minted code the frame's import did not hand and the runner table does not name is 500 internal", async () => {
    const r = composeRig();
    await act(r, "p:v", [
      ["call", "zz:u", { mode: "catch" }],
      ["err", "not-declared", "a pair nobody handed", true],
    ]);
    await verbProblem(await post(r, "p:v"), 500, "internal");
  });

  for (const [code, status] of [
    ["out-of-stock", 422],
    ["conflict", 409],
  ] as const) {
    it(`a child's own ${code} passed up unchanged is ${status} ${code} (l.1723-1725)`, async () => {
      const r = composeRig();
      await put(r, "c:v", { src: prog(["err", code, "none left", false]) });
      await act(r, "p:v", [["call", "c:v"]], ["c:v"]);
      await verbProblem(await post(r, "p:v"), status, code);
    });
  }

  it("a child's trap passed up is 500 trap; its host-error is 500 internal with the fixed detail", async () => {
    const r = composeRig();
    await put(r, "c:v", { src: prog(["err", "trap", "unreachable", true]) });
    await put(r, "d:v", { src: prog(["err", "host-error", "secret path", true]) });
    await act(r, "p:v", [["call", "c:v"]], ["c:v"]);
    await act(r, "q:v", [["call", "d:v"]], ["d:v"]);
    await verbProblem(await post(r, "p:v"), 500, "trap");
    const b = await verbProblem(await post(r, "q:v"), 500, "internal");
    assert.doesNotMatch(JSON.stringify(b), /secret path/);
  });

  it("a parent that catches a child's refusal and returns output answers 200", async () => {
    const r = composeRig();
    await act(r, "p:v", [
      ["call", "zz:u", { mode: "catch" }],
      ["out", "fine"],
    ]);
    await ok200(await post(r, "p:v"), "fine");
  });
});

describe("tree limits (section 3)", () => {
  it("a chain of 8 frames runs and a chain of 9 is 508 composition-cycle (l.1217-1218, OPT/COMP-05)", async () => {
    const a = composeRig();
    await ok200(await post(a, await chain(a, 8)), "leaf");
    const b = composeRig();
    await verbProblem(await post(b, await chain(b, 9)), 508, "composition-cycle");
  });

  it("the depth limit does not depend on time: with the clock frozen a chain of 8 runs and a chain of 9 is 508", async (t) => {
    clock(t);
    const a = composeRig();
    await ok200(await post(a, await chain(a, 8)), "leaf");
    const b = composeRig();
    await verbProblem(await post(b, await chain(b, 9)), 508, "composition-cycle");
  });

  it("a verb calling itself, and a to b to a, are 508", async () => {
    const r = composeRig();
    await act(r, "a:v", [["call", "a:v"]], ["a:v"]);
    await verbProblem(await post(r, "a:v"), 508, "composition-cycle");
    // Refused at the cycle, not at the depth bound: only the root ran.
    assert.equal(r.stub.calls.length, 1);
    const s = composeRig();
    await act(s, "a:v", [["call", "b:v"]], ["b:v"]);
    await act(s, "b:v", [["call", "a:v"]], ["a:v"]);
    await verbProblem(await post(s, "a:v"), 508, "composition-cycle");
    assert.equal(s.stub.calls.length, 2);
  });

  it("a/1:w calling a/2:w on one a/{id}:w definition is not a cycle", async () => {
    const r = composeRig();
    await act(
      r,
      "a/{id}:w",
      [
        ["when", "go", [["call", "a/2:w", { input: "stop" }]]],
        ["out", "done"],
      ],
      ["a/2:w"],
    );
    await ok200(await r.call("POST", "/a/1:w", { as: "alice", body: "go" }), "done");
    assert.equal(r.stub.calls.length, 2);
  });

  it("16 calls from one frame run and the 17th is 508; two children making 16 each run (restact#114, OPT/COMP-06)", async () => {
    const a = composeRig();
    await put(a, "c:v", { src: prog(["out", "ok"]) });
    await act(a, "p:v", [["call", "c:v", { times: 16 }]], ["c:v"]);
    await ok200(await post(a, "p:v"), "ok");
    assert.equal(a.stub.calls.length, 17);
    await act(a, "q:v", [["call", "c:v", { times: 17 }]], ["c:v"]);
    await verbProblem(await post(a, "q:v"), 508, "composition-cycle");

    const b = composeRig();
    await put(b, "c:v", { src: prog(["out", "ok"]) });
    await act(b, "m:v", [["call", "c:v", { times: 16 }]], ["c:v"]);
    await act(b, "p:v", [["call", "m:v", { times: 2 }]], ["m:v"]);
    await ok200(await post(b, "p:v"), "ok");
    assert.equal(b.stub.calls.length, 1 + 2 + 32);
  });

  it("20 undeclared calls followed by 16 declared ones run the 16 (an undeclared call is not counted)", async () => {
    const r = composeRig();
    await put(r, "c:v", { src: prog(["out", "ok"]) });
    await act(
      r,
      "p:v",
      [
        ["call", "zz:u", { times: 20, mode: "catch" }],
        ["call", "c:v", { times: 16 }],
      ],
      ["c:v"],
    );
    await ok200(await post(r, "p:v"), "ok");
    assert.equal(r.stub.calls.length, 17);
  });

  it("a compose input of 12 MiB + 1 is 413 payload-too-large and the child is not run; exactly 12 MiB runs", async () => {
    const r = composeRig();
    await put(r, "c:v", { src: prog(["out", "ok"]) });
    await act(r, "p:v", [["call", "c:v", { size: MAX_INPUT }]], ["c:v"]);
    await ok200(await post(r, "p:v"), "ok");
    assert.equal(r.stub.calls[1]?.input.length, MAX_INPUT);
    const s = composeRig();
    await put(s, "c:v", { src: prog(["out", "ok"]) });
    await act(s, "p:v", [["call", "c:v", { size: MAX_INPUT + 1 }]], ["c:v"]);
    await verbProblem(await post(s, "p:v"), 413, "payload-too-large");
    assert.equal(s.stub.calls.length, 1);
  });

  // For the third call the clock is frozen and each store read moves it on 200 ms, so the arithmetic is exact.
  it("the child's deadlineMs is the smaller of its wall limit and remainingMs less the store reads (l.1202-1207)", async (t) => {
    const { f, wrap } = flakyVerbs();
    const r = composeRig({ verbs: wrap });
    await put(r, "c:v", { src: prog(["out", "ok"]) });
    await put(r, "w:v", { src: prog(["out", "ok"]), query: "wall_ms=300" });
    await act(r, "p:v", [["call", "c:v", { remaining: 5000 }]], ["c:v"]);
    await act(r, "q:v", [["call", "w:v", { remaining: 5000 }]], ["w:v"]);
    await act(r, "s:v", [["call", "c:v", { remaining: 1000 }]], ["c:v"]);
    await post(r, "p:v");
    assert.equal(r.stub.calls[1]?.opts.deadlineMs, 2000, "its own default wall limit");
    r.stub.calls.length = 0;
    await post(r, "q:v");
    assert.equal(r.stub.calls[1]?.opts.deadlineMs, 300, "its own declared wall limit");
    r.stub.calls.length = 0;
    let now = 0;
    t.mock.method(performance, "now", () => now);
    f.onRead = () => {
      now += 200;
    };
    await post(r, "s:v");
    assert.equal(r.stub.calls[1]?.opts.deadlineMs, 600, "remainingMs less two reads");
  });

  it("with nothing left after the reads the child is 504 timeout and the runner is not called (l.1202-1207)", async () => {
    const { f, wrap } = flakyVerbs();
    const r = composeRig({ verbs: wrap });
    await put(r, "c:v", { src: prog(["out", "ok"]) });
    await act(r, "p:v", [["call", "c:v", { remaining: 50 }]], ["c:v"]);
    f.delay = 200;
    const b = await verbProblem(await post(r, "p:v"), 504, "timeout");
    assert.notEqual(b.detail, DETAIL, "the parent's wall ran out, not the request's (#240)");
    assert.equal(r.stub.calls.length, 1);
  });
});

// Each refusal of section 2, reached by one tree and passed up unchanged by its parent.
type Scn = {
  name: string;
  status: number;
  code: string;
  as?: string | null;
  get?: true; // a function root, which is called with GET
  setup: (r: CRig, flaky: ReturnType<typeof flakyVerbs>["f"]) => Promise<void>;
};
const child = (r: CRig, query = "") => put(r, "c:v", { src: prog(["out", "ok"]), query });
const scenarios: Scn[] = [
  {
    name: "not-declared",
    status: 403,
    code: "not-declared",
    setup: (r) => act(r, "p:v", [["call", "zz:u"]]),
  },
  {
    name: "composition-cycle",
    status: 508,
    code: "composition-cycle",
    setup: async (r) => {
      await child(r);
      await act(r, "p:v", [["call", "c:v", { times: 17 }]], ["c:v"]);
    },
  },
  {
    name: "payload-too-large",
    status: 413,
    code: "payload-too-large",
    setup: async (r) => {
      await child(r);
      await act(r, "p:v", [["call", "c:v", { size: MAX_INPUT + 1 }]], ["c:v"]);
    },
  },
  {
    name: "not-found",
    status: 404,
    code: "not-found",
    setup: (r) => act(r, "p:v", [["call", "c:v"]], ["c:v"]),
  },
  {
    name: "unavailable",
    status: 503,
    code: "unavailable",
    setup: async (r, flaky) => {
      await child(r);
      await act(r, "p:v", [["call", "c:v"]], ["c:v"]);
      flaky.candidates = 1;
    },
  },
  {
    name: "forbidden",
    status: 403,
    code: "forbidden",
    as: "bob",
    setup: async (r) => {
      await child(r, "exec=owner");
      await actPublic(r, "p:v", [["call", "c:v"]], ["c:v"]);
    },
  },
  {
    name: "unauthorized",
    status: 401,
    code: "unauthorized",
    as: null,
    setup: async (r) => {
      await child(r, "exec=owner");
      await actPublic(r, "p:v", [["call", "c:v"]], ["c:v"]);
    },
  },
  {
    name: "forbidden-side-effect",
    status: 403,
    code: "forbidden-side-effect",
    get: true,
    setup: async (r) => {
      await fn(r, "p:v", [["call", "c:v"]], ["c:v"]);
      await child(r);
    },
  },
  {
    name: "unsupported-feature",
    status: 501,
    code: "unsupported-feature",
    setup: async (r) => {
      await putRaw(r, "c:v", {
        declarations: { kind: "action", requiresFeatures: ["x-no-such-feature"] },
        src: prog(["out", "x"]),
      });
      await act(r, "p:v", [["call", "c:v"]], ["c:v"]);
    },
  },
  {
    name: "timeout",
    status: 504,
    code: "timeout",
    setup: async (r) => {
      await child(r);
      await act(r, "p:v", [["call", "c:v", { remaining: 0 }]], ["c:v"]);
    },
  },
];

describe("each refusal of section 2, passed up unchanged, answers its own status and code at the root", () => {
  for (const s of scenarios) {
    it(`${s.name} is ${s.status}, over HTTP and from core.invoke alike`, async () => {
      const mk = async () => {
        const fl = flakyVerbs();
        const r = composeRig({ verbs: fl.wrap });
        await s.setup(r, fl.f);
        return r;
      };
      const as = s.as === undefined ? "alice" : s.as;
      const a = await mk();
      const res = s.get ? await a.call("GET", "/p:v", { as: "alice" }) : await post(a, "p:v", as);
      await verbProblem(res, s.status, s.code);
      if (s.status === 401) assert.equal(res.headers.get("www-authenticate"), a.provider.challenge);
      assert.ok(a.stub.calls.length >= 1, "the root ran");

      const b = await mk();
      const out = await b.core.invoke("p:v", new TextEncoder().encode("x"), {
        principal: who(as),
      });
      assert.deepEqual(
        [out.ok, !out.ok && out.status, !out.ok && out.code],
        [false, s.status, s.code],
      );
    });
  }
});

describe("what the runner is handed and the log of a tree (sections 4 and 5)", () => {
  // ADR 0025 section 3: each interface is imported where the host grants it. Compose needs a full host, so in process
  // none is given; request and response need `httpVerbs`; host is ambient. The list is exact in each of the four, so a
  // new import or a grant given where it is not held both fail.
  for (const [name, flags, http, want] of [
    ["composition is advertised", undefined, false, ["compose", "host", "object"]],
    ["composition is not advertised", IN_PROCESS, false, ["host", "object"]],
    [
      "composition is advertised and httpVerbs is set",
      undefined,
      true,
      ["compose", "host", "object", "request", "response"],
    ],
    [
      "composition is not advertised and httpVerbs is set",
      IN_PROCESS,
      true,
      ["host", "object", "request", "response"],
    ],
  ] as const) {
    it(`the runner call carries exactly ${want.join(", ")}, and its result is a promise only when ${name} (ADR 0009, section 4)`, async () => {
      const r = composeRig({ ...(flags ? { flags } : {}), ...(http ? { httpVerbs: {} } : {}) });
      await put(r, "c:v", { src: prog(["out", "ok"]) });
      // In process `calls` is refused at deploy (section 6), so the edge is written straight to the store.
      await putRaw(r, "p:v", {
        declarations: { kind: "action", callGraph: [{ verb: "c:v", kind: "action" }] },
        src: prog(["call", "zz:u", { mode: "catch" }], ["call", "c:v"]),
      });
      await post(r, "p:v");
      assert.ok(
        r.stub.calls.length >= 1,
        "the runner was reached, so the loop below is not vacuous",
      );
      for (const c of r.stub.calls) {
        // ADR 0013: every frame also carries the `object` import (a sync store, so in process too).
        assert.deepEqual(Object.keys((c.opts.imports ?? {}) as object).sort(), [...want]);
        const { host } = c.opts.imports as { host?: object };
        assert.deepEqual(Object.keys(host ?? {}), ["apiRoot"]);
      }
      // In process there is no compose import, so no call is made and nothing is recorded.
      if (flags === undefined) {
        assert.ok(r.stub.promised.length >= 1);
        assert.ok(
          r.stub.promised.every((p) => p === true),
          JSON.stringify(r.stub.promised),
        );
      } else {
        assert.deepEqual(r.stub.promised, [], "no compose call reached the core");
      }
    });
  }

  it("log lines carry depth 0, 1 and 2 for root, child and grandchild, with the route the parent named", async () => {
    const seen: string[] = [];
    const r = composeRig({ log: (e, f) => seen.push(`${e.line}@${f.route}/${f.depth}`) });
    await put(r, "m/d:v", { src: prog(["log", "grand"], ["out", "g"]) });
    await act(
      r,
      "m/c:v",
      [
        ["log", "child"],
        ["call", "m/d:v"],
      ],
      ["m/d:v"],
    );
    await act(
      r,
      "m/root:v",
      [
        ["log", "root"],
        ["call", "m/c:v"],
      ],
      ["m/c:v"],
    );
    await ok200(await post(r, "m/root:v"), "g");
    assert.deepEqual(seen, ["root@m/root:v/0", "child@m/c:v/1", "grand@m/d:v/2"]);
  });

  it("an edge route holding a newline reaches the sink percent-encoded", async () => {
    const seen: string[] = [];
    // {id}-first patterns have no anchor, so strict binding refuses them; the subject here is the log sink
    const r = composeRig({
      log: (e, f) => seen.push(`${e.line}@${f.route}`),
      operator: aliceOperator,
      objectBinding: "implicit",
    });
    await put(r, "{id}:v", { src: prog(["log", "hi"], ["out", "ok"]) });
    // A stored edge can still run even though a new deployment cannot declare it.
    await putRaw(r, "p:v", {
      declarations: { kind: "action", callGraph: [{ verb: "a\nb:v", kind: "action" }] },
      src: prog(["call", "a\nb:v"]),
    });
    await ok200(await post(r, "p:v"), "ok");
    assert.deepEqual(seen, ["hi@a%0Ab:v"]);
  });

  it("an onLog given to core.invoke receives every frame's lines and the core's log none", async () => {
    const core: string[] = [];
    const mine: string[] = [];
    const r = composeRig({ log: (e) => core.push(e.line) });
    await put(r, "c:v", { src: prog(["log", "child"], ["out", "ok"]) });
    await act(
      r,
      "p:v",
      [
        ["log", "root"],
        ["call", "c:v"],
      ],
      ["c:v"],
    );
    const out = await r.core.invoke("p:v", new Uint8Array(), {
      principal: who("alice"),
      onLog: (e, f) => mine.push(`${e.line}@${f.route}/${f.depth}`),
    });
    assert.equal(out.ok && text(out.output), "ok");
    assert.deepEqual(mine, ["root@p:v/0", "child@c:v/1"]);
    assert.deepEqual(core, []);
  });
});

describe("a composed callee's runtime message (ADR 0045)", () => {
  const RAN = ["err", "script-error", thrown(), false] as const;
  // bob's root over alice's callee: the caller of a tree and the owner of the failed verb differ. The root is open, so
  // alice can call it.
  const bobsRoot = async (r: CRig, route: string, steps: Step[], edges: string[]) => {
    const res = await deploy(r, route, {
      as: "bob",
      src: prog(...steps),
      query: `exec=public&${calls(...edges)}`,
    });
    assert.equal(res.status, 201, await res.clone().text());
  };

  it("the calling verb that catches it is handed the code and the fixed text only, and its own answer carries nothing", async () => {
    const r = composeRig();
    await put(r, "c:v", { src: prog([...RAN]) });
    await put(r, "d:v", { src: prog(["err", "trap", `Trap ${SECRET}`, true]) });
    await act(
      r,
      "p:v",
      [
        ["call", "c:v", { mode: "catch" }],
        ["call", "d:v", { mode: "catch" }],
        ["out", "fine"],
      ],
      ["c:v", "d:v"],
    );
    // alice owns all three: admission decides what she is told, never what a verb's code is handed.
    await ok200(await post(r, "p:v"), "fine");
    assert.deepEqual(
      r.stub.caught.map((c) => ({ code: c.code, message: c.message })),
      [
        { code: "script-error", message: SCRIPT_TEXT },
        { code: "trap", message: TRAP_TEXT },
      ],
    );
  });

  it("the callee's owner is told it through another's root verb; the root's owner, who may not replace the callee, is not", async () => {
    const r = composeRig();
    await putPublic(r, "c:v", { src: prog([...RAN]) });
    await bobsRoot(r, "p:v", [["call", "c:v"]], ["c:v"]);
    await assertWithheld(await post(r, "p:v", "bob"));
    await assertAdmitted(await post(r, "p:v", "alice"), "c:v");
    // The premise, by the write route itself.
    const code = (as: string) => putCode(r, "/c:v", { as, src: prog(["out", "x"]) });
    assert.equal((await code("bob")).status, 403);
    assert.ok((await code("alice")).ok);
  });

  it("a parent that throws the first of two same-coded refusals reports the second, and only to who may replace that one", async () => {
    const r = composeRig();
    await put(r, "c:v", { src: prog(["err", "script-error", thrown("FIRST-1c"), false]) });
    const res = await deploy(r, "d:v", {
      as: "bob",
      src: prog([...RAN]),
      query: "exec=public",
    });
    assert.equal(res.status, 201);
    await actPublic(
      r,
      "p:v",
      [
        ["call", "c:v", { mode: "catch" }],
        ["call", "d:v", { mode: "catch" }],
        ["err", "script-error", SCRIPT_TEXT, true],
      ],
      ["c:v", "d:v"],
    );
    await assertWithheld(await post(r, "p:v", "alice"));
    await assertAdmitted(await post(r, "p:v", "bob"), "d:v");
  });
});
