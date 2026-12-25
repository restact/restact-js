// A composed call never runs seal: on a mount path it is 403, off it 404, whatever is stored at either. What
// composition itself refuses first keeps its own code, and the input goes nowhere.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { type CRig, composeRig, prog, type Step } from "./compose.helpers.ts";
import { seed } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw, verbProblem } from "./invoke.helpers.ts";
import { backendOf, captureLogs, MOUNTS, OWNER_ONLY, VALUE } from "./secrets.helpers.ts";

const DETAIL = "seal is called only by its own HTTP request, never by a verb or a tool call";
const ON = "vault/db:seal";
const OFF = "pets/fido:seal";

type Parent = "action" | "function" | "HTTP verb";
type Edge = "action" | "function";
type World = {
  target?: string;
  parent?: Parent;
  edge?: Edge | null; // null declares none
  stored?: boolean; // a verb is stored under seal at the target
  object?: boolean; // an object exists at the target
  call?: Extract<Step, ["call", ...unknown[]]>[2];
};

// The parent is written straight to the store, so each kind of edge can be declared whatever the target is.
async function world(t: TestContext, w: World) {
  const { target = ON, parent = "action", edge = "action", stored = true, object = true } = w;
  const logs = captureLogs(t);
  const b = backendOf();
  const r = composeRig({ secrets: { mounts: MOUNTS, backend: b }, httpVerbs: {} });
  const path = `/${target.split(":")[0]}`;
  if (stored) {
    await putRaw(r, target, { policy: { execute: ["public"] }, src: prog(["out", "stored-ran"]) });
  }
  if (object) await seed(r.inner, path, { policy: OWNER_ONLY, members: { label: "keep" } });
  await putRaw(r, "a/b:v", {
    declarations: {
      kind: parent === "function" ? "function" : "action",
      ...(parent === "HTTP verb"
        ? { httpVerb: { requestHeaders: [], produces: [], redirects: "none" } }
        : {}),
      ...(edge === null ? {} : { callGraph: [{ verb: target, kind: edge }] }),
    },
    src: prog(["call", target, { input: VALUE, mode: "catch", ...w.call }]),
  });
  r.spy.calls.length = 0;
  r.verbs.calls.length = 0;
  const run = () =>
    r.call(parent === "function" ? "GET" : "POST", "/a/b:v", {
      as: "alice",
      ...(parent === "function" ? {} : { body: "x" }),
    });
  return { r, b, logs, run, path };
}

async function untouched(w: Awaited<ReturnType<typeof world>>, object: boolean, answer: string) {
  const { r, b, logs, path } = w;
  assert.equal(r.stub.calls.length, 1, "only the caller ran");
  assert.deepEqual(b.ops, [], "no backend call");
  assert.deepEqual(r.spy.calls, [], "the object store is not touched");
  assert.equal(
    r.verbs.calls.filter((c) => c === "candidates").length,
    1,
    "the verb store is read for the caller alone",
  );
  assert.deepEqual(
    (await r.inner.getObject(path))?.members,
    object ? { label: "keep" } : undefined,
  );
  assert.ok(!answer.includes(VALUE) && !logs.join("\n").includes(VALUE), "the input is nowhere");
}

// What the calling verb catches, and nothing else happening.
async function caughtBy(t: TestContext, w: World, code: string) {
  const at = await world(t, w);
  const res = await at.run();
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.deepEqual(
    at.r.stub.caught.map((c) => c.code),
    [code],
  );
  if (code === "forbidden") assert.equal(at.r.stub.caught[0]?.message, DETAIL);
  await untouched(at, w.object ?? true, text);
}

describe("an action composing seal over an action edge", () => {
  for (const [target, code] of [
    [ON, "forbidden"],
    [OFF, "not-found"],
  ] as const) {
    for (const stored of [true, false]) {
      for (const object of [true, false]) {
        const at = `${stored ? "a" : "no"} stored seal, ${object ? "an" : "no"} object`;
        it(`${target}, ${at}: ${code}`, (t) => caughtBy(t, { target, stored, object }, code));
      }
    }
  }
});

describe("a composed seal that is a side effect for its parent", () => {
  const cases: [Parent, Edge][] = [
    ["action", "function"],
    ["function", "action"],
    ["function", "function"],
    ["HTTP verb", "action"],
    ["HTTP verb", "function"],
  ];
  for (const [parent, edge] of cases) {
    for (const [target, code] of [
      [ON, "forbidden-side-effect"],
      [OFF, "not-found"],
    ] as const) {
      it(`${parent} parent, ${edge} edge, ${target}: ${code}`, (t) =>
        caughtBy(t, { target, parent, edge }, code));
    }
  }
});

describe("what composition refuses first", () => {
  it("an undeclared edge is not-declared", (t) => caughtBy(t, { edge: null }, "not-declared"));

  it("an input over the limit is payload-too-large", (t) =>
    caughtBy(t, { call: { size: 12 * 1024 * 1024 + 1 } }, "payload-too-large"));

  it("the 17th call of a frame is composition-cycle, the 16 before it forbidden", async (t) => {
    const at = await world(t, { call: { times: 17 } });
    assert.equal((await at.run()).status, 200);
    assert.deepEqual(
      at.r.stub.caught.map((c) => c.code),
      [...Array<string>(16).fill("forbidden"), "composition-cycle"],
    );
  });
});

describe("a parent that lets the refusal out", () => {
  const answered = async (t: TestContext, target: string) => {
    const at = await world(t, { target, call: { mode: "pass" } });
    return { at, res: await at.run() };
  };
  const clean = async (r: CRig, res: Response) => {
    assert.ok(!(await res.clone().text()).includes(VALUE));
    assert.equal(r.stub.calls.length, 1);
  };

  it("answers 403 with the fixed detail on a mount path", async (t) => {
    const { at, res } = await answered(t, ON);
    await clean(at.r, res);
    assert.equal((await verbProblem(res, 403, "forbidden")).detail, DETAIL);
  });

  it("control: off the mount it answers 404", async (t) => {
    const { at, res } = await answered(t, OFF);
    await clean(at.r, res);
    await assertProblem(res, 404, "not-found");
  });
});
