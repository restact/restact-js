// ADR 0010 against the real, vendored js_runner.wasm: composition on the Node pool, the in-process answer, and one tree
// run on a stub and on the pool to the same result. Kept apart from the stub tests so those stay fast.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { forge, makeRunner, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { detailOf, MAY_HAVE_WRITTEN, UNAVAILABLE } from "./clientTexts.helpers.ts";
import { type CRig, calls, composeRig, prog, type Step } from "./compose.helpers.ts";
import { deploy, rig } from "./deploy.helpers.ts";
import { put, putFn, putPublic, verbProblem, who } from "./invoke.helpers.ts";
import { SCRIPT_TEXT, SECRET } from "./withheld.helpers.ts";

type Pool = Awaited<ReturnType<typeof makePool>>;
// The timing tests below set the request deadline well past the default, so a loaded machine cannot turn a chain into 504
// (#240); the stub twin of a scenario needs no figure.
const TIMING_MS = 120_000;
const pr = (pool: Pool, requestTimeoutMs?: number) =>
  rig({ runner: pool as never, ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }) });
const edges = (...r: string[]) => (r.length ? calls(...r) : "");
// A root waits on its composed pool children under its own wall, so it takes the maximum.
const ROOT_WALL = (...r: string[]) => [edges(...r), "wall_ms=30000"].filter(Boolean).join("&");
const post = (r: { call: CRig["call"] }, route: string, as: string | null = "alice") =>
  r.call("POST", `/${route}`, { ...(as === null ? {} : { as }), body: "x" });

describe("composition on the Node pool", () => {
  let pool: Pool;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());

  it("a child that throws forge('timeout', 'x') under a parent returning compose('c:v', '') answers 422 invalid-input (#19)", async () => {
    const r = pr(pool);
    await put(r, "c:v", { src: verb(forge("timeout", "x")) });
    await put(r, "p:v", { src: verb("return compose('c:v', '')"), query: ROOT_WALL("c:v") });
    await verbProblem(await post(r, "p:v"), 422, "invalid-input");
  });

  it("a parent passing up a plain child's method() trap answers 500 trap with the child's detail", async () => {
    const r = rig({ runner: pool as never, httpVerbs: {} });
    await putPublic(r, "c:v", { src: verb("request.method(); return 'c'") });
    await putPublic(r, "p:v", { src: verb("return compose('c:v', '')"), query: ROOT_WALL("c:v") });
    const b = await verbProblem(await post(r, "p:v"), 500, "trap");
    assert.equal(b.detail, "the verb is not an HTTP verb; deploy it with http=true");
    // A fixed text of the core, so a caller who may not replace either verb reads it too.
    const other = await verbProblem(await post(r, "p:v", "bob"), 500, "trap");
    assert.equal(other.detail, b.detail);
    assert.equal(other.restact_failure, undefined);
  });

  it("without httpVerbs, a parent and the child it composes read one apiRoot()", async () => {
    const r = rig({ runner: pool as never, publicBasePath: "/pub" });
    await putPublic(r, "c:v", { src: verb("return apiRoot()") });
    await putPublic(r, "p:v", {
      src: verb("return apiRoot() + ' ' + compose('c:v', '')"),
      query: ROOT_WALL("c:v"),
    });
    const res = await post(r, "p:v");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), "/pub/act /pub/act");
  });

  it("a verb with no edges composing noexist:verb is 403 not-declared (OPT/JS-COMPOSE-DENY)", async () => {
    const r = pr(pool);
    await put(r, "a:v", { src: verb("return compose('noexist:verb', '')") });
    await verbProblem(await post(r, "a:v"), 403, "not-declared");
  });

  it("a parent with wall_ms=2000 calling a child `while (true) {}` answers 504 within the tree's deadline plus a margin, and the pool keeps serving (OPT/COMP-04)", async () => {
    const r = pr(pool);
    await put(r, "c:v", { src: verb("while (true) {}") });
    await put(r, "p:v", {
      src: verb("return compose('c:v', '')"),
      query: `${edges("c:v")}&wall_ms=2000`,
    });
    await put(r, "ok:v", { src: verb("return 'up'") });
    let ticks = 0;
    const t = setInterval(() => ticks++, 20);
    const t0 = performance.now();
    const res = await post(r, "p:v");
    clearInterval(t);
    await verbProblem(res, 504, "timeout");
    // generous: the deadline is 2 s, and CI may be slow; a hang would exceed this by far
    assert.ok(performance.now() - t0 < 12_000, "ended near the deadline");
    assert.ok(ticks >= 3, `the main thread kept running (${ticks} ticks)`);
    assert.equal(await (await post(r, "ok:v")).text(), "up");
  });

  it("two concurrent trees log to their own calls' sinks with the right route and depth", async () => {
    const r = pr(pool);
    for (const n of ["1", "2"]) {
      await put(r, `m/c${n}:v`, { src: verb(`log('child${n}'); return 'ok'`) });
      await put(r, `m/r${n}:v`, {
        src: verb(`log('root${n}'); return compose('m/c${n}:v', '')`),
        query: ROOT_WALL(`m/c${n}:v`),
      });
    }
    const seen: Record<string, string[]> = { 1: [], 2: [] };
    const go = (n: string) =>
      r.core.invoke(`m/r${n}:v`, new Uint8Array(), {
        principal: who("alice"),
        onLog: (e, f) => (seen[n] as string[]).push(`${e.line}@${f.route}/${f.depth}`),
      });
    const [a, b] = await Promise.all([go("1"), go("2")]);
    // The runner hands each log line as a JSON string literal (runner README).
    assert.ok(a.ok && b.ok);
    assert.deepEqual(seen[1], ['"root1"@m/r1:v/0', '"child1"@m/c1:v/1']);
    assert.deepEqual(seen[2], ['"root2"@m/r2:v/0', '"child2"@m/c2:v/1']);
  });
});

describe("timing: a chain of 8 frames on the Node pool", () => {
  let pool: Pool;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());

  it("a chain of 8 frames completes on the default pool (size 2, maxWorkers 9)", async () => {
    const r = pr(pool, TIMING_MS);
    // Seven frames wait on a cold worker start, and every frame's own wall (2 s by default) spans the frames below
    // it, so a loaded machine can exhaust the default. Each takes the maximum: this checks that the chain completes,
    // not how fast.
    for (let i = 0; i < 8; i++) {
      const last = i === 7;
      await put(r, `k${i}:v`, {
        src: verb(last ? "return 'leaf'" : `return compose('k${i + 1}:v', input)`),
        query: ROOT_WALL(...(last ? [] : [`k${i + 1}:v`])),
      });
    }
    const res = await post(r, "k0:v");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), "leaf");
  });
});

describe("a full pool ends the tree, it never hangs (ADR 0003)", () => {
  it("with maxWorkers 2, a 3-frame chain's grandchild is refused at once and the root answers 503 (ADR 0023 ruling 34)", async () => {
    const pool = await makePool({ size: 2, maxWorkers: 2 });
    try {
      const r = pr(pool);
      await put(r, "k2:v", { src: verb("return 'leaf'") });
      await put(r, "k1:v", { src: verb("return compose('k2:v', '')"), query: edges("k2:v") });
      await put(r, "k0:v", {
        src: verb("return compose('k1:v', '')"),
        query: `${edges("k1:v")}&wall_ms=20000`,
      });
      const t0 = performance.now();
      await verbProblem(await post(r, "k0:v"), 503, "unavailable");
      // both workers wait on a composed call, so the grandchild is refused well before the 20 s deadline
      assert.ok(performance.now() - t0 < 10_000, "refused before the deadline");
    } finally {
      await pool.close();
    }
  });

  it("a child refused unavailable by a full queue, passed up, answers 503", async () => {
    const pool = await makePool({ size: 1, maxWorkers: 1, maxQueue: 0 });
    try {
      // maxQueue 0 refuses every call on a cold pool (ADR 0023 section 8), which would answer 503 for the parent and
      // prove nothing about the child. Retry (at most 60 times, 100 ms apart) until the modules are loaded.
      let warm = false;
      for (let i = 0; i < 60 && !warm; i++) {
        warm = (await pool.invoke(verb("return 1"), new Uint8Array(), { deadlineMs: 20_000 })).ok;
        if (!warm) await new Promise((res) => setTimeout(res, 100));
      }
      assert.ok(warm, "the pool never warmed");
      const r = pr(pool);
      await put(r, "c:v", { src: verb("return 'ok'") });
      await put(r, "p:v", { src: verb("return compose('c:v', '')"), query: ROOT_WALL("c:v") });
      const body = await verbProblem(await post(r, "p:v"), 503, "unavailable");
      // The child's refusal passed up by a parent that ran: the cause plus the may-have-written clause.
      assert.equal(body.detail, detailOf(UNAVAILABLE, MAY_HAVE_WRITTEN));
    } finally {
      await pool.close();
    }
  });
});

describe("in process", () => {
  // ADR 0025 row A4: in process the host grants no compose, so the real runner's stand-in answers, not the core's.
  it("a verb with no edges composing noexist:verb is 501 unsupported-feature from the runner's stand-in (OPT/JS-COMPOSE-DENY, A4), and the host stays responsive", async () => {
    const runner = await makeRunner();
    try {
      const r = rig({ runner });
      await put(r, "a:v", { src: verb("return compose('noexist:verb', '')") });
      await put(r, "ok:v", { src: verb("return 'up'") });
      await verbProblem(await post(r, "a:v"), 501, "unsupported-feature");
      assert.equal(await (await post(r, "ok:v")).text(), "up");
    } finally {
      await runner.close();
    }
  });

  it("composition is not advertised: calls is 400 naming calls and requires=composition is 501 (#32)", async () => {
    const runner = await makeRunner();
    try {
      const r = rig({ runner });
      for (const [query, status] of [
        [calls("b:v"), 400],
        ["calls=", 400],
        ["requires=composition", 501],
      ] as const) {
        const res = await r.call("POST", `/modules?verb=a%3Av&kind=action&${query}`, {
          as: "alice",
          body: verb("return 1"),
          headers: { "content-type": "text/javascript" },
        });
        assert.equal(res.status, status, query);
      }
      const doc = (await (
        await r.core.fetch(
          new Request("http://localhost/restact/.well-known/restact"),
          {},
          "/restact/.well-known/restact",
        )
      ).json()) as { service: { features: string[] } };
      assert.ok(!doc.service.features.includes("composition"));
      assert.deepEqual((await r.innerVerbs.list()).items, []);
    } finally {
      await runner.close();
    }
  });
});

// One tree, built once as stub programs and once as JavaScript, answers the same on both.
type Mode = "stub" | "js";
type Scn = {
  name: string;
  status: number;
  get?: true;
  // The root only runs, with no composed pool call, so the slow pool adds nothing.
  noPoolChild?: true;
  as?: string | null;
  setup: (r: CRig, m: Mode) => Promise<void>;
};
const src = {
  out: (m: Mode, s: string) =>
    m === "stub" ? prog(["out", s]) : verb(`return ${JSON.stringify(s)}`),
  call: (m: Mode, route: string, times = 1) =>
    m === "stub"
      ? prog(["call", route, { times }] as Step)
      : verb(
          `var o; for (var i = 0; i < ${times}; i++) o = compose(${JSON.stringify(route)}, ''); return o`,
        ),
  forge: (m: Mode, code: string) =>
    m === "stub" ? prog(["err", code, "x", false]) : verb(forge(code, "x")),
};
// Every frame takes the maximum wall: its own 2 s default spans the frames below it, and each deeper frame waits on a
// cold pool worker start that a loaded machine stretches, so a deadline never ends the chain.
const chainOf =
  (n: number): Scn["setup"] =>
  async (r, m) => {
    for (let i = 0; i < n; i++) {
      const last = i === n - 1;
      await put(r, `k${i}:v`, {
        src: last ? src.out(m, "leaf") : src.call(m, `k${i + 1}:v`),
        query: ROOT_WALL(...(last ? [] : [`k${i + 1}:v`])),
      });
    }
  };
const scenarios: Scn[] = [
  { name: "a success chain of 3", status: 200, setup: chainOf(3) },
  {
    name: "not-declared",
    status: 403,
    noPoolChild: true,
    setup: async (r, m) => void (await put(r, "k0:v", { src: src.call(m, "zz:u") })),
  },
  {
    name: "a cycle",
    status: 508,
    setup: async (r, m) => {
      await put(r, "k0:v", { src: src.call(m, "b:v"), query: ROOT_WALL("b:v") });
      await put(r, "b:v", { src: src.call(m, "k0:v"), query: edges("k0:v") });
    },
  },
  { name: "depth", status: 508, setup: chainOf(9) },
  {
    name: "fan-out",
    status: 508,
    setup: async (r, m) => {
      await put(r, "c:v", { src: src.out(m, "ok") });
      // 16 composed calls in a row share k0's own wall, which the 2 s default lets a starved CPU exhaust.
      await put(r, "k0:v", { src: src.call(m, "c:v", 17), query: ROOT_WALL("c:v") });
    },
  },
  {
    name: "forbidden-side-effect",
    status: 403,
    get: true,
    noPoolChild: true,
    setup: async (r, m) => {
      await putFn(r, "k0:v", { src: src.call(m, "c:v"), query: edges("c:v") });
      await put(r, "c:v", { src: src.out(m, "effect") });
    },
  },
  {
    name: "a child's 403",
    status: 403,
    as: "bob",
    noPoolChild: true,
    setup: async (r, m) => {
      await put(r, "c:v", { src: src.out(m, "secret"), query: "exec=owner" });
      await putPublic(r, "k0:v", { src: src.call(m, "c:v"), query: edges("c:v") });
    },
  },
  {
    name: "the forging child",
    status: 422,
    setup: async (r, m) => {
      await put(r, "c:v", { src: src.forge(m, "timeout") });
      await put(r, "k0:v", { src: src.call(m, "c:v"), query: ROOT_WALL("c:v") });
    },
  },
];

const answer = async (r: CRig, s: Scn) => {
  const res = s.get
    ? await r.call("GET", "/k0:v", { as: "alice" })
    : await post(r, "k0:v", s.as === undefined ? "alice" : s.as);
  return {
    status: res.status,
    type: res.headers.get("content-type"),
    body: await res.text(),
  };
};

// A slow pool stands in for a starved CPU: each call waits before it runs, so many composed calls in a row cost the
// ancestors above them (not the frame's own wall) more than the 2 s default.
const slow = (pool: Pool, ms: number): Pool =>
  Object.create(pool, {
    invoke: {
      value: async (...a: Parameters<Pool["invoke"]>) => {
        await new Promise((res) => setTimeout(res, ms));
        return pool.invoke(...a);
      },
    },
  });

const pools = [
  {
    title:
      "timing: one tree gives the same status, code and body on the pool and on the stub (#32)",
    delayMs: 0,
  },
  {
    title: "timing: the pool and the stub agree when every pool call is slow (#459)",
    delayMs: 300, // 7 calls above a chain's 2 s default, so a root without its own wall fails on an idle machine too
  },
];

for (const { title, delayMs } of pools) {
  describe(title, () => {
    let pool: Pool;
    before(async () => {
      pool = await makePool();
    });
    after(() => pool.close());

    for (const s of scenarios.filter((x) => delayMs === 0 || !x.noPoolChild)) {
      it(s.name, async () => {
        const stub = composeRig();
        await s.setup(stub, "stub");
        const real = {
          ...pr(delayMs === 0 ? pool : slow(pool, delayMs), TIMING_MS),
          stub: stub.stub,
        } as CRig;
        await s.setup(real, "js");
        const [a, b] = [await answer(stub, s), await answer(real, s)];
        assert.deepEqual(b, a);
        assert.equal(a.status, s.status);
      });
    }
  });
}

describe("a composed callee's thrown message on the Node pool (ADR 0045)", () => {
  let pool: Pool;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());

  const THROWS = verb(`throw new Error('${SECRET}')`);
  // Open to everyone, so that alice, who owns the callee, can call it.
  const bobsRoot = async (r: ReturnType<typeof pr>, route: string, body: string) => {
    const query = `exec=public&${ROOT_WALL("c:v")}`;
    const res = await deploy(r, route, { as: "bob", src: verb(body), query });
    assert.equal(res.status, 201, await res.clone().text());
  };

  it("the calling verb's code sees the fixed text and nothing of the message, even for the callee's owner", async () => {
    const r = pr(pool);
    await put(r, "c:v", { src: THROWS });
    await bobsRoot(
      r,
      "p:v",
      "try { compose('c:v', '') } catch (e) { return [String(e), e && e.message, JSON.stringify(e)].join('|') } return 'ran'",
    );
    const res = await post(r, "p:v", "alice");
    const out = await res.text();
    assert.equal(res.status, 200, out);
    assert.ok(out.includes(SCRIPT_TEXT), out);
    assert.ok(!out.includes(SECRET) && !out.includes("eval_script"), out);
  });

  it("uncaught, the callee's owner gets its message and position; the root's owner gets neither", async () => {
    const r = pr(pool);
    await putPublic(r, "c:v", { src: THROWS });
    await bobsRoot(r, "p:v", "return compose('c:v', '')");

    const other = await post(r, "p:v", "bob");
    const raw = await other.clone().text();
    assert.ok(![SECRET, "eval_script", "restact_failure"].some((p) => raw.includes(p)), raw);
    assert.equal((await verbProblem(other, 422, "script-error")).detail, SCRIPT_TEXT);

    const b = await verbProblem(await post(r, "p:v", "alice"), 422, "script-error");
    assert.equal(b.detail, SCRIPT_TEXT);
    const f = b.restact_failure as {
      message: string;
      source: { name: string };
      line: number;
      column: number;
    };
    assert.ok(f, JSON.stringify(b));
    assert.deepEqual(f.source, { name: "c:v" });
    assert.ok(f.message.includes(SECRET), f.message);
    assert.ok(f.line >= 1 && f.column >= 1, JSON.stringify(f));
    assert.ok(f.message.includes(`eval_script:${f.line}:${f.column}`), f.message);
  });

  const UNSENDABLE = "the verb returned a response the server cannot send";
  // The runner quotes the returned key, so the key is the callee's data.
  const malformed = async (r: ReturnType<typeof pr>) => {
    await putPublic(r, "c:v", {
      src: `function handle(i) { return { "${SECRET}": 1 }; }`,
      query: "http=true",
    });
  };
  const httpRig = () => rig({ runner: pool as never, httpVerbs: {} });

  it("a callee's malformed handle return reaches the calling verb as the code and the fixed text alone", async () => {
    const r = httpRig();
    await malformed(r);
    await bobsRoot(
      r,
      "p:v",
      "try { compose('c:v', '') } catch (e) { return JSON.stringify([String(e), e.message, e]) } return 'ran'",
    );
    const res = await post(r, "p:v", "alice");
    const out = await res.text();
    assert.equal(res.status, 200, out);
    // The runner frames a host refusal with control-character separators; past its tag, only the code and text remain.
    const [, message, error] = JSON.parse(out) as [string, string, Record<string, unknown>];
    const parts = message
      .split(String.fromCharCode(1))
      .filter((x) => x && x !== "restact-host-error");
    assert.deepEqual(parts, ["invalid-verb-response", UNSENDABLE], out);
    assert.deepEqual(error, { message }, out);
    assert.ok(!out.includes(SECRET) && !out.includes("handle returned"), out);
  });

  it("uncaught, only the callee's owner is told the returned key", async () => {
    const r = httpRig();
    await malformed(r);
    await bobsRoot(r, "p:v", "return compose('c:v', '')");

    const other = await post(r, "p:v", "bob");
    const raw = await other.clone().text();
    assert.ok(![SECRET, "7f3a", "restact_failure"].some((x) => raw.includes(x)), raw);
    assert.equal((await verbProblem(other, 500, "invalid-verb-response")).detail, UNSENDABLE);

    const b = await verbProblem(await post(r, "p:v", "alice"), 500, "invalid-verb-response");
    assert.equal(b.detail, UNSENDABLE);
    const f = b.restact_failure as { message?: string } | undefined;
    assert.match(String(f?.message), /handle returned 'SECRET-7f3a'/);
  });
});
