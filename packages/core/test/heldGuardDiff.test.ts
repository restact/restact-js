// Seeded random sequences of held writes and deletes, each run with /hid/x free and with an object hidden there. A
// caller must not be able to tell the two apart (ADR 0033 section 8), except where a free path takes the call: the
// hidden object is then not-found by design, and the frames are not compared past it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { seed } from "./dataPlane.helpers.ts";
import { OPEN, type Opts, type Rig, world } from "./heldGuard.helpers.ts";
import { type Obj, refusal, text } from "./object.helpers.ts";

// mulberry32, so a failure reproduces from its seed.
const rng = (s: number) => () => {
  s = (s + 0x6d2b79f5) | 0;
  let t = Math.imul(s ^ (s >>> 15), 1 | s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// "" is the bound object, /a/b.
const PATHS = ["hid/x", "hid/x", "hid/x", "hid/x/kid", "", "own", "oth", "new", "q"];
const KINDS = ["set", "set", "set", "remove", "delete"] as const;
type Op = { kind: (typeof KINDS)[number]; at: string; name: string; len: number };
const show = (op: Op) =>
  `${op.kind}${op.at ? "At" : ""}(${op.at ? `"${op.at}"` : ""}${
    op.kind === "delete"
      ? ""
      : `${op.at ? ", " : ""}"${op.name}"${op.kind === "set" ? `, <${op.len}>` : ""}`
  })`;

const call = (o: Obj, op: Op) => {
  const v = text("x".repeat(op.len));
  if (op.kind === "set") {
    return op.at ? o.setAt?.(op.at, op.name, v) : o.set?.(op.name, v);
  }
  if (op.kind === "remove") return op.at ? o.removeAt?.(op.at, op.name) : o.remove?.(op.name);
  return op.at ? o.deleteAt?.(op.at) : o.delete?.();
};

function scenario(n: number, quota: boolean) {
  const rand = rng(n);
  const pick = <T>(a: readonly T[]) => a[Math.floor(rand() * a.length)] as T;
  const ops = Array.from(
    { length: 1 + Math.floor(rand() * 5) },
    (): Op => ({
      kind: pick(KINDS),
      at: pick(PATHS),
      name: pick(["v", "w"]),
      len: pick([1, 1, 40]),
    }),
  );
  // At least one call names the path under test.
  (ops[Math.floor(rand() * ops.length)] as Op).at = "hid/x";
  const stored = ["/hid/x/kid", "/q/kid", "/own", "/oth", "/a/b"].filter(() => rand() < 0.5);
  const opts: Opts = {
    ...(rand() < 0.3 ? { maxObjectBytes: pick([100, 200]) } : {}),
    // bob owns at most /own and /a/b here, so these caps are full or one short of it.
    ...(quota
      ? {
          ownerQuota:
            rand() < 0.5 ? { objects: pick([0, 1, 2, 3]) } : { objectBytes: pick([8, 20, 60]) },
        }
      : {}),
  };
  return { ops, stored, opts };
}

const plant = (stored: readonly string[]) => async (r: Rig) => {
  for (const p of stored) {
    const mine = p === "/own" || p === "/a/b";
    await seed(r.inner, p, { owner: mine ? "bob" : "carol", members: { v: "1" }, policy: OPEN });
  }
};
const OTHERS = ["/a/b", "/hid/x/kid", "/q", "/q/kid", "/own", "/oth", "/new"];

async function play(s: ReturnType<typeof scenario>, hidden: boolean) {
  const seen: { code: string; message: string }[] = [];
  const out = await world({
    http: true,
    hidden,
    opts: s.opts,
    plant: plant(s.stored),
    paths: OTHERS,
    steps: async (o) => {
      for (const op of s.ops) seen.push(await refusal(() => call(o, op)));
      return seen;
    },
  });
  return { seen, answer: out.answer, stored: out.stored };
}

// The shortest sequence of each kind of difference.
async function compare(quota: boolean, count: number) {
  const found = new Map<string, { seed: number; length: number; report: string }>();
  let claims = 0;
  let quotas = 0;
  let same = 0;
  for (let n = 1; n <= count; n++) {
    const s = scenario(n, quota);
    const free = await play(s, false);
    const hidden = await play(s, true);
    const note = (key: string, length: number) => {
      const old = found.get(key);
      if (old && old.length <= length) return;
      const report = [
        `seed ${n}: ${s.ops.slice(0, length).map(show).join("; ")}`,
        `stored ${JSON.stringify(s.stored)}, ${JSON.stringify(s.opts)}`,
      ].join(" | ");
      found.set(key, { seed: n, length, report });
    };
    let stopped = false;
    for (const [i, op] of s.ops.entries()) {
      const f = free.seen[i] as { code: string; message: string };
      const h = hidden.seen[i] as { code: string; message: string };
      if (op.at === "hid/x" && f.code === "ok" && h.code === "not-found") {
        stopped = true;
      } else if (!isDeepStrictEqual(f, h)) {
        note(`call ${op.kind} ${op.at}: free ${f.code}, hidden ${h.code}`, i + 1);
        stopped = true;
      } else if (op.at === "hid/x" && f.code === "ancestor-claim") claims++;
      else if (op.at === "hid/x" && f.code === "quota") quotas++;
      if (stopped) break;
    }
    if (stopped) continue;
    same++;
    if (!isDeepStrictEqual(free.answer, hidden.answer)) {
      note(`answer: free ${free.answer.status}, hidden ${hidden.answer.status}`, s.ops.length);
    } else if (!isDeepStrictEqual(free.stored, hidden.stored)) {
      note("stored state", s.ops.length);
    }
  }
  return { found, claims, quotas, same };
}

describe("a hidden object and a free path answer held calls alike (#971)", () => {
  for (const [name, quota] of [
    ["without an owner quota", false],
    ["with the owner's quota nearly full", true],
  ] as const) {
    it(name, async () => {
      const { found, claims, quotas, same } = await compare(quota, 300);
      const report = [...found]
        .sort(([, a], [, b]) => a.length - b.length)
        .map(([k, v]) => `  ${k}\n    ${v.report}`)
        .join("\n");
      assert.equal(found.size, 0, `${found.size} kinds of difference:\n${report}`);
      // The generator reached the cases it is for.
      assert.ok(claims > 0, "no sequence drew ancestor-claim at /hid/x");
      if (quota) assert.ok(quotas > 0, "no sequence drew quota at /hid/x");
      assert.ok(same > 20, "too few sequences were compared to the end");
    });
  }
});
