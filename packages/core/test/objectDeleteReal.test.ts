// obj.delete and obj.deleteAt against the real, vendored js_runner.wasm, on the Node pool and in process: deployed
// JavaScript, and a component built here that imports delete and delete-at. The stub-runner tests are the other
// objectDelete files.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { jcoCli } from "../../runner/test/helpers.ts";
import { verb } from "../../runner/test/invoke-helpers.ts";
import type { ObjectStore } from "../src/index.ts";
import { rig, seed } from "./dataPlane.helpers.ts";
import { deploy, putPolicy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putFnPublic, verbProblem } from "./invoke.helpers.ts";
import { keepEvidence, readOnly, run, tracedPool, tracedRunner } from "./object.helpers.ts";
import { WASM } from "./wasm.helpers.ts";

keepEvidence();

type Pool = Awaited<ReturnType<typeof tracedPool>>;
type Runner = Awaited<ReturnType<typeof tracedRunner>>;
type Rig = ReturnType<typeof rig>;
const OPEN = { read: ["public"], write: ["public"] };
const exists = async (r: Rig, p: string) => (await r.inner.getObject(p)) !== undefined;

async function world(runner: unknown, o: Parameters<typeof rig>[0] = {}) {
  const r = rig({ runner: runner as never, objectBinding: "implicit", noAnchors: true, ...o });
  await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: { s: "v" } });
  await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: { s: "w" } });
  // readable by all and deletable by carol alone, then one only carol reads
  await seed(r.inner, "/x/locked", {
    owner: "carol",
    policy: { ...OPEN, delete: ["owner"] },
    members: {},
  });
  await seed(r.inner, "/x/hidden", { owner: "carol", policy: { read: ["owner"] }, members: {} });
  return r;
}

// The host's code is the third field of the thrown message; anything else is returned whole, so a red says why.
const CODE =
  "function code(f) { try { f(); return 'ok' } catch (e) { var m = String(e && e.message); return m.split('\\x01')[2] || m } }";

function cases(name: string, mk: () => Pool | Runner) {
  describe(`obj.delete and obj.deleteAt on ${name}`, () => {
    it("delete removes the bound object, and the verb reads it as absent", async () => {
      const r = await world(mk());
      await put(r, "a/b:v", {
        src: verb(
          "var was = obj.get('s'); obj.delete(); return JSON.stringify([was, obj.get('s') === undefined, obj.getAt('/a/b', 's') === undefined])",
        ),
      });
      const res = await run(r, "a/b:v");
      assert.deepEqual([res.status, res.out], [200, ["v", true, true]]);
      assert.equal(await exists(r, "/a/b"), false);
    });

    it("a delete is held: a verb that throws after it leaves the bound object", async () => {
      const r = await world(mk());
      await put(r, "a/b:v", { src: verb("obj.delete(); throw new Error('after')") });
      const res = await run(r, "a/b:v");
      assert.ok(res.status >= 400 && res.status !== 501, `the verb failed: ${res.status}`);
      assert.ok(await exists(r, "/a/b"));
    });

    it("deleteAt of another path happens at the call and stays when the verb then throws", async () => {
      const r = await world(mk());
      await put(r, "a/b:v", { src: verb("obj.deleteAt('/x/y'); throw new Error('after')") });
      const res = await run(r, "a/b:v");
      assert.ok(res.status >= 400 && res.status !== 501, `the verb failed: ${res.status}`);
      assert.equal(await exists(r, "/x/y"), false);
      assert.ok(await exists(r, "/a/b"));
    });

    it("after a delete, set is conflict, delete and remove are not-found, and nothing is stored", async () => {
      const r = await world(mk());
      await put(r, "a/b:v", {
        src: verb(
          `${CODE} obj.set('n', 1); obj.delete(); return JSON.stringify([code(function () { obj.set('n', 2) }), code(function () { obj.delete() }), code(function () { obj.remove('s') })])`,
        ),
      });
      const res = await run(r, "a/b:v");
      assert.deepEqual([res.status, res.out], [200, ["conflict", "not-found", "not-found"]]);
      assert.equal(await exists(r, "/a/b"), false);
    });

    it("refusals are catchable codes, and the frame's other write is kept", async () => {
      const r = await world(mk());
      await put(r, "a/b:v", {
        src: verb(
          `${CODE} obj.set('kept', 1); return JSON.stringify(['/free/none', '/x/locked', '/x/hidden', '/a/@x'].map(function (p) { return code(function () { obj.deleteAt(p) }) }))`,
        ),
      });
      const res = await run(r, "a/b:v");
      assert.deepEqual(
        [res.status, res.out],
        [200, ["not-found", "forbidden", "not-found", "forbidden"]],
      );
      assert.equal((await r.inner.getObject("/a/b"))?.members.kept, 1);
      assert.ok(await exists(r, "/x/locked"));
      assert.ok(await exists(r, "/x/hidden"));
    });

    it("an uncaught not-found is the verb's 404", async () => {
      const r = await world(mk());
      await put(r, "a/b:v", { src: verb("obj.deleteAt('/free/none'); return 'x'") });
      await verbProblem(
        await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
        404,
        "not-found",
      );
    });

    it("a function verb is forbidden-side-effect for both, and nothing is removed", async () => {
      const r = await world(mk());
      await putFnPublic(r, "a/b:f", {
        src: verb(
          `${CODE} return JSON.stringify([code(function () { obj.delete() }), code(function () { obj.deleteAt('/x/y') })])`,
        ),
      });
      const res = await run(r, "a/b:f", "alice", "GET");
      assert.deepEqual(
        [res.status, res.out],
        [200, ["forbidden-side-effect", "forbidden-side-effect"]],
      );
      assert.ok(await exists(r, "/a/b"));
      assert.ok(await exists(r, "/x/y"));
    });

    it("under strict binding the verb's own object is object-binding, caught or as a 409", async () => {
      const r = await world(mk(), { objectBinding: "strict" });
      await put(r, "a/b:v", { src: verb(`${CODE} return code(function () { obj.delete() })`) });
      await put(r, "a/b:u", { src: verb("obj.delete(); return 'x'") });
      const res = await run(r, "a/b:v");
      assert.deepEqual([res.status, res.out], [200, "object-binding"]);
      await verbProblem(
        await r.call("POST", "/a/b:u", { as: "alice", body: "x" }),
        409,
        "object-binding",
        ":u",
      );
      assert.ok(await exists(r, "/a/b"));
    });

    for (const [what, src, status] of [
      ["a loop", "for (;;) {}", 504],
      ["a heap bomb", "var a = []; for (;;) a.push(new Array(100000).fill(1))", 0],
    ] as const) {
      it(`${what} after delete and deleteAt: the held delete is dropped, the foreign one stays, the host answers`, async () => {
        const r = await world(mk());
        await put(r, "a/b:v", {
          src: verb(`obj.delete(); obj.deleteAt('/x/y'); ${src}`),
          query: "wall_ms=300",
        });
        await put(r, "ok:v", { src: verb("return 'up'") });
        const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
        if (status) await verbProblem(res, status, "timeout");
        // Not 501: that is the missing function, not the heap limit.
        else assert.ok(res.status >= 400 && res.status !== 501, `a failure, got ${res.status}`);
        assert.ok(await exists(r, "/a/b"), "the held delete is dropped");
        assert.equal(await exists(r, "/x/y"), false, "the delete at the call stays");
        assert.equal((await run(r, "ok:v")).out, "up");
      });
    }
  });
}

// The committed subject-writer fixture with its two imports swapped for delete and delete-at, which have the same
// lowered shapes. Byte 0 is delete(); byte 1 is delete-at(the rest of the input). An err is returned as it came.
function deleter(): Uint8Array {
  const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));
  const src = at("../../runner/test/fixtures/wasm/");
  const jco = jcoCli();
  const dir = mkdtempSync(join(tmpdir(), "restact-deleter-"));
  const swap = (s: string, from: string, to: string) => {
    assert.ok(s.includes(from), `the fixture source holds ${from}`);
    return s.replace(from, () => to);
  };
  try {
    let wat = readFileSync(join(src, "src/subject-writer.wat"), "utf8");
    for (const [from, to] of [
      [
        '"set-subject" (func $setSubject (param i32 i32 i32))',
        '"delete" (func $setSubject (param i32))',
      ],
      [
        '"set-subject-at" (func $setSubjectAt (param i32 i32 i32 i32 i32))',
        '"delete-at" (func $setSubjectAt (param i32 i32 i32))',
      ],
      [
        "(call $setSubject (i32.add (local.get $p) (i32.const 1)) (i32.sub (local.get $n) (i32.const 1)) (local.get $t))",
        "(call $setSubject (local.get $t))",
      ],
      ["(call $setSubjectAt (i32.const 16) (i32.const 4)", "(call $setSubjectAt"],
    ] as const) {
      wat = swap(wat, from, to);
    }
    writeFileSync(join(dir, "deleter.wat"), wat);
    const wit = join(dir, "wit");
    cpSync(join(src, "wit"), wit, { recursive: true });
    const main = join(wit, "rest-act.wit");
    const added = [
      "delete: func() -> result<_, invocation-error>;",
      "delete-at: func(path: string) -> result<_, invocation-error>;",
      "remove-at: func(",
    ].join(" ");
    writeFileSync(main, swap(readFileSync(main, "utf8"), "remove-at: func(", added));
    cpSync(join(src, "src/subject-writer.wit"), join(wit, "subject-writer.wit"));
    for (const args of [
      ["parse", join(dir, "deleter.wat"), "-o", join(dir, "core.wasm")],
      ["embed", join(dir, "core.wasm"), "--wit", wit, "-o", join(dir, "embed.wasm")],
      ["new", join(dir, "embed.wasm"), "-o", join(dir, "deleter.wasm")],
    ]) {
      const p = spawnSync(process.execPath, [jco, ...args], { encoding: "utf8" });
      assert.equal(p.status, 0, `jco ${args[0]}: ${p.stderr}`);
    }
    return new Uint8Array(readFileSync(join(dir, "deleter.wasm")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function componentCases(name: string, mk: () => Pool | Runner) {
  describe(`a component importing delete and delete-at on ${name}`, () => {
    let bytes: Uint8Array;
    before(() => {
      bytes = deleter();
    });
    const input = (mode: number, p: string) =>
      Uint8Array.from([mode, ...new TextEncoder().encode(p)]);
    const up = (r: Rig) => deploy(r, "a/b:v", { as: "alice", ct: WASM, src: bytes });
    async function ready() {
      const r = await world(mk(), { httpVerbs: {} });
      const res = await up(r);
      assert.equal(res.status, 201, `deploy: ${await res.clone().text()}`);
      assert.ok((await putPolicy(r, "/a/b:v", { execute: ["public"] })).status < 300);
      return r;
    }
    const call = (r: Rig, mode: number, p = "", as = "alice") =>
      r.call("POST", "/a/b:v", { as, body: input(mode, p) });

    it("delete-at removes another object and delete the bound one", async () => {
      const r = await ready();
      const a = await call(r, 1, "/x/y");
      assert.deepEqual([a.status, await a.text()], [200, "ok"]);
      assert.equal(await exists(r, "/x/y"), false);
      const b = await call(r, 0);
      assert.deepEqual([b.status, await b.text()], [200, "ok"]);
      assert.equal(await exists(r, "/a/b"), false);
    });

    it("a caller the delete rule excludes gets forbidden from delete-at, and the object stays", async () => {
      const r = await ready();
      await assertProblem(await call(r, 1, "/x/y", "bob"), 403, "forbidden");
      assert.ok(await exists(r, "/x/y"));
    });

    it("the read tier refuses it at deploy, naming both functions", async () => {
      const objects = readOnly as (i: ObjectStore) => ObjectStore;
      const r = await world(mk(), { httpVerbs: {}, objects });
      const b = await assertProblem(await up(r), 403, "disallowed-import");
      assert.match(String(b.detail), /'delete', 'delete-at'/);
    });
  });
}

describe("delete on the Node pool", { timeout: 120_000 }, () => {
  let pool: Pool;
  before(async () => {
    pool = await tracedPool();
  });
  after(() => pool.close());
  cases("the pool", () => pool);
  componentCases("the pool", () => pool);
});

describe("delete in process", { timeout: 120_000 }, () => {
  let runner: Runner;
  before(async () => {
    runner = await tracedRunner({ asyncImports: false });
  });
  after(() => runner.close());
  cases("in process", () => runner);
  componentCases("in process", () => runner);
});
