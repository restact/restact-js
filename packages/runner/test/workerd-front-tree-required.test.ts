// W6b (W6 decisions section 3, T-b16): from this slice the front refuses an invoke that names no tree. The core passes a
// tree on every driver call, so a missing one is a host that bypassed it, and a composed frame admitted as a new root
// could deadlock past the slot count or put an identified caller in the anonymous bucket. validate and compile keep an
// optional tree and run as before. The wrapper in workerd-front-helpers.ts adds a tree for the other front tests; these
// tests use the front as it is (`raw`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { errOf, IN, isErr, mk, opts, SRC, wasmCall } from "./workerd-front-helpers.ts";

const NO_TREE = [
  ["no tree member", (o: Record<string, unknown>) => o],
  ["tree: undefined", (o: Record<string, unknown>) => ({ ...o, tree: undefined })],
] as const;

for (const [what, shape] of NO_TREE) {
  test(`invoke with ${what} is host-error "tree is required": nothing is admitted and no event is raised`, async () => {
    const { raw, fake, events } = await mk();
    const o = await raw.invoke(SRC, IN, shape(opts()) as never);
    assert.ok(isErr(o, "host-error"), JSON.stringify(o));
    assert.match(errOf(o).message, /tree is required/);
    assert.deepEqual(fake.log, [], "the namespace was never reached");
    assert.deepEqual(events, []);
  });

  test(`wasmVerbs.invoke with ${what} is host-error "tree is required": nothing is admitted`, async () => {
    const { raw, fake, events } = await mk();
    const o = await raw.wasmVerbs.invoke(new Uint8Array(8), IN, shape(wasmCall()) as never);
    assert.ok(isErr(o, "host-error"), JSON.stringify(o));
    assert.match(errOf(o).message, /tree is required/);
    assert.deepEqual(fake.log, []);
    assert.deepEqual(events, []);
  });
}

test("a refused invoke does not poison the next one: the same front serves a call that has a tree", async () => {
  const { raw, fake } = await mk();
  assert.ok(isErr(await raw.invoke(SRC, IN, opts() as never), "host-error"));
  const o = await raw.invoke(SRC, IN, opts({ tree: { token: "t1" } }));
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.ok(fake.ops("tryAdmit").length >= 1, "the call with a tree reached the namespace");
});

test("an invoke with a tree is not refused for want of one (a positive control for the refusals above)", async () => {
  const { raw } = await mk();
  const o = await raw.invoke(SRC, IN, opts({ tree: { token: "t2", tenant: "anon" } }));
  assert.equal(o.ok, true, JSON.stringify(o));
  const w = await raw.wasmVerbs.invoke(new Uint8Array(8), IN, wasmCall({ tree: { token: "t3" } }));
  assert.ok(w.ok || !/tree is required/.test(errOf(w).message), JSON.stringify(w));
});

test("validate with no tree still runs, on the anonymous slots, as before", async () => {
  const { raw, fake } = await mk();
  const o = await raw.validate(SRC);
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.ok(
    fake.ops("tryAdmit").length >= 1,
    "validate reached the namespace (the intercept fired)",
  );
});

test("compile with no tree is admitted as before: it is not refused for want of a tree", async () => {
  const { raw, fake } = await mk();
  // The fake executor builds no artifact, so the reply is not the point; the admission is.
  const o = await raw.wasmVerbs.compile(new Uint8Array(8), { recompile: false });
  assert.ok(o.ok || !/tree is required/.test(errOf(o).message), JSON.stringify(o));
  assert.ok(
    fake.ops("tryAdmit").length >= 1,
    "compile reached the namespace (the intercept fired)",
  );
});
