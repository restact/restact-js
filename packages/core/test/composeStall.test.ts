// ADR 0023 amendment 2026-12-13 (ruling 34), cases 26 to 28, through the core over the real Node pool: when every
// executor waits on a queued child, one child is refused at once and the tree answers by its own record. A wall of 20 s
// and every answer due within 10 s, so a loaded machine does not fail them; without the refusal the trees wait out their
// walls and these fail at 10 s.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { detailOf, MAY_HAVE_WRITTEN, UNAVAILABLE } from "./clientTexts.helpers.ts";
import { calls } from "./compose.helpers.ts";
import { rig } from "./deploy.helpers.ts";
import { putPublic, verbProblem, who } from "./invoke.helpers.ts";

type Pool = Awaited<ReturnType<typeof makePool>>;
const WALL = "wall_ms=20000";
const ASSERT_BY_MS = 10_000;
// The longest set-up before a stall. Starting the executors is slow on a loaded machine; the wall ends the first frame
// at 20 s, so the stall must come before that.
const SET_UP_BY_MS = 15_000;
const REFUSED_DETAIL = detailOf(UNAVAILABLE, MAY_HAVE_WRITTEN);
// The rig knows alice, bob and carol by name; any other subject is passed as the JSON its provider reads.
const caller = (sub: string) => JSON.stringify({ sub });
const enc = new TextEncoder();

async function within<T>(ms: number, p: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(what + ": not settled within " + ms + " ms")), ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

const post = (r: ReturnType<typeof rig>, route: string, as: string) =>
  r.call("POST", "/" + route, { as, body: "x" });

// One parent verb that composes a leaf once, and the leaf; each with the longest wall.
async function deployParent(r: ReturnType<typeof rig>, parentBody: string) {
  await putPublic(r, "c:v", { src: verb("return 'leaf'"), query: WALL });
  await putPublic(r, "p:v", { src: verb(parentBody), query: [calls("c:v"), WALL].join("&") });
}

// The pool, holding each leaf until `n` of them have been submitted. A parent that submits its leaf has an executor, so
// all `n` parents have one before any leaf can take a free one.
function holdLeaves(pool: Pool, n: number): Pool {
  let waiting: (() => void)[] = [];
  return Object.create(pool, {
    invoke: {
      value: async (...a: Parameters<Pool["invoke"]>) => {
        if (a[0].includes("return 'leaf'")) {
          await new Promise<void>((res) => {
            waiting.push(res);
            if (waiting.length < n) return;
            for (const go of waiting) go();
            waiting = [];
          });
        }
        return pool.invoke(...a);
      },
    },
  });
}

describe("a stalled pool through the core", () => {
  it("26: four callers' requests at size 4 and maxWorkers 4 to a verb that composes once: three answer 200, one 503 unavailable with the may-have-written detail and no Retry-After, by 10 s; core.invoke agrees", async () => {
    const pool = await makePool({ size: 4, maxWorkers: 4 });
    try {
      const r = rig({ runner: holdLeaves(pool, 4) as never, requestTimeoutMs: 60_000 });
      await deployParent(r, "return compose('c:v', '')");
      const users = ["u1", "u2", "u3", "u4"];

      const answers = await within(
        ASSERT_BY_MS,
        Promise.all(users.map((u) => post(r, "p:v", caller(u)))),
        "four HTTP requests",
      );
      const ok = answers.filter((a) => a.status === 200);
      const refused = answers.filter((a) => a.status === 503);
      assert.equal(ok.length, 3, answers.map((a) => a.status).join());
      assert.equal(refused.length, 1, answers.map((a) => a.status).join());
      for (const a of ok) assert.equal(await a.text(), "leaf");
      const res = refused[0] as Response;
      assert.equal(res.headers.get("retry-after"), null, "a stall refusal carries no Retry-After");
      const body = await verbProblem(res, 503, "unavailable", ":v");
      assert.equal(body.detail, REFUSED_DETAIL);

      const outs = await within(
        ASSERT_BY_MS,
        Promise.all(users.map((u) => r.core.invoke("p:v", enc.encode("x"), { principal: who(u) }))),
        "four core.invoke calls",
      );
      assert.equal(outs.filter((o) => o.ok).length, 3, JSON.stringify(outs));
      const bad = outs.filter((o) => !o.ok);
      assert.equal(bad.length, 1);
      assert.deepEqual(
        { status: (bad[0] as { status: number }).status, code: (bad[0] as { code: string }).code },
        { status: 503, code: "unavailable" },
      );
      assert.equal((bad[0] as { detail?: string }).detail, REFUSED_DETAIL);
    } finally {
      await pool.close();
    }
  });

  it("27: a parent that catches the refusal and returns output: all four answer 200", async () => {
    const pool = await makePool({ size: 4, maxWorkers: 4 });
    try {
      const r = rig({ runner: holdLeaves(pool, 4) as never, requestTimeoutMs: 60_000 });
      await deployParent(r, "try { return compose('c:v', '') } catch (e) { return 'caught' }");
      const answers = await within(
        ASSERT_BY_MS,
        Promise.all(["u1", "u2", "u3", "u4"].map((u) => post(r, "p:v", caller(u)))),
        "four HTTP requests",
      );
      assert.deepEqual(
        answers.map((a) => a.status),
        [200, 200, 200, 200],
      );
      const texts = await Promise.all(answers.map((a) => a.text()));
      // The refusal reached one parent's guest: the catch ran.
      assert.equal(texts.filter((t) => t === "caught").length, 1, texts.join());
      assert.equal(texts.filter((t) => t === "leaf").length, 3, texts.join());
    } finally {
      await pool.close();
    }
  });

  it("28: victim by key with admission on, at maxWorkers 9: the caller whose chain holds 7 executors loses frame 7, though two other callers' trees started after it; they answer 200", async () => {
    const pool = await makePool({ maxWorkers: 9 });
    // The chain starts first and its frame 7 waits at this gate, so frames 0 to 6 block in compose with nothing queued.
    // Two other callers' trees then start after it (the newer trees) and queue their children; opening the gate queues
    // frame 7 and completes the stall. Only the rule "the key with the most executors" picks frame 7: by tree age the
    // victim would be one of the other two.
    let open!: () => void;
    const gate = new Promise<void>((res) => {
      open = res;
    });
    const gated: string[] = [];
    const seen: string[] = [];
    const wrapped: Pool = Object.create(pool, {
      invoke: {
        value: async (...a: Parameters<Pool["invoke"]>) => {
          seen.push(a[0]);
          if (a[0].includes("chain-leaf")) {
            gated.push(a[0]);
            await gate;
          }
          return pool.invoke(...a);
        },
      },
    });
    try {
      const r = rig({ runner: wrapped as never, requestTimeoutMs: 60_000 });
      for (const n of ["b", "c"]) {
        await putPublic(r, "h" + n + ":v", {
          src: verb("return 'held-child-" + n + "'"),
          query: WALL,
        });
        await putPublic(r, "r" + n + ":v", {
          src: verb("return compose('h" + n + ":v', '')"),
          query: [calls("h" + n + ":v"), WALL].join("&"),
        });
      }
      for (let i = 0; i < 8; i++) {
        const last = i === 7;
        await putPublic(r, "k" + i + ":v", {
          src: verb(last ? "return 'chain-leaf'" : "return compose('k" + (i + 1) + ":v', '')"),
          query: [last ? "" : calls("k" + (i + 1) + ":v"), WALL].filter(Boolean).join("&"),
        });
      }
      const setUpEnd = Date.now() + SET_UP_BY_MS;
      const until = async (what: string, f: () => boolean) => {
        while (!f()) {
          if (Date.now() > setUpEnd) assert.fail(what + ": not reached within 15 s");
          await new Promise((res) => setTimeout(res, 20));
        }
      };
      const chain = post(r, "k0:v", caller("u1"));
      await until("frame 7 held at the gate", () => gated.length === 1);
      assert.ok(pool.executors.live >= 7, "frames 0 to 6 hold seven executors");
      const others = [post(r, "rb:v", caller("u2")), post(r, "rc:v", caller("u3"))];
      await until("both other trees' children submitted", () =>
        ["held-child-b", "held-child-c"].every((m) => seen.some((s) => s.includes(m))),
      );
      open();

      const [a, b, c] = await within(
        ASSERT_BY_MS,
        Promise.all([chain, ...others]),
        "the chain and the two other trees",
      );
      assert.equal(b?.status, 200);
      assert.equal(await b?.text(), "held-child-b");
      assert.equal(c?.status, 200);
      assert.equal(await c?.text(), "held-child-c");
      const body = await verbProblem(a as Response, 503, "unavailable", ":v");
      assert.equal(body.detail, REFUSED_DETAIL);
    } finally {
      open();
      await pool.close();
    }
  });
});
