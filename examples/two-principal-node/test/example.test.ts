// The two-principal walkthrough: one verb, two callers, and the data each caller's policies admit.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createExample, type Example, type Step, walkthrough } from "../src/example.ts";

const OBJECT = "rest-act:plugin/object";
const COMPOSE = "rest-act:plugin/compose";

// The step bodies are parsed JSON or text; searching the serialized form keeps the test off the verb's output shape.
const text = (s: Step) => JSON.stringify(s.body);

describe("the two-principal walkthrough", () => {
  let ex: Example;
  let steps: Step[];
  const step = (name: string): Step => {
    const s = steps.find((x) => x.name === name);
    assert.ok(s, `no step named ${name}`);
    return s;
  };

  before(async () => {
    ex = await createExample();
    steps = await walkthrough(ex);
  });
  after(() => ex?.close());

  it("runs the steps in the documented order, each with who, method, path and a status", () => {
    assert.deepEqual(
      steps.map((s) => s.name),
      [
        "alice-seeds",
        "bob-seeds",
        "alice-seeds-shared",
        "ops-deploys",
        "alice-invokes",
        "bob-invokes",
        "grants",
        "bob-deploys-under-alice",
        "bob-deploys-under-shared",
        "alice-deploys-own",
        "bob-replaces-ops-verb",
        "alice-invokes-again",
      ],
    );
    for (const s of steps) {
      assert.equal(typeof s.who, "string", s.name);
      assert.match(s.method, /^(GET|POST|PUT|DELETE)$/, s.name);
      assert.ok(s.path.startsWith("/"), `${s.name}: path ${s.path}`);
      assert.equal(Number.isInteger(s.status), true, s.name);
    }
  });

  it("each principal creates the object at its own path (201)", () => {
    const a = step("alice-seeds");
    const b = step("bob-seeds");
    assert.deepEqual([a.who, a.method, a.status], ["alice", "PUT", 201]);
    assert.deepEqual([b.who, b.method, b.status], ["bob", "PUT", 201]);
    assert.match(a.path, /notes\/alice$/);
    assert.match(b.path, /notes\/bob$/);
  });

  it("alice makes a note public to read while only she may write it (201)", () => {
    const s = step("alice-seeds-shared");
    assert.deepEqual([s.who, s.method, s.status], ["alice", "PUT", 201]);
    assert.match(s.path, /notes\/shared$/);
  });

  it("the operator deploys one root-scope verb (201)", () => {
    const s = step("ops-deploys");
    assert.deepEqual([s.who, s.method, s.status], ["ops", "POST", 201]);
  });

  it("the same verb answers alice with her note and never bob's", () => {
    const a = step("alice-invokes");
    assert.equal(a.who, "alice");
    assert.equal(a.status, 200);
    assert.match(text(a), /notes\/alice/);
    assert.match(text(a), /notes\/shared/, "a note whose policy admits her is listed");
    assert.doesNotMatch(text(a), /notes\/bob/);
  });

  it("the same verb answers bob with his note and never alice's", () => {
    const a = step("alice-invokes");
    const b = step("bob-invokes");
    assert.equal(b.who, "bob");
    assert.equal(b.status, 200);
    assert.match(text(b), /notes\/bob/);
    assert.match(
      text(b),
      /notes\/shared/,
      "a note owned by alice is listed when its policy admits bob",
    );
    assert.doesNotMatch(text(b), /notes\/alice/);
    assert.equal(b.method, a.method, "both call the verb the same way");
    assert.equal(b.path, a.path, "both call the same verb at the same route");
  });

  it("the grants step shows the object import and, under the compose ceiling, no compose", () => {
    const s = step("grants");
    assert.equal(s.method, "GET");
    assert.equal(s.status, 200);
    assert.ok(text(s).includes(OBJECT), "the verb's interfaces list the object import");
    assert.ok(!text(s).includes(COMPOSE), "the host's compose ceiling keeps compose off the list");
    const doc = s.body as {
      service?: { features?: string[] };
      verbs?: { route: string; verb: { capabilities?: { interfaces?: string[] } } }[];
    };
    assert.ok(!doc.service?.features?.includes("composition"), "no composition feature");
    const mine = doc.verbs?.find((v) => v.route.startsWith(":"));
    assert.ok(mine, "the operator's root-scope verb is in discovery");
    assert.deepEqual(mine.verb.capabilities?.interfaces, [
      "rest-act:plugin/host",
      "rest-act:plugin/object",
    ]);
  });

  it("bob cannot deploy under alice's namespace: 409 object-binding, the answer for an object he may not read", () => {
    const s = step("bob-deploys-under-alice");
    assert.equal(s.who, "bob");
    assert.equal(s.status, 409);
    assert.equal((s.body as { restact_code?: string }).restact_code, "object-binding");
    assert.match(s.path, /notes\/alice/);
  });

  it("bob cannot deploy under a note alice made public: reading it does not give him her write authority", () => {
    const s = step("bob-deploys-under-shared");
    assert.equal(s.who, "bob");
    assert.equal(s.status, 403);
    const b = s.body as { restact_code?: string; detail?: string };
    assert.equal(b.restact_code, "forbidden");
    assert.match(String(b.detail), /only the owner/);
    assert.match(s.path, /notes\/shared/);
  });

  it("alice deploys a verb under her own namespace (201)", () => {
    const s = step("alice-deploys-own");
    assert.equal(s.who, "alice");
    assert.equal(s.status, 201);
    assert.match(s.path, /notes\/alice/);
  });

  it("bob cannot replace the operator's root-scope verb: 403 forbidden", () => {
    const s = step("bob-replaces-ops-verb");
    assert.equal(s.who, "bob");
    assert.equal(s.status, 403);
    const b = s.body as { restact_code?: string; detail?: string };
    assert.equal(b.restact_code, "forbidden");
    assert.match(String(b.detail), /only an operator/);
  });

  it("the operator's verb still runs after the refused replacement, with the same answer", () => {
    const first = step("alice-invokes");
    const again = step("alice-invokes-again");
    assert.equal(again.who, "alice");
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, first.body);
    assert.equal(again.path, first.path);
  });
});
