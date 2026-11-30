// ADR 0023 section 5: the two kinds of answer a client tells apart by the problem detail, over HTTP invoke, /mcp
// tools/call and core.invoke, on a fake runner. Retry-After values are in retryAfter.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  detailOf,
  FAILED,
  INTEGRITY,
  INTEGRITY_MESSAGE,
  MARK,
  MAY_HAVE_WRITTEN,
  minted,
  NOTHING_RAN,
  OPERATOR,
  OPERATOR_MESSAGE,
  retryMembers,
  SURFACES,
  TIMEOUT,
  UNAVAILABLE,
} from "./clientTexts.helpers.ts";
import { act, composeRig, flakyVerbs, post, prog, put as putC } from "./compose.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { clock, DETAIL, MS, until } from "./deadline.helpers.ts";
import { deploy, ROUTE } from "./deploy.helpers.ts";
import { assertProblem, outErr, stubRunner } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import {
  artifactKey,
  COMPONENT,
  deployWasm,
  fakeWasm,
  PIN,
  refuse,
  runErr,
  steerStore,
  wasmRig,
} from "./wasm.helpers.ts";

// One verb whose runner answers `outcome`; a function outcome throws or returns as the runner would.
async function answerWith(via: (typeof SURFACES)[number][1], outcome: unknown | (() => never)) {
  const r = rig({ mcp: true });
  await put(r, "a:v");
  r.stub.handler =
    typeof outcome === "function" ? (outcome as () => never) : () => outcome as never;
  const a = await via(r, "a:v");
  // The intercept fired: a stub that was never called would make every case below vacuous.
  assert.equal(r.stub.calls.length, 1, "the runner was reached");
  return a;
}

for (const [name, via] of SURFACES) {
  describe(`client texts, ${name}`, () => {
    it("a minted unavailable is 503 and says nothing ran", async () => {
      const a = await answerWith(via, minted("unavailable", MARK));
      assert.equal(a.status, 503);
      assert.equal(a.code, "unavailable");
      assert.equal(a.detail, detailOf(UNAVAILABLE, NOTHING_RAN));
      assert.ok(!a.raw.includes(MARK), "no driver text reaches the client");
    });

    it("a verb's time limit is 504 and says it may have written", async () => {
      const a = await answerWith(via, minted("timeout", MARK));
      assert.equal(a.status, 504);
      assert.equal(a.code, "timeout");
      assert.equal(a.detail, detailOf(TIMEOUT, MAY_HAVE_WRITTEN));
      assert.ok(!a.raw.includes(MARK));
    });

    // A lost executor (exit, error) and a breach reach the core as the same minted host-error: one text for both.
    for (const msg of [
      `executor exited with code 1 ${MARK}`,
      `protocol breach: wrong id ${MARK}`,
    ]) {
      it(`a minted host-error (${msg.split(" ").slice(0, 2).join(" ")}) is 500 internal with the shared text`, async () => {
        const a = await answerWith(via, minted("host-error", msg));
        assert.equal(a.status, 500);
        assert.equal(a.code, "internal");
        assert.equal(a.detail, detailOf(FAILED, MAY_HAVE_WRITTEN));
        assert.ok(!a.raw.includes(MARK), "no driver message text is echoed");
      });
    }

    it("a runner that throws is the same host fault", async () => {
      const a = await answerWith(via, () => {
        throw new Error(MARK);
      });
      assert.equal(a.status, 500);
      assert.equal(a.detail, detailOf(FAILED, MAY_HAVE_WRITTEN));
      assert.ok(!a.raw.includes(MARK));
    });

    it("the permanent integrity failure has its own whole text and no kind clause", async () => {
      const a = await answerWith(via, minted("host-error", INTEGRITY_MESSAGE));
      assert.equal(a.status, 500);
      assert.equal(a.code, "internal");
      assert.equal(a.detail, INTEGRITY);
    });

    it("the operator case has its own text, says nothing ran, and shows no driver text", async () => {
      const a = await answerWith(via, minted("unavailable", `${OPERATOR_MESSAGE} ${MARK}`));
      assert.equal(a.status, 503);
      assert.equal(a.code, "unavailable");
      assert.equal(a.detail, OPERATOR);
      assert.ok(!a.raw.includes(MARK));
    });

    // Negative: a verb (an unminted outcome) cannot make the core say nothing ran, or blame the runner.
    it("an unminted unavailable is the verb's forged code: 422, never a retry hint", async () => {
      const a = await answerWith(via, {
        ok: false,
        error: { code: "unavailable", message: "x", minted: false },
      });
      assert.equal(a.status, 422);
      assert.equal(a.code, "invalid-input");
      assert.ok(!a.detail.includes(NOTHING_RAN), "a verb's code never claims nothing ran");
      assert.equal(a.retryAfter, null);
    });

    it("a 503 before the root's driver call is made says nothing ran", async () => {
      const { f, wrap } = flakyVerbs();
      const r = rig({ mcp: true, verbs: wrap });
      await put(r, "a:v");
      f.candidates = 0;
      const a = await via(r, "a:v");
      assert.equal(r.stub.calls.length, 0, "no driver call was made");
      assert.equal(a.status, 503);
      assert.equal(a.code, "unavailable");
      // The cause text is the core's to choose; the clause is the design note's.
      assert.ok(a.detail.endsWith(`; ${NOTHING_RAN}`), a.detail);
    });

    it("a parent that passes up a child's refusal is 503 and says it may have written", async () => {
      const r = composeRig({ mcp: true });
      await putC(r, "c:v", { src: prog(["err", "unavailable", "child down", true]) });
      await act(r, "p:v", [["call", "c:v"]], ["c:v"]);
      const a = await via(r as never, "p:v");
      assert.equal(r.stub.calls.length, 2, "the parent and the child both ran");
      assert.equal(a.status, 503);
      assert.equal(a.code, "unavailable");
      assert.equal(a.detail, detailOf(UNAVAILABLE, MAY_HAVE_WRITTEN));
    });

    it("an unavailable on a component's root frame (driver invoke) says nothing ran", async () => {
      const w = fakeWasm();
      const r = wasmRig({ wasm: w, mcp: true });
      const d = await deployWasm(r, "a:w");
      assert.equal(d.status, 201, await d.clone().text());
      w.run = () => runErr("unavailable", MARK);
      const a = await via(r as never, "a:w");
      assert.equal(w.invokes.length, 1, "the driver's invoke was reached");
      assert.equal(a.status, 503);
      assert.equal(a.detail, detailOf(UNAVAILABLE, NOTHING_RAN));
    });

    it("a build the driver cannot make is 503 raised before any run: nothing ran", async () => {
      const s = steerStore();
      const w = fakeWasm();
      const r = wasmRig({ wasm: w, mcp: true, artifacts: s.wrap });
      const d = await deployWasm(r, "a:w");
      assert.equal(d.status, 201, await d.clone().text());
      s.mode = "miss";
      w.next = () => refuse("unavailable", MARK);
      const a = await via(r as never, "a:w");
      assert.equal(w.compiles.length, 2, "the rebuild was tried");
      assert.equal(w.invokes.length, 0, "nothing ran");
      assert.equal(a.status, 503);
      assert.ok(a.detail.endsWith(`; ${NOTHING_RAN}`), a.detail);
      assert.ok(!a.raw.includes(MARK));
    });

    it("no member offers a retry time over this surface", async () => {
      const a = await answerWith(via, minted("unavailable", "busy", { retryAfterMs: 2500 }));
      assert.deepEqual(retryMembers(a), []);
    });
  });
}

describe("a deploy's driver refusals show no driver text", () => {
  it("a compile that answers unavailable is 503 and does not echo the driver's message", async () => {
    const w = fakeWasm(() => refuse("unavailable", MARK));
    const r = wasmRig({ wasm: w });
    const res = await deployWasm(r, ROUTE);
    await assertProblem(res.clone(), 503, "unavailable");
    assert.equal(w.compiles.length, 1, "the compile was reached");
    assert.ok(!(await res.text()).includes(MARK));
  });

  it("a validate that answers host-error is 503 and does not echo the runner's message", async () => {
    const seen: string[] = [];
    const runner = Object.assign(stubRunner(), {
      preempts: true,
      validate(src: string) {
        seen.push(src);
        return Promise.resolve({
          ok: false as const,
          error: { code: "host-error", message: MARK, minted: true },
        });
      },
    });
    const r = rig({ runner });
    const res = await deploy(r, ROUTE, { as: "alice" });
    await assertProblem(res.clone(), 503, "unavailable");
    assert.equal(seen.length, 1, "validate was reached");
    assert.ok(!(await res.text()).includes(MARK));
  });
});

// At or past the request deadline the answer is 504 whatever the driver's code (ADR 0023 section 5).
describe("a deploy's driver call that answers at or past the request deadline", () => {
  for (const code of ["unavailable", "timeout", "host-error", "internal"]) {
    it(`compile ${code} is 504 with the fixed detail`, async (t) => {
      const c = clock(t);
      let open: () => void = () => {};
      const w = fakeWasm(
        () =>
          new Promise((res) => {
            open = () => res(refuse(code, MARK));
          }),
      );
      const r = wasmRig({ wasm: w, requestTimeoutMs: MS });
      const p = deployWasm(r, ROUTE);
      await until(() => w.compileSignals.length === 1, "compile was called");
      // The clock moves and no timer fires, so the answer arrives after the deadline by the clock alone.
      await c.skew(MS);
      open();
      const body = await assertProblem(await p, 504, "timeout");
      assert.equal(body.detail, DETAIL);
    });
  }

  for (const code of ["unavailable", "timeout", "host-error"]) {
    it(`validate ${code} is 504 with the fixed detail`, async (t) => {
      const c = clock(t);
      let open: () => void = () => {};
      const calls: number[] = [];
      const runner = Object.assign(stubRunner(), {
        preempts: true,
        validate() {
          calls.push(1);
          return new Promise<{
            ok: false;
            error: { code: string; message: string; minted: boolean };
          }>((res) => {
            open = () => res({ ok: false, error: { code, message: MARK, minted: true } });
          });
        },
      });
      const r = rig({ runner, requestTimeoutMs: MS });
      const p = deploy(r, ROUTE, { as: "alice" });
      await until(() => calls.length === 1, "validate was called");
      await c.skew(MS);
      open();
      const body = await assertProblem(await p, 504, "timeout");
      assert.equal(body.detail, DETAIL);
    });
  }

  it("with time left a compile's timeout is 503 and a host-error is 500", async (t) => {
    clock(t);
    const mk = (code: string) =>
      wasmRig({ wasm: fakeWasm(() => refuse(code, MARK)), requestTimeoutMs: MS });
    const a = await deployWasm(mk("timeout"), ROUTE);
    await assertProblem(a.clone(), 503, "unavailable");
    assert.ok(!(await a.text()).includes(MARK));
    await assertProblem(await deployWasm(mk("host-error"), ROUTE), 500, "internal");
  });
});

describe("the recompile of a stored component", () => {
  it("keeps the table's 503 with time left and says nothing ran", async () => {
    const s = steerStore();
    const w = fakeWasm();
    const r = wasmRig({ wasm: w, artifacts: s.wrap });
    assert.equal((await deployWasm(r, "a:w")).status, 201);
    s.mode = "miss";
    w.next = () => refuse("timeout", MARK);
    const res = await post(r as never, "a:w");
    const b = await assertProblem(res, 503, "unavailable");
    assert.ok(String(b.detail).endsWith(`; ${NOTHING_RAN}`), String(b.detail));
    assert.ok(s.gets.includes(artifactKey(COMPONENT, PIN)), "the artifact lookup missed first");
  });

  // The rebuild's refusal reads like the driver's invoke refusal: the operator text and no header for the operator
  // case, the driver's own seconds for a backoff.
  async function rebuildRefused(error: Record<string, unknown>) {
    const s = steerStore();
    const w = fakeWasm();
    const r = wasmRig({ wasm: w, artifacts: s.wrap });
    assert.equal((await deployWasm(r, "a:w")).status, 201);
    s.mode = "miss";
    const before = w.compiles.length;
    w.next = () => ({ ok: false, error: { minted: true, ...error } }) as never;
    const res = await post(r as never, "a:w");
    assert.equal(w.compiles.length, before + 1, "the recompile was reached");
    return res;
  }

  it("the operator case says so and carries no Retry-After", async () => {
    const res = await rebuildRefused({
      code: "unavailable",
      message: `${OPERATOR_MESSAGE} ${MARK}`,
    });
    const b = await assertProblem(res.clone(), 503, "unavailable");
    assert.equal(b.detail, OPERATOR);
    assert.equal(res.headers.get("retry-after"), null);
    assert.ok(!(await res.text()).includes(MARK));
  });

  it("a backoff refusal carries the driver's remaining seconds", async () => {
    const res = await rebuildRefused({ code: "unavailable", message: MARK, retryAfterMs: 16_000 });
    const b = await assertProblem(res.clone(), 503, "unavailable");
    assert.ok(String(b.detail).endsWith(`; ${NOTHING_RAN}`), String(b.detail));
    assert.equal(res.headers.get("retry-after"), "16");
  });

  it("a refusal with no field keeps Retry-After 1", async () => {
    const res = await rebuildRefused({ code: "unavailable", message: MARK });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "1");
  });
});

// A refused rebuild is the root's answer to label ("nothing ran") only when the root's own build was refused. A child's
// refusal passes through its parent, which has run, so the parent and the client must not read "nothing ran".
describe("a composed wasm child whose rebuild is refused", () => {
  it("is the plain cause to the parent verb, and the client is told the verb may have written", async () => {
    const s = steerStore();
    const w = fakeWasm();
    // wasmRig keeps its own stub runner out of reach, so the runner is built here to script the parent verb.
    const stub = stubRunner();
    const runner = Object.assign(stub, {
      preempts: true,
      httpFrames: true,
      heapCap: true,
      asyncImports: true,
      wasmVerbs: w,
    });
    const r = rig({ httpVerbs: {}, artifacts: s.wrap, runner });
    assert.equal((await deployWasm(r, "c:v")).status, 201);
    const d = await deploy(r, "p:v", { as: "alice", query: "calls=c%3Av" });
    assert.equal(d.status, 201, await d.clone().text());
    // The child's artifact is gone, and the driver refuses the rebuild with a minted unavailable in a backoff.
    s.mode = "miss";
    w.compiles.length = 0;
    w.next = () =>
      ({
        ok: false,
        error: { minted: true, code: "unavailable", message: MARK, retryAfterMs: 16_000 },
      }) as never;
    let seen: { code: string; message: string } | undefined;
    stub.handler = async (c) => {
      const invoke = (c.opts.imports as { compose?: { invoke?: (...a: unknown[]) => unknown } })
        ?.compose?.invoke;
      try {
        await invoke?.("c:v", new Uint8Array(), { remainingMs: c.opts.deadlineMs });
        return outErr("internal", "the child answered", true);
      } catch (e) {
        seen = e as { code: string; message: string };
        // The verb passes the child's refusal up, as a script does.
        return outErr(seen.code, seen.message, true);
      }
    };
    const res = await r.call("POST", "/p:v", { as: "alice", body: "x" });
    // The intercepts fired: the parent ran, and the child's rebuild was tried and refused.
    assert.equal(stub.calls.length, 1, "the parent ran");
    assert.equal(w.compiles.length, 1, "the child's rebuild was tried");
    assert.ok(seen, "the parent's verb saw the child's refusal");
    assert.equal(seen?.code, "unavailable");
    assert.ok(!seen?.message.includes(NOTHING_RAN), `the parent saw: ${seen?.message}`);
    assert.ok(!seen?.message.includes(MARK), "no driver text reaches the verb");
    const b = await assertProblem(res.clone(), 503, "unavailable");
    assert.equal(b.detail, detailOf(UNAVAILABLE, MAY_HAVE_WRITTEN));
    assert.ok(
      !String(b.detail).includes(NOTHING_RAN),
      "a client that retries on nothing ran must not here",
    );
    assert.equal(res.headers.get("retry-after"), null);
    assert.ok(!(await res.text()).includes(MARK));
  });
});
