// A deploy and a code write resolve their edges in one catalog that is prepared once: each header's name is read a fixed
// number of times and each pattern is split at most once, however many edges there are.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbHeader, VerbStore } from "../src/types.ts";
import { type CRig, calls, composeRig, prog } from "./compose.helpers.ts";
import { deploy, putCode } from "./deploy.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";

const SRC = prog(["out", "x"]);
const dep = (r: CRig, route: string, edges: string[], kind = "action") =>
  deploy(r, route, { as: "alice", kind, query: calls(...edges), src: SRC });

// A store whose listed headers count the reads of their names.
const reads = { names: 0, lists: 0 };
const counting = (v: VerbStore): VerbStore => ({
  ...v,
  list: (...a) => {
    reads.lists++;
    const page = v.list(...a) as { items: VerbHeader[] };
    return {
      ...page,
      items: page.items.map((h) =>
        Object.defineProperty({ ...h }, "name", {
          enumerable: true,
          get: () => {
            reads.names++;
            return h.name;
          },
        }),
      ),
    };
  },
});

const SAME = 200;
const OTHER = 300;
const patterns = Array.from({ length: SAME }, (_, i) => `s/{id}/k${i}`);
async function catalog() {
  const r = composeRig({ verbs: counting });
  for (const p of patterns) await putRaw(r, `${p}:v`, {});
  for (let i = 0; i < OTHER; i++) await putRaw(r, `o/k${i}:n${i}`, {});
  return r;
}
async function counted(fn: () => Promise<Response>) {
  const own = new Set(patterns);
  const real = String.prototype.split;
  let splits = 0;
  Object.assign(reads, { names: 0, lists: 0 });
  String.prototype.split = function (this: string, ...a: Parameters<typeof real>) {
    if (own.has(String(this))) splits++;
    return real.apply(this, a);
  } as typeof real;
  try {
    const res = await fn();
    assert.ok(res.ok, await res.clone().text());
  } finally {
    String.prototype.split = real;
  }
  return { splits, ...reads };
}
const edges = Array.from({ length: 40 }, (_, i) => `s/x/k${i}:v`);

describe("the catalog work of a write with 40 edges", () => {
  const bounded = (n: { splits: number; names: number; lists: number }) => {
    assert.equal(n.lists, 1, "one walk of the catalog");
    assert.ok(n.splits <= SAME, `${n.splits} splits of ${SAME} patterns of the name`);
    // Twice for the replaced definition's key and once to group them.
    assert.ok(n.names <= 3 * (SAME + OTHER), `${n.names} reads of ${SAME + OTHER} names`);
  };

  it("a deploy", async () => {
    const r = await catalog();
    bounded(await counted(() => dep(r, "r:go", edges)));
  });

  it("a code write that keeps the edges", async () => {
    const r = await catalog();
    assert.equal((await dep(r, "r:go", edges)).status, 201);
    bounded(await counted(() => putCode(r, "/r:go", { as: "alice", src: prog(["out", "y"]) })));
  });

  it("splits no pattern of a name that no edge has", async () => {
    const r = await catalog();
    const n = await counted(() => dep(r, "r:go", ["o/k1:n1", "o/k2:n2", "gone:n9"]));
    assert.equal(n.splits, 0);
    // Several names still group the headers once.
    assert.ok(n.names <= 3 * (SAME + OTHER), `${n.names} reads`);
  });
});

describe("the edges a deploy records", () => {
  // The definition an edge reaches, by its own rule: the most segments, then the first literal where two differ.
  const winner = (heads: { pattern: string; name: string }[], route: string) => {
    const [path, name] = route.split(":") as [string, string];
    const xs = path.split("/");
    return heads
      .filter((h) => h.name === name)
      .map((h) => ({ h, c: h.pattern.split("/") }))
      .filter(({ c }) => c.length <= xs.length && c.every((s, i) => s === "{id}" || s === xs[i]))
      .sort((a, b) => {
        if (a.c.length !== b.c.length) return b.c.length - a.c.length;
        const i = a.c.findIndex((s, j) => s !== b.c[j]);
        return a.c[i] === "{id}" ? 1 : -1;
      })[0]?.h;
  };

  it("name the kind and the owner of the definition each edge reaches", async () => {
    let a = 5;
    const next = () => {
      a = (Math.imul(a, 1103515245) + 12345) & 0x7fffffff;
      return a / 0x80000000;
    };
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] as T;
    const segs = (from: readonly string[]) =>
      Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(from)).join("/");
    let reached = 0;
    let missed = 0;
    for (let round = 0; round < 40; round++) {
      const r = composeRig();
      const heads = new Map<
        string,
        { pattern: string; name: string; kind: string; owner: string }
      >();
      for (let i = 0; i < 12; i++) {
        const h = {
          pattern: segs(["a", "b", "{id}"]),
          name: pick(["v", "w"]),
          kind: pick(["function", "action"]),
          owner: pick(["alice", "bob", "carol"]),
        };
        if (heads.has(`${h.pattern}:${h.name}`)) continue;
        heads.set(`${h.pattern}:${h.name}`, h);
        await putRaw(r, `${h.pattern}:${h.name}`, {
          declarations: { kind: h.kind },
          owner: h.owner,
        });
      }
      // The verb's own route is among its edges, and wins over what the pattern of another verb would give.
      const self = { pattern: "q", name: "v", kind: "action", owner: "alice" };
      const want = [
        ...new Set([
          "q:v",
          ...Array.from(
            { length: 8 },
            () => `${segs(["a", "b", "c"])}:${pick(["v", "w", "none"])}`,
          ),
        ]),
      ].sort();
      const res = await dep(r, "q:v", want);
      assert.equal(res.status, 201, await res.clone().text());
      const at = want.map((e) => [e, winner([...heads.values(), self], e)] as const);
      const check = async () => {
        const rec = (await r.innerVerbs.get("q", "v")) as unknown as {
          declarations: { callGraph: unknown };
          callOwners?: unknown;
        };
        assert.deepEqual(
          rec.declarations.callGraph,
          at.map(([verb, h]) => ({ verb, kind: (h as typeof self | undefined)?.kind ?? "action" })),
        );
        assert.deepEqual(
          rec.callOwners,
          Object.fromEntries(at.flatMap(([e, h]) => (h ? [[e, (h as typeof self).owner]] : []))),
        );
      };
      await check();
      const code = await putCode(r, "/q:v", { as: "alice", src: prog(["out", "y"]) });
      assert.ok(code.ok, await code.clone().text());
      await check();
      for (const [, h] of at) h ? reached++ : missed++;
    }
    assert.ok(reached > 100 && missed > 50, `coverage: ${reached} reached, ${missed} missed`);
  });
});
