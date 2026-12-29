// The ADR 0019 refusal names the runner's own reason (ADR 0026 section 11). A driver that holds back `preempts`
// can say why with `preemptsReason`; the core appends it, bounded and printable, so the operator sees the cause.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCore, memoryStore } from "../src/index.ts";
import { fakeProvider, stubRunner } from "./helpers.ts";

function build(runner: object, trusted?: boolean) {
  const m = memoryStore();
  return createCore({
    basePath: "/restact",
    runner: runner as never,
    ...(trusted === undefined ? {} : { trustedVerbs: trusted }),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: fakeProvider(),
    etagKey: "k".repeat(32),
  });
}
function refusal(runner: object): string {
  try {
    build(runner);
  } catch (e) {
    assert.ok(e instanceof TypeError, "a TypeError");
    return e.message;
  }
  assert.fail("createCore constructed");
}
const reasoned = (preemptsReason: unknown) =>
  Object.assign(stubRunner(), { preempts: false, preemptsReason });

// The text core.ts throws today; if it is reworded this pin follows it.
const TODAY =
  "createCore: the runner cannot preempt a running verb. For verbs you do not control, use createPool " +
  "from @restact/runner/node (Node, Deno and Bun), createProcessPool from @restact/runner/process " +
  "(Node on Linux, for tenants who do not trust each other), createWorkerdDriver from " +
  "@restact/runner/workerd (hosted Cloudflare Workers) or createExternalDriver from " +
  "@restact/runner/workerd/external (self-hosted workerd, with a server on Linux). Set trustedVerbs: " +
  "true only when every verb the store can return is your own.";
const SAYS = "The runner says: ";

describe("the refusal of a runner that cannot preempt names the runner's reason", () => {
  it("9c.02 keeps the ADR 0019 text and appends the reason at the end", () => {
    const m = refusal(reasoned("the gate is closed until the hosted contract job passes"));
    assert.ok(m.startsWith(TODAY), m);
    assert.ok(m.endsWith(`${SAYS}the gate is closed until the hosted contract job passes.`), m);
  });

  it("replaces every character outside printable ASCII, so a newline cannot split a log line", () => {
    const odd = String.fromCharCode(13, 0, 0xe9, 0x202e, 0x7f);
    const m = refusal(reasoned(`line one\nline two${odd} end`));
    assert.doesNotMatch(m, /[^\x20-\x7e]/);
    assert.ok(m.endsWith(`${SAYS}line one?line two????? end.`), m);
  });

  it("cuts a 1,000 character reason to 300", () => {
    const m = refusal(reasoned("a".repeat(1000)));
    assert.ok(
      m.endsWith(`${SAYS}${"a".repeat(300)}.`),
      "300 characters, then the closing full stop",
    );
  });

  for (const [name, reason] of [
    ["absent", undefined],
    ["not a string", 42],
    ["an object", { text: "x" }],
    ["null", null],
    ["an empty string", ""],
  ] as [string, unknown][]) {
    it(`${name}: the message is today's, byte for byte`, () => {
      assert.equal(refusal(reasoned(reason)), TODAY);
    });
  }

  it("a runner with no reason property at all gets today's message", () => {
    assert.equal(refusal(stubRunner()), TODAY);
  });

  // The reason is advice, never authority: it cannot stand in for the host's own opt-in.
  it("a reason does not construct the core, and trustedVerbs: true still does", () => {
    assert.throws(() => build(reasoned("trust me")), /cannot preempt/);
    assert.doesNotThrow(() => build(reasoned("the gate is closed"), true));
  });

  it("a preempting runner constructs whatever its reason says", () => {
    const r = Object.assign(stubRunner(), { preempts: true, preemptsReason: "ignored" });
    assert.doesNotThrow(() => build(r));
  });
});
