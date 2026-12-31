// #646 end to end on the external front: a nested composer whose socket the server closed ends the child it composed on a
// second driver, and its outcome still waits for its compose import. A scripted server, a fake component driver.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runCall } from "../../runner/src/external/call.ts";
import { pinnedOf } from "../../runner/src/external/wire.ts";
import { HELLO, type ServerConn, scriptedServer } from "../../runner/test/external-helpers.ts";
import { FakeClock } from "../../runner/test/scheduler-helpers.ts";
import { calls } from "./compose.helpers.ts";
import { aliceOperator, rig, seed } from "./dataPlane.helpers.ts";
import { flush } from "./deadline.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { outOk, type StubCall, type StubOutcome, stubRunner } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import { gate, until } from "./native.helpers.ts";
import { composeFrom } from "./nativeCompose.helpers.ts";
import { COMPONENT, fakeWasm, type RunOutcome, WASM } from "./wasm.helpers.ts";

async function lost() {
  const started = gate();
  const release = gate();
  const seen: { child?: AbortSignal; answered: boolean } = { answered: false };
  const wasm = fakeWasm();
  wasm.run = async (input, opts) => {
    const o = opts as unknown as {
      signal: AbortSignal;
      imports: { object: { set(n: string, v: unknown): unknown } };
    };
    seen.child = o.signal;
    await o.imports.object.set("n", { tag: "text", val: "2" });
    started.open();
    await release.p;
    return { ok: true, value: input } as RunOutcome;
  };

  const clock = new FakeClock();
  let conn: ServerConn | undefined;
  const server = scriptedServer(
    {
      onJob: (c) => {
        conn = c;
        void c.call("compose", "invoke", ["w/c:v", new Uint8Array()]);
      },
    },
    clock,
  );
  const onExternal = (c: StubCall) => {
    const o = c.opts as unknown as { deadlineMs: number; tree: unknown; signal: AbortSignal };
    return runCall(
      {
        op: { k: "invoke", source: "m", input: new Uint8Array() },
        limitMs: o.deadlineMs,
        http: false,
        tree: o.tree,
        signal: o.signal,
        imports: c.opts.imports,
      } as never,
      {
        open: server.upgrade,
        clock,
        pinned: pinnedOf(HELLO),
        emit: () => {},
        backoff: { admit: () => ({ k: "go", token: 1 }), failed: () => 1000, connected: () => {} },
      } as never,
    ) as Promise<StubOutcome>;
  };
  const root = async (c: StubCall) => {
    await composeFrom(c, "m/b:v").catch(() => {});
    seen.answered = true;
    return outOk("root");
  };
  const runner = Object.assign(
    stubRunner((c) => (c.source === "m/b:v" ? onExternal(c) : root(c))),
    { preempts: true, asyncImports: true, httpFrames: true, wasmVerbs: wasm },
  );
  const r = rig({
    objectBinding: "implicit",
    noAnchors: true,
    operator: aliceOperator,
    runner,
  } as never);
  const res = await deploy(r, "w/c:v", { as: "alice", kind: "action", ct: WASM, src: COMPONENT });
  assert.equal(res.status, 201, await res.clone().text());
  await put(r, "m/b:v", { kind: "action", src: "m/b:v", query: calls("w/c:v") });
  await put(r, "r/a:v", { kind: "action", src: "r/a:v", query: calls("m/b:v") });
  await seed(r.inner, "/w/c", { members: { n: 1 } });
  r.spy.calls.length = 0;
  const answer = r.call("POST", "/r/a:v", { as: "alice", body: "x" });
  await started.p;
  assert.ok(conn);
  const c = conn;
  return {
    seen,
    close: () => c.close(),
    release: () => release.open(),
    puts: () => r.spy.calls.filter((x) => x === "putObject" || x === "deleteObject").length,
    async finish() {
      release.open();
      assert.equal((await answer).status, 200);
      await server.settled();
    },
  };
}

describe("a composer lost on the external executor ends its child on a second driver (#646)", () => {
  it("the child ends at once and commits nothing, and the composer's outcome waits for its import", async () => {
    const t = await lost();
    try {
      await t.close();
      await flush();
      assert.equal(t.seen.child?.aborted, true, "the child's signal");
      assert.equal(t.seen.answered, false, "the composer's outcome waits for its import");
      t.release();
      await until(() => t.seen.answered, "the composer's outcome");
      await flush();
      assert.equal(t.puts(), 0);
    } finally {
      await t.finish();
    }
  });
});
