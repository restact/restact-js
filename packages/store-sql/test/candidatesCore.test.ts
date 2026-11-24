// A real core over sqlStore with a counting driver (ADR 0019, #241): what an invocation reads from the verbs table
// depends on the definitions that can match its path, not on how many share the verb name. The runner is a stub, so
// the output shows which definition ran; it advertises composition, so a verb can call another.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Core, createCore, type Principal } from "@restact/core";
import { sqliteDialect, sqlStore } from "../src/index.ts";
import { bulk, enc, filler, freshDb, recorder, verb } from "./helpers.ts";

const BASE = "/restact";
const ALICE: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };

// "out:X" answers X, "call:ROUTE" composes ROUTE and answers its output, "shape:PATH" answers shapeAt(PATH) as JSON.
const runner = {
  asyncImports: true,
  preempts: true,
  async invoke(src: string, input: Uint8Array, opts: { deadlineMs: number; imports?: unknown }) {
    const at = src.indexOf(":");
    const [op, arg] = [src.slice(0, at), src.slice(at + 1)];
    const imports = opts.imports as {
      compose: {
        invoke(r: string, i: Uint8Array, c: { remainingMs: number }): Promise<Uint8Array>;
      };
      object: { shapeAt(p: string): unknown };
    };
    try {
      if (op === "call") {
        const out = await imports.compose.invoke(arg, input, { remainingMs: opts.deadlineMs });
        return { ok: true as const, value: out };
      }
      if (op === "shape") {
        return { ok: true as const, value: enc(JSON.stringify(await imports.object.shapeAt(arg))) };
      }
      return { ok: true as const, value: enc(arg) };
    } catch (e) {
      const { code, message } = e as { code: string; message: string };
      return { ok: false as const, error: { code, message, minted: true } };
    }
  },
};

type Def = {
  pattern: string;
  name: string;
  src: string;
  owner?: string;
  policy?: Record<string, unknown>;
  calls?: string[];
};
async function boot(size: number, defs: Def[], fill: string[]) {
  const db = freshDb();
  const rec = recorder(db);
  const s = sqlStore(rec.driver, sqliteDialect);
  for (const d of defs) {
    const v = await s.verbs.put?.(
      verb({
        pattern: d.pattern,
        name: d.name,
        owner: d.owner ?? "alice",
        ...(d.policy ? { policy: d.policy } : {}),
        lang: "text/javascript",
        code: enc(d.src),
        declarations: {
          kind: "action",
          ...(d.calls
            ? { callGraph: d.calls.map((verbRoute) => ({ verb: verbRoute, kind: "action" })) }
            : {}),
        },
      }),
      null,
    );
    assert.equal(typeof v, "string", `seeded ${d.name}@${d.pattern}`);
  }
  for (const name of fill) bulk(db, filler(size, name));
  const core: Core = createCore({
    basePath: BASE,
    etagKey: "k".repeat(32),
    objects: s.objects,
    verbs: s.verbs,
    runner,
    principal: {
      configured: true,
      identityFields: ["authorization"],
      challenge: 'Bearer realm="restact"',
      authenticate: () => Promise.resolve({ principal: ALICE }),
    },
  });
  // Reads of the verbs table only: the objects table is not what this test is about.
  const verbReads = () => rec.reads.filter((r) => r.sql.includes("restact_verbs"));
  const post = async (route: string) => {
    rec.reads.length = 0;
    const path = `${BASE}/v1/${route}`;
    const res = await core.fetch(
      new Request(`http://localhost${path}`, { method: "POST", body: "x" }),
      {},
      path,
    );
    return { status: res.status, text: await res.text(), reads: verbReads().length };
  };
  return { post, rec, verbReads };
}

const DEFS: Def[] = [
  { pattern: "a/b/c", name: "pick", src: "out:WIN-ABC" },
  { pattern: "a/{id}/c", name: "pick", src: "out:WIN-AIDC" },
  { pattern: "a/b/{id}", name: "pick", src: "out:WIN-ABID" },
  { pattern: "{id}/b/c", name: "pick", src: "out:WIN-IDBC" },
  { pattern: "a/b", name: "pick", src: "out:SHALLOW" },
  { pattern: "", name: "pick", src: "out:ROOT" },
  // A literal at depth 2 against {id} at depth 3: the deeper one wins.
  { pattern: "a/b", name: "deep", src: "out:SHALLOW-LITERAL" },
  { pattern: "a/{id}/{id}", name: "deep", src: "out:DEEP-ID" },
  // A branch that dead-ends must not hide the wildcard.
  { pattern: "a/b/zz/q", name: "dead", src: "out:DEAD-END" },
  { pattern: "{id}/{id}", name: "dead", src: "out:WILD" },
  { pattern: "p", name: "parent", src: "call:a/b/c:pick", calls: ["a/b/c:pick"] },
  { pattern: "s", name: "peek", src: "shape:a/b" },
  { pattern: "{id}", name: "val", src: "out:WIN-ID" },
  { pattern: "a", name: "val", src: "out:LITERAL-A" },
];
const FILL = ["pick", "deep", "dead"];

for (const size of [1, 10_000]) {
  describe(`a core over sqlStore with ${size} unrelated same-name definitions per verb name`, () => {
    it("an invocation costs 2 verbs reads and runs the deepest, then the most literal, definition", async () => {
      const t = await boot(size, DEFS, FILL);
      assert.deepEqual(await t.post("a/b/c:pick"), { status: 200, text: "WIN-ABC", reads: 2 });
      assert.deepEqual(await t.post("a/q/c:pick"), { status: 200, text: "WIN-AIDC", reads: 2 });
      assert.deepEqual(await t.post("a/b/c:deep"), { status: 200, text: "DEEP-ID", reads: 2 });
      assert.deepEqual(await t.post("a/b/c:dead"), { status: 200, text: "WILD", reads: 2 });
    });

    it("one composed call to one child costs 4 verbs reads in all", async () => {
      const t = await boot(size, DEFS, FILL);
      assert.deepEqual(await t.post("p:parent"), { status: 200, text: "WIN-ABC", reads: 4 });
    });

    it("shapeAt costs one verbs read, so a verb that calls it costs 3", async () => {
      const t = await boot(size, DEFS, FILL);
      const r = await t.post("s:peek");
      assert.equal(r.status, 200, r.text);
      assert.equal(r.reads, 3, "2 to resolve the verb, 1 for shapeAt");
      const shape = JSON.parse(r.text) as { verbs: string[] };
      for (const n of ["pick", "deep"]) assert.ok(shape.verbs.includes(n), `${n} in ${r.text}`);
    });
  });
}

describe("a path with %00 in a segment", () => {
  it("resolves a {id} verb, never a literal one, and binds no U+0000", async () => {
    const t = await boot(1, DEFS, []);
    const r = await t.post("a%00b:val");
    assert.deepEqual([r.status, r.text], [200, "WIN-ID"]);
    for (const read of t.rec.reads) {
      for (const p of read.params) {
        if (typeof p === "string") assert.doesNotMatch(p, /[\0\p{Surrogate}]/u);
      }
    }
    assert.ok(t.verbReads().length >= 2, "the reads were recorded");
  });
});

describe("authority is checked on the winner only", () => {
  it("a caller denied on the deepest match is refused, never given a shallower definition", async () => {
    for (const size of [1, 10_000]) {
      const t = await boot(
        size,
        [
          {
            pattern: "a/b/c",
            name: "sec",
            src: "out:SECRET",
            owner: "bob",
            policy: { execute: "owner" },
          },
          { pattern: "a", name: "sec", src: "out:SHALLOW" },
          { pattern: "{id}/{id}", name: "sec", src: "out:WILD" },
        ],
        ["sec"],
      );
      const r = await t.post("a/b/c:sec");
      assert.ok(r.status === 403 || r.status === 404, `refused, got ${r.status} ${r.text}`);
      assert.doesNotMatch(r.text, /SHALLOW|WILD|SECRET/);
    }
  });
});
