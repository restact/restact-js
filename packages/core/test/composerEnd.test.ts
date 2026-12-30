// #646: when the driver call of an uploaded frame settles, a composed call it started and did not wait for ends with
// it. A stub driver that answers a composer while its compose import still runs stands for a lost second driver. The
// composer is mostly a nested one, held below a waiting root, so the request itself is still live. A driver that holds a
// nested composer's outcome until its import returns tells the core of the end by the import's signal.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { describe, it, type TestContext } from "node:test";
import {
  FakeClock,
  fakeFactory,
  finish as finishSched,
  makeSched,
} from "../../runner/test/scheduler-helpers.ts";
import { startDeadline } from "../src/deadline.ts";
import { calls } from "./compose.helpers.ts";
import { aliceOperator, rig, seed } from "./dataPlane.helpers.ts";
import { clock, flush, MS, slowStore } from "./deadline.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { outErr, outOk, type StubCall, type StubOutcome, stubRunner } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import { fixed, gate, act as nativeAct, until } from "./native.helpers.ts";
import { composeFrom } from "./nativeCompose.helpers.ts";
import {
  COMPONENT,
  envelope,
  fakeWasm,
  type RunOutcome,
  steerStore,
  WASM,
} from "./wasm.helpers.ts";

type Signalled = StubCall["opts"] & { signal: AbortSignal };
const signalOf = (c: StubCall) => (c.opts as Signalled).signal;
type Obj = Record<string, (...a: unknown[]) => unknown>;
const objOf = (c: StubCall) => (c.opts.imports as { object: Obj }).object;
const text = (val: string) => ({ tag: "text", val });
// Runs a call a guest would catch, and keeps the refusal it got.
async function attempt(f: () => unknown): Promise<string> {
  try {
    await f();
    return "ok";
  } catch (e) {
    return String((e as { code?: unknown }).code ?? e);
  }
}

type Program = (c: StubCall) => StubOutcome | Promise<StubOutcome>;
type Over = NonNullable<Parameters<typeof rig>[0]>;

// A core whose uploaded verbs are functions of this file, looked up by their source (their route).
function world(over: Over = {}, extra: object = {}) {
  const programs = new Map<string, Program>();
  const runner = Object.assign(
    stubRunner(async (c) => {
      const p = programs.get(c.source);
      return p ? p(c) : outErr("boom", `no program ${c.source}`);
    }),
    { preempts: true, asyncImports: true, httpFrames: true, ...extra },
  );
  const r = rig({
    objectBinding: "implicit",
    noAnchors: true,
    operator: aliceOperator,
    httpVerbs: {},
    ...over,
    runner,
  });
  const verb = async (
    route: string,
    program: Program,
    edges: string[] = [],
    query = "",
    kind: "action" | "function" = "action",
  ) => {
    programs.set(route, program);
    await put(r, route, {
      kind,
      src: route,
      query: [edges.length ? calls(...edges) : "", query].filter(Boolean).join("&"),
    });
  };
  const post = (route: string) => r.call("POST", `/${route}`, { as: "alice", body: "x" });
  const puts = () => r.spy.calls.filter((x) => x === "putObject" || x === "deleteObject").length;
  return Object.assign(r, { verb, post, puts });
}
type World = ReturnType<typeof world>;

// Starts a composed call that the caller does not wait for; the promise gives its outcome as a code.
const leave = (c: StubCall, route: string) => attempt(() => composeFrom(c, route));

// How the middle composer's driver call ends.
const ENDS: [string, () => StubOutcome][] = [
  ["it returns", () => outOk("mid")],
  ["it returns an error", () => outErr("invalid-input", "bad")],
  [
    "it throws",
    () => {
      throw new Error("driver gone");
    },
  ],
  ["its executor is lost", () => outErr("unavailable", "lost", true)],
];

// r/a calls m/b, catches, and then waits, so the request lives on. m/b starts `child` and its driver call ends by
// `end` while the child still runs. The child waits at `release` and then runs `after`.
async function orphan(
  w: World,
  o: {
    child?: string;
    edges?: string[];
    query?: string;
    end?: () => StubOutcome;
    after?: Program;
    composerLives?: boolean;
  } = {},
) {
  const child = o.child ?? "a/b:v";
  const started = gate();
  const release = gate();
  const composerEnd = gate();
  const composerEnded = gate();
  const rootEnd = gate();
  const seen: { signal?: AbortSignal; composer?: AbortSignal; root?: AbortSignal } = {};
  let done: Promise<string> | undefined;
  await w.verb(
    child,
    async (c) => {
      seen.signal = signalOf(c);
      started.open();
      await release.p;
      return o.after ? o.after(c) : outOk("child");
    },
    o.edges,
    o.query,
  );
  await w.verb(
    "m/b:v",
    async (c) => {
      seen.composer = signalOf(c);
      done = leave(c, child);
      await started.p;
      if (o.composerLives) await composerEnd.p;
      return o.end ? o.end() : outOk("mid");
    },
    [child],
  );
  await w.verb(
    "r/a:v",
    async (c) => {
      seen.root = signalOf(c);
      await attempt(() => composeFrom(c, "m/b:v"));
      composerEnded.open();
      await rootEnd.p;
      return outOk("root");
    },
    ["m/b:v"],
  );
  w.spy.calls.length = 0;
  const res = w.post("r/a:v");
  await started.p;
  if (!o.composerLives) await composerEnded.p;
  await flush();
  return {
    seen,
    // Lets the child go on and waits for its whole frame.
    async childRuns() {
      release.open();
      assert.ok(done, "the child was composed");
      const code = await done;
      await flush();
      return code;
    },
    async endComposer() {
      composerEnd.open();
      await composerEnded.p;
      await flush();
    },
    async finish() {
      release.open();
      composerEnd.open();
      rootEnd.open();
      assert.equal((await res).status, 200, "the root is untouched");
    },
  };
}

describe("a composed child's signal aborts when its composer's driver call settles (#646)", () => {
  for (const [name, end] of ENDS) {
    it(`${name}: the child's signal aborts, and no other frame's`, async () => {
      const w = world();
      const t = await orphan(w, { end });
      try {
        assert.equal(t.seen.signal?.aborted, true, "the child's signal");
        assert.equal(t.seen.root?.aborted, false, "the root's signal is the request's");
      } finally {
        await t.finish();
      }
    });
  }

  it("a component child's signal aborts too", async () => {
    const wasm = fakeWasm();
    const w = world({}, { wasmVerbs: wasm });
    const started = gate();
    const release = gate();
    const ended = gate();
    const rootEnd = gate();
    let signal: AbortSignal | undefined;
    wasm.run = async (input, opts) => {
      signal = (opts as unknown as { signal: AbortSignal }).signal;
      started.open();
      await release.p;
      return { ok: true, value: input } as RunOutcome;
    };
    const res = await deploy(w, "w/c:v", {
      as: "alice",
      kind: "action",
      ct: WASM,
      src: COMPONENT,
    });
    assert.equal(res.status, 201, await res.clone().text());
    await w.verb(
      "m/b:v",
      async (c) => {
        leave(c, "w/c:v");
        await started.p;
        return outOk("mid");
      },
      ["w/c:v"],
    );
    await w.verb(
      "r/a:v",
      async (c) => {
        await composeFrom(c, "m/b:v");
        ended.open();
        await rootEnd.p;
        return outOk("root");
      },
      ["m/b:v"],
    );
    const root = w.post("r/a:v");
    await ended.p;
    await flush();
    try {
      assert.equal(signal?.aborted, true);
    } finally {
      release.open();
      rootEnd.open();
      await root;
    }
  });

  it("the signal of a child's own composed child aborts through the same chain", async () => {
    const w = world();
    const leafStarted = gate();
    const leafGo = gate();
    let leaf: AbortSignal | undefined;
    let leafDone: Promise<string> | undefined;
    await w.verb("x/y:v", async (c) => {
      leaf = signalOf(c);
      leafStarted.open();
      await leafGo.p;
      await attempt(() => objOf(c).set?.("n", text("1")));
      return outOk("leaf");
    });
    let child: AbortSignal | undefined;
    const ended = gate();
    const rootEnd = gate();
    await w.verb(
      "a/b:v",
      async (c) => {
        child = signalOf(c);
        leafDone = leave(c, "x/y:v");
        await leafDone;
        return outOk("child");
      },
      ["x/y:v"],
    );
    await w.verb(
      "m/b:v",
      async (c) => {
        leave(c, "a/b:v");
        await leafStarted.p;
        return outOk("mid");
      },
      ["a/b:v"],
    );
    await w.verb(
      "r/a:v",
      async (c) => {
        await composeFrom(c, "m/b:v");
        ended.open();
        await rootEnd.p;
        return outOk("root");
      },
      ["m/b:v"],
    );
    const res = w.post("r/a:v");
    await ended.p;
    await flush();
    try {
      assert.equal(child?.aborted, true, "the child");
      assert.equal(leaf?.aborted, true, "the child's child");
      w.spy.calls.length = 0;
      leafGo.open();
      await leafDone;
      await flush();
      assert.equal(w.puts(), 0, "the leaf commits nothing");
    } finally {
      leafGo.open();
      rootEnd.open();
      await res;
    }
  });
});

describe("after its composer ended, a child starts no further store call and no composed call (#646)", () => {
  const steps: [string, (o: Obj) => unknown][] = [
    ["a read of another object", (o) => o.getAt?.("x/y", "n")],
    ["a write of another object", (o) => o.setAt?.("x/y", "n", text("2"))],
  ];
  for (const [name, step] of steps) {
    it(`${name} is refused and reaches no store`, async () => {
      const w = world();
      await seed(w.inner, "/x/y", { members: { n: 1 } });
      let code = "not run";
      const t = await orphan(w, {
        after: async (c) => {
          code = await attempt(() => step(objOf(c)));
          return outOk("child");
        },
      });
      try {
        w.spy.calls.length = 0;
        await t.childRuns();
        assert.notEqual(code, "not run", "the child reached its step");
        assert.notEqual(code, "ok", "the step is refused");
        assert.deepEqual(w.spy.calls, [], "no store call started");
      } finally {
        await t.finish();
      }
    });
  }

  it("a composed call is refused and its driver is not called", async () => {
    const w = world();
    let grandchildRan = false;
    await w.verb("x/y:v", () => {
      grandchildRan = true;
      return outOk("leaf");
    });
    let code = "not run";
    const t = await orphan(w, {
      edges: ["x/y:v"],
      after: async (c) => {
        code = await attempt(() => composeFrom(c, "x/y:v"));
        return outOk("child");
      },
    });
    try {
      await t.childRuns();
      assert.notEqual(code, "not run", "the child reached its step");
      assert.notEqual(code, "ok", "the call is refused");
      assert.equal(grandchildRan, false);
    } finally {
      await t.finish();
    }
  });
});

// Each form of write a child leaves for its commit, which its own buffers hold differently.
const BUFFERS: {
  name: string;
  query?: string;
  over?: () => Over;
  write: (o: Obj) => unknown;
}[] = [
  { name: "a set on its own object", write: (o) => o.set?.("n", text("2")) },
  { name: "a delete of its own object", write: (o) => o.delete?.() },
  {
    name: "an HTTP verb's held write to another object",
    query: "http=true",
    write: (o) => o.setAt?.("x/y", "n", text("2")),
  },
  {
    name: "a shared record",
    over: () => ({
      dataProperties: [
        { pattern: "a/b", name: "count", scope: "shared", acl: { write: ["public"] } },
      ],
    }),
    write: (o) => o.set?.("count", text("2")),
  },
];

describe("a child commits no held write once its composer has ended (#646)", () => {
  for (const b of BUFFERS) {
    for (const lives of [false, true]) {
      const name = lives
        ? `${b.name}: control, a child that finishes while its composer runs commits`
        : `${b.name}: nothing is committed after the composer ended`;
      it(name, async () => {
        const w = world(b.over?.() ?? {});
        await seed(w.inner, "/a/b", { members: { n: 1 } });
        await seed(w.inner, "/x/y", { members: { n: 1 } });
        let code = "not run";
        const t = await orphan(w, {
          ...(b.query ? { query: b.query } : {}),
          composerLives: lives,
          after: async (c) => {
            code = await attempt(() => b.write(objOf(c)));
            return outOk("child");
          },
        });
        try {
          w.spy.calls.length = 0;
          const answer = await t.childRuns();
          assert.notEqual(code, "not run", "the child reached its write");
          if (lives) {
            assert.deepEqual([code, answer], ["ok", "ok"]);
            assert.ok(w.puts() > 0, "the write landed");
            await t.endComposer();
          } else {
            assert.equal(w.puts(), 0, "no write reached the store");
          }
        } finally {
          await t.finish();
        }
      });
    }
  }

  it("a child whose result is still being judged when the composer ends commits nothing", async () => {
    let judging = false;
    const verdict = gate();
    const w = world({
      siteChecks: [
        {
          route: "a/b:v",
          skip: ["objects"],
          check: async () => {
            judging = true;
            await verdict.p;
            return true;
          },
        },
      ],
    });
    const composerEnd = gate();
    const ended = gate();
    const rootEnd = gate();
    let done: Promise<string> | undefined;
    // The result is JSON, or the site refuses it before the check is asked.
    await w.verb("a/b:v", async (c) => {
      await objOf(c).set?.("n", text("2"));
      return outOk('"child"');
    });
    await w.verb(
      "m/b:v",
      async (c) => {
        done = leave(c, "a/b:v");
        await composerEnd.p;
        return outOk("mid");
      },
      ["a/b:v"],
    );
    await w.verb(
      "r/a:v",
      async (c) => {
        await composeFrom(c, "m/b:v");
        ended.open();
        await rootEnd.p;
        return outOk("root");
      },
      ["m/b:v"],
    );
    w.spy.calls.length = 0;
    const res = w.post("r/a:v");
    try {
      await until(() => judging, "the child's result reached the check");
      composerEnd.open();
      await ended.p;
      await flush();
      verdict.open();
      await done;
      await flush();
      assert.equal(w.puts(), 0, "no write reached the store");
    } finally {
      verdict.open();
      composerEnd.open();
      rootEnd.open();
      await res;
    }
  });

  it("a child held in a site check's prepare when its composer ends never reaches its driver", async () => {
    let preparing = false;
    const hold = gate();
    const w = world({
      siteChecks: [
        {
          route: "a/b:v",
          prepare: async () => {
            preparing = true;
            await hold.p;
            return { accept: () => true };
          },
        },
      ],
    });
    const composerEnd = gate();
    const ended = gate();
    const rootEnd = gate();
    let ran = false;
    let done: Promise<string> | undefined;
    // Only a function that answers JSON can be prepared.
    await w.verb(
      "a/b:v",
      () => {
        ran = true;
        return outOk('"child"');
      },
      [],
      "produces=application%2Fjson",
      "function",
    );
    await w.verb(
      "m/b:v",
      async (c) => {
        done = leave(c, "a/b:v");
        await composerEnd.p;
        return outOk("mid");
      },
      ["a/b:v"],
    );
    await w.verb(
      "r/a:v",
      async (c) => {
        await composeFrom(c, "m/b:v");
        ended.open();
        await rootEnd.p;
        return outOk("root");
      },
      ["m/b:v"],
    );
    const res = w.post("r/a:v");
    try {
      await until(() => preparing, "the child's call reached the prepare");
      composerEnd.open();
      await ended.p;
      await flush();
      hold.open();
      assert.equal(await done, "timeout");
      assert.equal(ran, false, "the child's driver call");
    } finally {
      hold.open();
      composerEnd.open();
      rootEnd.open();
      await res;
    }
  });

  it("control: a commit that has started is not cut by the composer's end", async (t) => {
    const slow = slowStore(t);
    const w = world({
      objects: slow.objects,
      dataProperties: [
        { pattern: "a/b", name: "count", scope: "shared", acl: { write: ["public"] } },
      ],
    });
    await seed(w.inner, "/a/b", { members: { n: 1 } });
    const first = slow.queue("objects.putObject");
    const composerEnd = gate();
    const ended = gate();
    const rootEnd = gate();
    let done: Promise<string> | undefined;
    // The shared record is written first and the bound object second.
    await w.verb("a/b:v", async (c) => {
      await objOf(c).set?.("count", text("2"));
      await objOf(c).set?.("n", text("2"));
      return outOk("child");
    });
    await w.verb(
      "m/b:v",
      async (c) => {
        done = leave(c, "a/b:v");
        await composerEnd.p;
        return outOk("mid");
      },
      ["a/b:v"],
    );
    await w.verb(
      "r/a:v",
      async (c) => {
        await composeFrom(c, "m/b:v");
        ended.open();
        await rootEnd.p;
        return outOk("root");
      },
      ["m/b:v"],
    );
    slow.calls.length = 0;
    const res = w.post("r/a:v");
    try {
      await slow.reached("objects.putObject");
      composerEnd.open();
      await ended.p;
      await flush();
      await first.release();
      assert.equal(await done, "ok");
      assert.equal((await w.inner.getObject("/a/b"))?.members.n, "2", "the second write");
    } finally {
      composerEnd.open();
      rootEnd.open();
      await res;
    }
  });
});

describe("a native child's commit that has started is not cut by its composer's end (#646)", () => {
  it("control: both writes land", async (t) => {
    const slow = slowStore(t);
    const w = world({
      objects: slow.objects,
      dataProperties: [
        { pattern: "n/c", name: "count", scope: "shared", acl: { write: ["public"] } },
      ],
      nativeVerbs: [
        nativeAct(
          "n/c:v",
          // The shared record is written first and the bound object second.
          async (ctx: { objects: { set(n: string, v: unknown): Promise<unknown> } }) => {
            await ctx.objects.set("count", "2");
            await ctx.objects.set("n", "2");
            return new Uint8Array();
          },
        ),
      ],
    });
    await seed(w.inner, "/n/c", { members: { n: 1 } });
    const first = slow.queue("objects.putObject");
    const composerEnd = gate();
    const ended = gate();
    const rootEnd = gate();
    let done: Promise<string> | undefined;
    await w.verb(
      "m/b:v",
      async (c) => {
        done = leave(c, "n/c:v");
        await composerEnd.p;
        return outOk("mid");
      },
      ["n/c:v"],
    );
    await w.verb(
      "r/a:v",
      async (c) => {
        await composeFrom(c, "m/b:v");
        ended.open();
        await rootEnd.p;
        return outOk("root");
      },
      ["m/b:v"],
    );
    slow.calls.length = 0;
    const res = w.post("r/a:v");
    try {
      await slow.reached("objects.putObject");
      composerEnd.open();
      await ended.p;
      await flush();
      await first.release();
      assert.equal(await done, "ok");
      assert.equal((await w.inner.getObject("/n/c"))?.members.n, "2", "the second write");
    } finally {
      composerEnd.open();
      rootEnd.open();
      await res;
    }
  });
});

// The root composer: its driver call has settled, and its own commit is held, so the request is not over.
async function committingRoot(t: TestContext) {
  const slow = slowStore(t);
  const w = world({ objects: slow.objects });
  const started = gate();
  const release = gate();
  const seen: { child?: AbortSignal; root?: AbortSignal } = {};
  let done: Promise<string> | undefined;
  await w.verb("a/b:v", async (c) => {
    seen.child = signalOf(c);
    started.open();
    await release.p;
    await attempt(() => objOf(c).set?.("n", text("child")));
    return outOk("child");
  });
  await w.verb(
    "r/a:v",
    async (c) => {
      seen.root = signalOf(c);
      await objOf(c).set?.("n", text("root"));
      done = leave(c, "a/b:v");
      await started.p;
      return outOk("root");
    },
    ["a/b:v"],
  );
  const commit = slow.queue("objects.putObject");
  slow.calls.length = 0;
  const res = w.post("r/a:v");
  await slow.reached("objects.putObject");
  await flush();
  return { w, seen, release, commit, res, done: () => done };
}

describe("a root composer whose driver call settled ends its child before the request ends (#646)", () => {
  it("the child's signal aborts while the root is still committing", async (t) => {
    const x = await committingRoot(t);
    try {
      assert.equal(x.seen.child?.aborted, true);
    } finally {
      x.release.open();
      await x.commit.release();
      await x.res;
    }
  });

  it("control: the root's own signal stays the request's", async (t) => {
    const x = await committingRoot(t);
    try {
      assert.equal(x.seen.root?.aborted, false);
    } finally {
      x.release.open();
      await x.commit.release();
      assert.equal((await x.res).status, 200);
      assert.equal(x.seen.root?.aborted, true, "aborted once the request ended");
    }
  });

  it("the child commits nothing while the root is still committing", async (t) => {
    const x = await committingRoot(t);
    try {
      x.release.open();
      await x.done();
      await flush();
      assert.equal(await x.w.inner.getObject("/a/b"), undefined, "the child's object");
    } finally {
      x.release.open();
      await x.commit.release();
      assert.equal((await x.res).status, 200);
    }
  });
});

describe("a native child ends with its uploaded composer (#646)", () => {
  async function native(composes?: boolean) {
    const started = gate();
    const release = gate();
    const seen: { native?: AbortSignal; leaf?: AbortSignal; wrote?: string } = {};
    const w = world({
      nativeVerbs: [
        nativeAct(
          "n/c:v",
          async (ctx: {
            signal: AbortSignal;
            compose(route: string): Promise<Uint8Array>;
            objects: { set(n: string, v: unknown): Promise<unknown> };
          }) => {
            seen.native = ctx.signal;
            if (composes) await attempt(() => ctx.compose("x/y:v"));
            else {
              started.open();
              await release.p;
            }
            seen.wrote = await attempt(() => ctx.objects.set("n", "2"));
            return new Uint8Array();
          },
          composes ? { calls: [{ route: "x/y:v", kind: "action" }] } : {},
        ),
      ],
    });
    if (composes) {
      await w.verb("x/y:v", async (c) => {
        seen.leaf = signalOf(c);
        started.open();
        await release.p;
        return outOk("leaf");
      });
    }
    const ended = gate();
    const rootEnd = gate();
    let done: Promise<string> | undefined;
    await w.verb(
      "m/b:v",
      async (c) => {
        done = leave(c, "n/c:v");
        await started.p;
        return outOk("mid");
      },
      ["n/c:v"],
    );
    await w.verb(
      "r/a:v",
      async (c) => {
        await composeFrom(c, "m/b:v");
        ended.open();
        await rootEnd.p;
        return outOk("root");
      },
      ["m/b:v"],
    );
    w.spy.calls.length = 0;
    const res = w.post("r/a:v");
    await ended.p;
    await flush();
    return {
      w,
      seen,
      async childRuns() {
        release.open();
        await done;
        await flush();
      },
      async finish() {
        release.open();
        rootEnd.open();
        assert.equal((await res).status, 200);
      },
    };
  }

  it("its ctx.signal aborts", async () => {
    const t = await native();
    try {
      assert.equal(t.seen.native?.aborted, true);
    } finally {
      await t.finish();
    }
  });

  it("it commits nothing", async () => {
    const t = await native();
    try {
      await t.childRuns();
      await until(() => t.seen.wrote !== undefined, "the handler reached its write");
      await flush();
      assert.equal(t.w.puts(), 0);
    } finally {
      await t.finish();
    }
  });

  it("the uploaded verb it composed ends too", async () => {
    const t = await native(true);
    try {
      assert.equal(t.seen.leaf?.aborted, true);
    } finally {
      await t.finish();
    }
  });
});

describe("controls: what a child's end and the request's end do is unchanged (#646)", () => {
  it("a child that ends, well or badly, ends neither its composer nor a sibling", async () => {
    const w = world();
    const held = gate();
    const release = gate();
    let sibling: AbortSignal | undefined;
    await w.verb("x/ok:v", () => outOk("ok"));
    await w.verb("x/bad:v", () => outErr("invalid-input", "bad"));
    await w.verb("a/b:v", async (c) => {
      sibling = signalOf(c);
      held.open();
      await release.p;
      await objOf(c).set?.("n", text("2"));
      return outOk("sibling");
    });
    await w.verb(
      "r/a:v",
      async (c) => {
        const slowOne = leave(c, "a/b:v");
        await held.p;
        assert.equal(await leave(c, "x/ok:v"), "ok");
        assert.equal(await leave(c, "x/bad:v"), "invalid-input");
        await flush();
        assert.equal(sibling?.aborted, false, "the sibling");
        assert.equal(signalOf(c).aborted, false, "the composer");
        release.open();
        assert.equal(await slowOne, "ok");
        return outOk("root");
      },
      ["a/b:v", "x/ok:v", "x/bad:v"],
    );
    assert.equal((await w.post("r/a:v")).status, 200);
    assert.equal((await w.inner.getObject("/a/b"))?.members.n, "2");
  });

  it("children that ended leave no listener on the request's signal", async () => {
    const w = world();
    const counts: number[] = [];
    await w.verb("a/b:v", () => outOk("child"));
    await w.verb(
      "r/a:v",
      async (c) => {
        const signal = signalOf(c);
        counts.push(getEventListeners(signal, "abort").length);
        // The most one frame may compose.
        for (let i = 0; i < 16; i++) {
          await composeFrom(c, "a/b:v");
          counts.push(getEventListeners(signal, "abort").length);
        }
        return outOk("root");
      },
      ["a/b:v"],
    );
    assert.equal((await w.post("r/a:v")).status, 200);
    assert.equal(counts.length, 17);
    assert.deepEqual(new Set(counts), new Set([counts[0]]), `listener counts ${counts}`);
  });

  it("the request deadline still aborts a running child's signal", async (t) => {
    const k = clock(t);
    const w = world({ requestTimeoutMs: MS });
    const started = gate();
    const release = gate();
    let child: AbortSignal | undefined;
    await w.verb("a/b:v", async (c) => {
      child = signalOf(c);
      started.open();
      await release.p;
      return outOk("child");
    });
    await w.verb(
      "r/a:v",
      async (c) => {
        await composeFrom(c, "a/b:v");
        return outOk("root");
      },
      ["a/b:v"],
    );
    const res = w.post("r/a:v");
    await started.p;
    assert.equal(child?.aborted, false);
    await k.advance(MS);
    assert.equal(child?.aborted, true);
    release.open();
    await res;
  });
});

describe("a child Deadline (#646)", () => {
  it("is born aborted under an ended parent, with the parent's reason", () => {
    const { dl, done } = startDeadline(MS);
    const mid = dl.child().dl;
    mid.endComposed();
    const late = mid.child().dl;
    assert.equal(late.signal.aborted, true, "born after the composer ended");
    assert.equal(late.expired(), true);
    assert.equal(mid.signal.aborted, false);
    done();
    assert.equal(mid.child().dl.signal.reason, dl.signal.reason, "born after the request ended");
  });

  it("carries the parent's reason down the chain, at the same time limit", () => {
    const { dl, done } = startDeadline(MS);
    const a = dl.child().dl;
    const b = a.child().dl;
    assert.equal(b.at, dl.at);
    done();
    assert.equal(a.signal.reason, dl.signal.reason);
    assert.equal(b.signal.reason, dl.signal.reason);
  });

  it("once its call is over is aborted by the request's end, not by its composer's", () => {
    const { dl, done } = startDeadline(MS);
    const link = dl.child();
    link.done();
    dl.endComposed();
    assert.equal(link.dl.signal.aborted, false, "the composer's end");
    done();
    assert.equal(link.dl.signal.reason, dl.signal.reason, "the request's end");
  });

  it("once its call is over is aborted by the request's deadline", async (t) => {
    const k = clock(t);
    const { dl, done } = startDeadline(MS);
    const link = dl.child();
    link.done();
    await k.advance(MS);
    assert.equal(link.dl.signal.aborted, true);
    done();
  });

  it("is aborted only by the request's end once its commit started", () => {
    const { dl, done } = startDeadline(MS);
    const a = dl.child().dl;
    const b = a.child().dl;
    b.committing();
    a.endComposed();
    dl.endComposed();
    assert.equal(a.signal.aborted, true);
    assert.equal(b.signal.aborted, false, "neither composer in the chain");
    done();
    assert.equal(b.signal.reason, dl.signal.reason);
  });
});

describe("a composed child's build wait and listeners (#646)", () => {
  it("its wait for a build ends with its composer, and the build is not aborted", async () => {
    const wasm = fakeWasm();
    const steer = steerStore();
    const w = world({ artifacts: (i) => steer.wrap(i) }, { wasmVerbs: wasm });
    const res = await deploy(w, "w/c:v", {
      as: "alice",
      kind: "action",
      ct: WASM,
      src: COMPONENT,
    });
    assert.equal(res.status, 201, await res.clone().text());
    steer.mode = "miss";
    const build = gate();
    wasm.next = async () => {
      await build.p;
      return envelope();
    };
    const compiled = wasm.compiles.length;
    let done: Promise<string> | undefined;
    let over = false;
    const rootEnd = gate();
    await w.verb(
      "m/b:v",
      async (c) => {
        done = leave(c, "w/c:v").finally(() => {
          over = true;
        });
        await until(() => wasm.compiles.length > compiled, "the build started");
        return outOk("mid");
      },
      ["w/c:v"],
      // Walls far past the wait below, so only the composer's end can stop the child waiting.
      "wall_ms=20000",
    );
    await w.verb(
      "r/a:v",
      async (c) => {
        await composeFrom(c, "m/b:v");
        await rootEnd.p;
        return outOk("root");
      },
      ["m/b:v"],
      "wall_ms=20000",
    );
    const root = w.post("r/a:v");
    try {
      await until(() => over, "the child stopped waiting");
      assert.equal(await done, "timeout");
      assert.equal(wasm.invokes.length, 0, "the child never ran");
      assert.equal(wasm.compileSignals.at(-1)?.aborted ?? false, false, "the build goes on");
    } finally {
      build.open();
      rootEnd.open();
      await root;
    }
  });

  it("many children at once leave no listener behind", async () => {
    const MANY = 16; // the most one frame may compose
    const held = gate();
    let running = 0;
    const counts: number[] = [];
    let native: AbortSignal | undefined;
    const w = world({
      // Past the default share of one caller.
      admission: false,
      nativeVerbs: [
        nativeAct(
          "n/c:v",
          async (ctx: { signal: AbortSignal; compose(route: string): Promise<Uint8Array> }) => {
            native = ctx.signal;
            await Promise.all(Array.from({ length: MANY }, () => ctx.compose("x/y:v")));
            return new Uint8Array();
          },
          { calls: [{ route: "x/y:v", kind: "action" }] },
        ),
      ],
    });
    await w.verb("x/y:v", () => outOk("leaf"));
    await w.verb("a/b:v", async () => {
      running++;
      await held.p;
      return outOk("child");
    });
    await w.verb(
      "r/a:v",
      async (c) => {
        const signal = signalOf(c);
        counts.push(getEventListeners(signal, "abort").length);
        const all = Array.from({ length: MANY }, () => leave(c, "a/b:v"));
        await until(() => running === MANY, "every child is running");
        held.open();
        assert.deepEqual(new Set(await Promise.all(all)), new Set(["ok"]));
        counts.push(getEventListeners(signal, "abort").length);
        return outOk("root");
      },
      ["a/b:v"],
    );
    for (const route of ["r/a:v", "n/c:v"]) {
      const res = await w.post(route);
      assert.equal(res.status, 200, `${route}: ${await res.clone().text()}`);
    }
    await flush();
    assert.equal(counts[1], counts[0], `listener counts ${counts}`);
    assert.equal(native && getEventListeners(native, "abort").length, 0);
  });
});

// A child that has answered may have left a store call in flight, which the request's end still has to stop (#657).
describe("an answered child's imports end with the request (#646)", () => {
  // r/a composes a/b, which starts `step`, does not wait for it, and answers `outcome` once `reached` resolves.
  async function answered(
    w: World,
    step: (o: Obj) => unknown,
    reached: () => Promise<unknown>,
    outcome = outOk("child"),
  ): Promise<{ settled: () => string }> {
    let settled = "pending";
    await w.verb("a/b:v", async (c) => {
      void attempt(() => step(objOf(c))).then((code) => {
        settled = code;
      });
      await reached();
      return outcome;
    });
    await w.verb(
      "r/a:v",
      async (c) => {
        await leave(c, "a/b:v");
        return outOk("root");
      },
      ["a/b:v"],
    );
    assert.equal((await w.post("r/a:v")).status, 200);
    await flush(4);
    return { settled: () => settled };
  }

  it("an orphan read settles `timeout`, its signal aborted", async (t) => {
    const slow = slowStore(t);
    const w = world({ objects: slow.objects });
    await seed(w.inner, "/x/y", { members: { n: 1 } });
    slow.calls.length = 0;
    slow.hold("objects.getObject");
    const x = await answered(
      w,
      (o) => o.getAt?.("x/y", "n"),
      () => slow.reached("objects.getObject", 1),
    );
    const reads = slow.calls.filter((c) => c.method === "getObject");
    assert.deepEqual(
      reads.map((c) => c.signal?.aborted),
      [true],
    );
    assert.equal(x.settled(), "timeout");
  });

  // Only a child that succeeds commits, and its commit alone hands it over to the request's end.
  for (const [how, outcome] of [
    ["succeeded", outOk("child")],
    ["failed", outErr("invalid-input", "bad")],
  ] as const) {
    it(`an orphan write of a child that ${how}, released after the answer, makes no further store call`, async (t) => {
      const slow = slowStore(t);
      const w = world({ objects: slow.objects });
      await seed(w.inner, "/x/y", { members: { n: 1 } });
      const held = slow.queue("objects.getAccess");
      slow.calls.length = 0;
      const x = await answered(
        w,
        (o) => o.setAt?.("x/y", "n", text("2")),
        () => slow.reached("objects.getAccess"),
        outcome,
      );
      const before = slow.calls.length;
      await held.release();
      await flush(6);
      assert.equal(slow.calls.length, before, "no further store call");
      assert.equal((await w.inner.getObject("/x/y"))?.members.n, 1, "nothing stored");
      assert.equal(x.settled(), "timeout");
    });
  }
});

// The composer's driver may learn of its end before its driver call settles (a frame held until its compose import
// returned), so it gives the compose import a signal and the child ends with that too.

type Composes = { invoke(route: string, input: Uint8Array, call: object): Promise<unknown> };
const composeWith = (c: StubCall, route: string, signal: unknown) =>
  attempt(() =>
    (c.opts.imports as { compose: Composes }).compose.invoke(route, new Uint8Array(), {
      remainingMs: c.opts.deadlineMs,
      signal,
    }),
  );

// m/b gives `signal` to its compose of the child and keeps running until the child ended.
async function given(
  w: World,
  o: {
    signal: AbortSignal | unknown;
    edges?: string[];
    query?: string;
    after?: Program;
  },
) {
  const started = gate();
  const release = gate();
  const rootEnd = gate();
  const seen: { signal?: AbortSignal; composer?: AbortSignal } = {};
  let done: Promise<string> | undefined;
  await w.verb(
    "a/b:v",
    async (c) => {
      seen.signal = signalOf(c);
      started.open();
      await release.p;
      return o.after ? o.after(c) : outOk("child");
    },
    o.edges,
    o.query,
  );
  await w.verb(
    "m/b:v",
    async (c) => {
      seen.composer = signalOf(c);
      done = composeWith(c, "a/b:v", o.signal);
      await done;
      return outOk("mid");
    },
    ["a/b:v"],
  );
  await w.verb(
    "r/a:v",
    async (c) => {
      await attempt(() => composeFrom(c, "m/b:v"));
      await rootEnd.p;
      return outOk("root");
    },
    ["m/b:v"],
  );
  w.spy.calls.length = 0;
  const res = w.post("r/a:v");
  // A child that was born ended may never reach its driver.
  let ran = false;
  void started.p.then(() => {
    ran = true;
  });
  await until(() => ran || done !== undefined, "the child was composed");
  await flush();
  return {
    seen,
    async childRuns() {
      release.open();
      assert.ok(done, "the child was composed");
      const code = await done;
      await flush();
      return code;
    },
    async finish() {
      release.open();
      rootEnd.open();
      assert.equal((await res).status, 200);
    },
  };
}

describe("a child ends when the signal its compose import was given aborts (#646)", () => {
  it("its signal aborts, and its composer's does not", async () => {
    const w = world();
    const ac = new AbortController();
    const t = await given(w, { signal: ac.signal });
    try {
      assert.equal(t.seen.signal?.aborted, false);
      ac.abort();
      assert.equal(t.seen.signal?.aborted, true);
      assert.equal(t.seen.composer?.aborted, false);
    } finally {
      await t.finish();
    }
  });

  for (const b of BUFFERS) {
    it(`${b.name}: nothing is committed`, async () => {
      const w = world(b.over?.() ?? {});
      await seed(w.inner, "/a/b", { members: { n: 1 } });
      await seed(w.inner, "/x/y", { members: { n: 1 } });
      const ac = new AbortController();
      let code = "not run";
      const t = await given(w, {
        signal: ac.signal,
        ...(b.query ? { query: b.query } : {}),
        after: async (c) => {
          code = await attempt(() => b.write(objOf(c)));
          return outOk("child");
        },
      });
      try {
        ac.abort();
        w.spy.calls.length = 0;
        await t.childRuns();
        assert.notEqual(code, "not run", "the child reached its write");
        assert.equal(w.puts(), 0);
      } finally {
        await t.finish();
      }
    });
  }

  it("it starts no further store call and no composed call", async () => {
    const w = world();
    await seed(w.inner, "/x/y", { members: { n: 1 } });
    let grandchildRan = false;
    await w.verb("x/y:v", () => {
      grandchildRan = true;
      return outOk("leaf");
    });
    const ac = new AbortController();
    const codes: string[] = [];
    const t = await given(w, {
      signal: ac.signal,
      edges: ["x/y:v"],
      after: async (c) => {
        codes.push(await attempt(() => objOf(c).getAt?.("x/y", "n")));
        codes.push(await attempt(() => composeFrom(c, "x/y:v")));
        return outOk("child");
      },
    });
    try {
      ac.abort();
      w.spy.calls.length = 0;
      await t.childRuns();
      assert.equal(codes.length, 2, "the child reached its steps");
      assert.ok(!codes.includes("ok"), `both are refused: ${codes}`);
      assert.equal(grandchildRan, false);
      assert.deepEqual(w.spy.calls, []);
    } finally {
      await t.finish();
    }
  });

  it("a signal already aborted at the call ends the child from the start", async () => {
    const w = world();
    await seed(w.inner, "/a/b", { members: { n: 1 } });
    const t = await given(w, {
      signal: AbortSignal.abort(),
      after: async (c) => {
        await attempt(() => objOf(c).set?.("n", text("2")));
        return outOk("child");
      },
    });
    try {
      const code = await t.childRuns();
      assert.notEqual(code, "ok");
      assert.equal(w.puts(), 0);
    } finally {
      await t.finish();
    }
  });

  it("a native child's ctx.signal aborts and it commits nothing", async () => {
    const started = gate();
    const release = gate();
    let signal: AbortSignal | undefined;
    const w = world({
      nativeVerbs: [
        nativeAct(
          "n/c:v",
          async (ctx: {
            signal: AbortSignal;
            objects: { set(n: string, v: unknown): Promise<unknown> };
          }) => {
            signal = ctx.signal;
            await ctx.objects.set("n", "2");
            started.open();
            await release.p;
            return new Uint8Array();
          },
        ),
      ],
    });
    await seed(w.inner, "/n/c", { members: { n: 1 } });
    const ac = new AbortController();
    let done: Promise<string> | undefined;
    await w.verb(
      "m/b:v",
      async (c) => {
        done = composeWith(c, "n/c:v", ac.signal);
        await done;
        return outOk("mid");
      },
      ["n/c:v"],
    );
    w.spy.calls.length = 0;
    const res = w.post("m/b:v");
    await started.p;
    try {
      ac.abort();
      assert.equal(signal?.aborted, true);
      release.open();
      await done;
      await flush();
      assert.equal(w.puts(), 0);
    } finally {
      release.open();
      await res;
    }
  });

  it("a native child's context is revoked before its signal aborts", async () => {
    const started = gate();
    const lines: string[] = [];
    let refused: Promise<unknown> | undefined;
    const w = world({
      log: (e) => lines.push(e.line),
      nativeVerbs: [
        nativeAct(
          "n/c:v",
          async (ctx: {
            signal: AbortSignal;
            log(line: string): void;
            objects: { get(n: string): Promise<unknown> };
          }) => {
            ctx.log("before");
            const over = new Promise<void>((res) =>
              ctx.signal.addEventListener("abort", () => {
                ctx.log("in the listener");
                refused = ctx.objects.get("n").then(
                  () => "resolved",
                  (e: { code?: string; message?: string }) => [e.code, e.message],
                );
                res();
              }),
            );
            started.open();
            await over;
            return new Uint8Array();
          },
        ),
      ],
    });
    await seed(w.inner, "/n/c", { members: { n: 1 } });
    const ac = new AbortController();
    await w.verb(
      "m/b:v",
      async (c) => {
        await composeWith(c, "n/c:v", ac.signal);
        return outOk("mid");
      },
      ["n/c:v"],
    );
    const res = w.post("m/b:v");
    await started.p;
    ac.abort();
    await res;
    assert.deepEqual(await refused, ["timeout", fixed("REVOKED")]);
    assert.deepEqual(lines, ["before"]);
  });

  for (const [name, value] of [
    ["null", null],
    ["a string", "abort"],
    ["an object that says it is aborted", { aborted: true }],
    ["an aborted look-alike with listeners", { aborted: true, addEventListener() {} }],
  ] as const) {
    it(`control: ${name} in place of a signal is ignored`, async () => {
      const w = world();
      await seed(w.inner, "/a/b", { members: { n: 1 } });
      const t = await given(w, {
        signal: value,
        after: async (c) => {
          await objOf(c).set?.("n", text("2"));
          return outOk("child");
        },
      });
      try {
        assert.equal(t.seen.signal?.aborted, false);
        assert.equal(await t.childRuns(), "ok");
        assert.equal((await w.inner.getObject("/a/b"))?.members.n, "2");
      } finally {
        await t.finish();
      }
    });
  }

  it("control: no listener is left on the signal after the child calls", async () => {
    const w = world();
    const ac = new AbortController();
    await w.verb("a/b:v", () => outOk("child"));
    await w.verb(
      "m/b:v",
      async (c) => {
        for (let i = 0; i < 8; i++) assert.equal(await composeWith(c, "a/b:v", ac.signal), "ok");
        assert.equal(getEventListeners(ac.signal, "abort").length, 0);
        return outOk("mid");
      },
      ["a/b:v"],
    );
    assert.equal((await w.post("m/b:v")).status, 200);
  });

  it("control: a commit that has started is not cut by the signal", async (t) => {
    const slow = slowStore(t);
    const w = world({
      objects: slow.objects,
      dataProperties: [
        { pattern: "a/b", name: "count", scope: "shared", acl: { write: ["public"] } },
      ],
    });
    await seed(w.inner, "/a/b", { members: { n: 1 } });
    const first = slow.queue("objects.putObject");
    const ac = new AbortController();
    let done: Promise<string> | undefined;
    await w.verb("a/b:v", async (c) => {
      await objOf(c).set?.("count", text("2"));
      await objOf(c).set?.("n", text("2"));
      return outOk("child");
    });
    await w.verb(
      "m/b:v",
      async (c) => {
        done = composeWith(c, "a/b:v", ac.signal);
        await done;
        return outOk("mid");
      },
      ["a/b:v"],
    );
    slow.calls.length = 0;
    const res = w.post("m/b:v");
    try {
      await slow.reached("objects.putObject");
      ac.abort();
      await flush();
      await first.release();
      assert.equal(await done, "ok");
      assert.equal((await w.inner.getObject("/a/b"))?.members.n, "2", "the second write");
    } finally {
      await res;
    }
  });
});

// The composer runs on the pool's scheduler (fake executor and fake time) and its child on a second driver, which the
// scheduler's own end of the composer's descendants cannot reach.
async function lostComposer(second: "a component" | "a native verb") {
  const started = gate();
  const release = gate();
  const seen: { child?: AbortSignal; answered: boolean } = { answered: false };
  const write = (objects: unknown) =>
    (objects as { set(n: string, v: unknown): unknown }).set(
      "n",
      second === "a component" ? text("2") : "2",
    );
  const wasm = fakeWasm();
  wasm.run = async (input, opts) => {
    const o = opts as unknown as { signal: AbortSignal; imports: { object: unknown } };
    seen.child = o.signal;
    await write(o.imports.object);
    started.open();
    await release.p;
    return { ok: true, value: input } as RunOutcome;
  };
  const w = world(
    {
      nativeVerbs: [
        nativeAct("n/c:v", async (ctx: { signal: AbortSignal; objects: unknown }) => {
          seen.child = ctx.signal;
          await write(ctx.objects);
          started.open();
          await release.p;
          return new Uint8Array();
        }),
      ],
    },
    { wasmVerbs: wasm },
  );
  const child = second === "a component" ? "w/c:v" : "n/c:v";
  if (second === "a component") {
    const res = await deploy(w, child, { as: "alice", kind: "action", ct: WASM, src: COMPONENT });
    assert.equal(res.status, 201, await res.clone().text());
  }
  await seed(w.inner, `/${child.slice(0, 3)}`, { members: { n: 1 } });

  const time = new FakeClock();
  const factory = fakeFactory();
  const pool = await makeSched({ size: 1, maxWorkers: 1, factory, clock: time });
  await w.verb(
    "m/b:v",
    (c) =>
      pool.s.submit({
        kind: "run",
        source: "m",
        input: new Uint8Array(),
        imports: c.opts.imports,
        ...(c.opts as object),
      } as never) as Promise<StubOutcome>,
    [child],
  );
  await w.verb(
    "r/a:v",
    async (c) => {
      await attempt(() => composeFrom(c, "m/b:v"));
      seen.answered = true;
      return outOk("root");
    },
    ["m/b:v"],
  );
  w.spy.calls.length = 0;
  const res = w.post("r/a:v");
  await until(() => factory.execs.length === 1, "the composer is on an executor");
  const exec = factory.execs[0];
  assert.ok(exec);
  exec.post({
    t: "bridge",
    id: 1,
    iface: "compose",
    fn: "invoke",
    args: [child, new Uint8Array()],
  });
  await started.p;
  return {
    w,
    seen,
    exec,
    time,
    async finish() {
      release.open();
      assert.equal((await res).status, 200);
      await finishSched(pool, time);
    },
    release: () => release.open(),
  };
}

describe("a composer lost on the pool ends its child on a second driver (#646)", () => {
  for (const second of ["a component", "a native verb"] as const) {
    for (const [how, lose] of [
      ["its executor is lost", (t: Awaited<ReturnType<typeof lostComposer>>) => t.exec.crash()],
      ["its timer fires", (t: Awaited<ReturnType<typeof lostComposer>>) => t.time.advance(120_000)],
    ] as const) {
      it(`${second}, ${how}: the child ends at once and commits nothing`, async () => {
        const t = await lostComposer(second);
        try {
          await lose(t);
          await flush();
          assert.equal(t.seen.child?.aborted, true, "the child's signal");
          // A native child answers at its signal, as at its own time limit, so its import has returned already.
          if (second === "a component")
            assert.equal(t.seen.answered, false, "the composer's outcome waits for its import");
          t.release();
          await until(() => t.seen.answered, "the composer's outcome");
          await flush();
          assert.equal(t.w.puts(), 0);
        } finally {
          await t.finish();
        }
      });
    }

    it(`control: ${second} under a composer that lives commits`, async () => {
      const t = await lostComposer(second);
      try {
        t.release();
        await until(() => t.exec.replies.length === 1, "the import's reply");
        t.exec.done();
        await until(() => t.seen.answered, "the composer's outcome");
        assert.ok(t.w.puts() > 0);
      } finally {
        await t.finish();
      }
    });
  }
});
