// ADR 0040 section 7: a native verb in a composition tree. Uploaded verbs are stub programs (compose.helpers.ts), native ones
// are real handlers, and each case names who composes whom. Hanging handlers are bounded by short walls and released at the
// end of the test.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type CRig,
  calls as callsQ,
  prog,
  act as upAct,
  actPublic as upActPublic,
} from "./compose.helpers.ts";
import { until as untilBase } from "./deadline.helpers.ts";
import { outOk } from "./helpers.ts";
import {
  act,
  type Ctx,
  capCheck,
  enc,
  fixed,
  flush,
  fn,
  gate,
  MAY_HAVE_WRITTEN,
  modal,
  text,
  verbProblem,
  withClause,
} from "./native.helpers.ts";
import { crig, sleep } from "./nativeCompose.helpers.ts";
import { assertAdmitted, assertWithheld, SCRIPT_TEXT, thrown } from "./withheld.helpers.ts";

const until = (cond: () => boolean, what: string) => untilBase(cond, what, 5000);
const post = (r: CRig, route: string, o: { as?: string | null; body?: string } = {}) =>
  r.call("POST", `/${route}`, {
    ...(o.as === null ? {} : { as: o.as ?? "alice" }),
    body: o.body ?? "x",
  });
const get = (r: CRig, route: string) => r.call("GET", `/${route}`, { as: "alice" });
const body = async (res: Response) => await res.clone().text();
const act1 = (
  route: string,
  h: unknown,
  edges: [string, "action" | "function"][] = [],
  over = {},
) =>
  act(route, h, {
    calls: edges.map(([r, kind]) => ({ route: r, kind })),
    ...over,
  });

describe("an uploaded verb composes a native verb", () => {
  it("runs as the root's principal with the parent's input, and its output reaches the parent", async () => {
    const seen: { sub: string | null; input: string }[] = [];
    const r = crig([
      fn("feed:candidates", (c: Ctx) => {
        seen.push({ sub: c.principal.sub, input: text(c.input) });
        return enc("cands");
      }),
    ]);
    await upAct(r, "p:v", [["call", "feed:candidates", { input: "hello" }]], ["feed:candidates"]);
    const res = await post(r, "p:v");
    assert.equal(res.status, 200, await body(res));
    assert.equal(await res.text(), "cands");
    assert.deepEqual(seen, [{ sub: "alice", input: "hello" }]);
  });

  it("without the edge: 403 not-declared, and the handler is not called", async () => {
    let called = 0;
    const r = crig([
      fn("feed:candidates", () => {
        called++;
        return enc("cands");
      }),
    ]);
    await upAct(r, "p:v", [["call", "feed:candidates"]], []);
    await verbProblem(await post(r, "p:v"), 403, "not-declared");
    assert.equal(called, 0);
  });

  it("a caller the child's policy refuses gets the refusal, and the handler is not called (execute for the tree's principal)", async () => {
    let called = 0;
    const r = crig([
      fn(
        "feed:candidates",
        () => {
          called++;
          return enc("cands");
        },
        { policy: { execute: ["role:staff"] } },
      ),
    ]);
    await upAct(r, "p:v", [["call", "feed:candidates"]], ["feed:candidates"]);
    const res = await post(r, "p:v");
    assert.equal(res.status, 403, await body(res));
    assert.equal(called, 0, "an attacker-chosen parent cannot run a verb its caller may not");
  });
});

describe("a native verb composes", () => {
  it("a function edge to a route that resolves to an action: 403 forbidden-side-effect, and the child does not run", async () => {
    const r = crig([
      fn("n:f", (c: Ctx) => c.compose("up:a"), { calls: [{ route: "up:a", kind: "function" }] }),
    ]);
    await upAct(r, "up:a", [["out", "x"]]);
    r.stub.calls.length = 0;
    await verbProblem(await get(r, "n:f"), 403, "forbidden-side-effect", ":f");
    assert.equal(r.stub.calls.length, 0, "the child did not run");
  });

  it("an action over an action edge runs the uploaded action; over a function edge the same target is 403", async () => {
    const r = crig([
      act1("n:a", (c: Ctx) => c.compose("up:a"), [["up:a", "action"]]),
      act1("n:b", (c: Ctx) => c.compose("up:a"), [["up:a", "function"]]),
    ]);
    await upAct(r, "up:a", [["out", "child"]]);
    const ok = await post(r, "n:a");
    assert.equal(ok.status, 200, await body(ok));
    assert.equal(await ok.text(), "child");
    r.stub.calls.length = 0;
    await verbProblem(await post(r, "n:b"), 403, "forbidden-side-effect", ":b");
    assert.equal(r.stub.calls.length, 0);
  });

  it("an uploaded function's edge is not needed to be composed by a native function: native functions compose native functions", async () => {
    const r = crig([
      fn("n:f", (c: Ctx) => c.compose("m:f"), { calls: [{ route: "m:f", kind: "function" }] }),
      fn("m:f", () => enc("inner")),
    ]);
    const res = await get(r, "n:f");
    assert.equal(res.status, 200, await body(res));
    assert.equal(await res.text(), "inner");
    assert.equal(r.stub.calls.length, 0, "both ran on the main thread");
  });

  it("a call with no edge is 403 not-declared before any store read", async () => {
    let called = 0;
    const r = crig([
      act("n:a", (c: Ctx) => c.compose("m:a"), {}),
      act("m:a", () => {
        called++;
        return enc("x");
      }),
    ]);
    const before = r.verbs.calls.length;
    await verbProblem(await post(r, "n:a"), 403, "not-declared", ":a");
    assert.equal(called, 0);
    assert.ok(r.verbs.calls.length - before <= 4, "no store read for the refused route's record");
  });
});

describe("cycles, depth and fan-out", () => {
  it("a native verb that composes itself is 508 composition-cycle", async () => {
    const r = crig([act1("c:v", (c: Ctx) => c.compose("c:v"), [["c:v", "action"]])]);
    await verbProblem(await post(r, "c:v"), 508, "composition-cycle", ":v");
  });

  it("a chain of eight native frames runs and a chain of nine is 508", async () => {
    const chainOf = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        i === n - 1
          ? act(`k${i}:v`, () => enc("leaf"))
          : act1(`k${i}:v`, (c: Ctx) => c.compose(`k${i + 1}:v`), [[`k${i + 1}:v`, "action"]]),
      );
    const eight = crig(chainOf(8));
    const ok = await post(eight, "k0:v");
    assert.equal(ok.status, 200, await body(ok));
    assert.equal(await ok.text(), "leaf");
    await verbProblem(await post(crig(chainOf(9)), "k0:v"), 508, "composition-cycle");
  });

  it("seventeen ctx.compose calls made together: sixteen children run one after the other, and the seventeenth rejects 508", async () => {
    const r = crig([
      act1(
        "r:v",
        async (c: Ctx) => {
          const out = await Promise.all(
            Array.from({ length: 17 }, () =>
              c.compose("c:v").then(
                () => "ok",
                (e: { code?: string }) => e.code ?? "?",
              ),
            ),
          );
          return enc(JSON.stringify(out));
        },
        [["c:v", "action"]],
      ),
    ]);
    await upAct(r, "c:v", [["out", "child"]]);
    const events: string[] = [];
    const inner = r.stub.handler;
    r.stub.handler = async (c) => {
      if (c.source === prog(["out", "child"])) events.push("start");
      await sleep(3);
      const o = await inner(c);
      if (c.source === prog(["out", "child"])) events.push("end");
      return o;
    };
    const res = await post(r, "r:v");
    assert.equal(res.status, 200, await body(res));
    const out = JSON.parse(await res.text()) as string[];
    assert.equal(out.filter((x) => x === "ok").length, 16);
    assert.equal(out[16], "composition-cycle", "the seventeenth in call order is refused");
    assert.deepEqual(
      events,
      Array.from({ length: 16 }, () => ["start", "end"]).flat(),
      "each child's runner call started after the previous one settled",
    );
  });
});

describe("a native parent and its child's lifetime", () => {
  it("returning bytes without awaiting ctx.compose: the frame answers only after the child has", async () => {
    let childEnded = false;
    const r = crig([
      act1(
        "p:v",
        (c: Ctx) => {
          void c.compose("c:v").catch(() => undefined);
          return enc("parent");
        },
        [["c:v", "action"]],
      ),
    ]);
    await upAct(r, "c:v", [["out", "child"]]);
    const inner = r.stub.handler;
    r.stub.handler = async (c) => {
      await sleep(60);
      childEnded = true;
      return inner(c);
    };
    const res = await post(r, "p:v");
    assert.equal(res.status, 200, await body(res));
    assert.ok(childEnded, "the child had answered when the parent's answer was sent");
  });

  it("returning bytes without awaiting a ctx.compose that is refused: the parent's answer is that refusal", async () => {
    const r = crig([
      act1(
        "p:v",
        (c: Ctx) => {
          void c.compose("zz:v").catch(() => undefined); // no edge
          return enc("parent");
        },
        [],
      ),
    ]);
    await verbProblem(await post(r, "p:v"), 403, "not-declared", ":v");
  });

  it("a native child that hangs: the parent sees 504 timeout at the child's limit and can still return its own bytes", async () => {
    const g = gate();
    const seen: string[] = [];
    const r = crig([
      act1(
        "p:v",
        async (c: Ctx) => {
          const t0 = Date.now();
          await c
            .compose("h:v")
            .catch((e: { code?: string }) => seen.push(String(e.code), String(Date.now() - t0)));
          return enc("parent-ok");
        },
        [["h:v", "action"]],
      ),
      act("h:v", () => g.p.then(() => enc("late")), { wallMs: 200 }),
    ]);
    try {
      const res = await post(r, "p:v");
      assert.equal(res.status, 200, await body(res));
      assert.equal(await res.text(), "parent-ok");
      assert.equal(seen[0], "timeout");
      assert.ok(
        Number(seen[1]) >= 190 && Number(seen[1]) < 1500,
        `at the child's limit, not later (${seen[1]} ms)`,
      );
    } finally {
      g.open();
    }
  });

  it("a child is given a deadline no later than the native frame's end", async () => {
    const r = crig([
      act1("p:v", (c: Ctx) => c.compose("c:v"), [["c:v", "action"]], { wallMs: 300 }),
    ]);
    await upAct(r, "c:v", [["out", "child"]]);
    const res = await post(r, "p:v");
    assert.equal(res.status, 200, await body(res));
    const d = r.stub.calls.at(-1)?.opts.deadlineMs ?? Number.POSITIVE_INFINITY;
    assert.ok(
      d > 0 && d <= 300,
      `the child's deadline (${d} ms) is within the parent's 300 ms wall`,
    );
  });
});

describe("ctx.compose input that is not bytes (ADR 0040 section 7: a TypeError rejection, no child run)", () => {
  // The ADR names a TypeError rejection for a wrong-typed input, so that is the contract asserted, with no child run.
  const bad: [string, () => unknown][] = [
    ["a string", () => "hello"],
    ["a plain object", () => ({ length: 5, 0: 1 })],
    ["an array of numbers", () => [1, 2, 3]],
  ];
  for (const [name, make] of bad) {
    it(`${name} is rejected and the child does not run`, async () => {
      let ran = 0;
      const seen: string[] = [];
      const r = crig([
        act1(
          "p:v",
          async (c: Ctx) => {
            await c.compose("c:v", make() as never).then(
              () => seen.push("resolved"),
              (e: unknown) =>
                seen.push(e instanceof TypeError ? "rejected" : "rejected-nontypeerror"),
            );
            return enc(seen.join());
          },
          [["c:v", "function"]],
        ),
        fn("c:v", () => {
          ran++;
          return enc("child");
        }),
      ]);
      const res = await post(r, "p:v");
      assert.equal(res.status, 200, await body(res));
      assert.equal(
        await res.text(),
        "rejected",
        "the call rejected with a TypeError, not sent as empty bytes",
      );
      assert.equal(ran, 0, "the child handler never ran");
    });
  }
});

describe("ctx.compose with a Uint8Array subclass (ADR 0040 section 2: valid input, measured by its real byte length)", () => {
  // A subclass whose length getter lies low must not slip under the 12 MiB cap: the existing size refusal applies.
  it("an over-cap subclass whose length lies is refused with the compose path's 413 and the child does not run", async () => {
    class Liar extends Uint8Array {
      override get length() {
        return 0;
      }
    }
    let ran = 0;
    const seen: string[] = [];
    const r = crig([
      act1(
        "p:v",
        async (c: Ctx) => {
          await c.compose("c:v", new Liar(12 * 1024 * 1024 + 1)).then(
            () => seen.push("resolved"),
            (e: { code?: string; message?: string }) =>
              seen.push(String(e.code), String(e.message)),
          );
          return enc(seen.join("|"));
        },
        [["c:v", "function"]],
      ),
      fn("c:v", () => {
        ran++;
        return enc("child");
      }),
    ]);
    const res = await post(r, "p:v");
    assert.equal(res.status, 200, await body(res));
    assert.equal(await res.text(), "payload-too-large|the composed call's input is too large");
    assert.equal(ran, 0, "the child handler never ran");
  });
});

describe("a child's 504 is held until its running ctx.compose call settles (section 7)", () => {
  const world = (childWall: number, nativeChild: (c: Ctx) => Promise<Uint8Array>) =>
    crig([act1("n:v", nativeChild, [["gc:v", "action"]], { wallMs: childWall })], {});

  it("an uploaded parent's compose call answers 504 only after the uploaded grandchild settled, not at the native child's end", async () => {
    const r = world(100, (c: Ctx) => c.compose("gc:v"));
    await upAct(r, "gc:v", [["out", "gc"]]);
    await upAct(r, "p:v", [["call", "n:v", { mode: "catch" }]], ["n:v"]);
    const t = { start: 0, gcSettled: 0, rootDone: 0 };
    const inner = r.stub.handler;
    r.stub.handler = async (c) => {
      if (c.source === prog(["out", "gc"])) {
        // A driver that settles its call 50 ms after the deadline the core gave it.
        t.start ||= Date.now();
        await sleep(c.opts.deadlineMs + 50);
        t.gcSettled = Date.now();
        return outOk("late");
      }
      const o = await inner(c);
      t.rootDone = Date.now();
      return o;
    };
    const res = await post(r, "p:v");
    assert.equal(res.status, 200, await body(res));
    assert.equal(await res.text(), "caught:timeout");
    assert.ok(
      t.gcSettled > 0 && t.rootDone >= t.gcSettled,
      "the parent resumed after the grandchild settled",
    );
  });

  it("a running ctx.objects.get that the store never answers does not hold it: the parent is answered 504 at the child's end", async () => {
    let armed = false;
    const r = crig(
      [
        act1(
          "n:v",
          async (c: Ctx) => {
            armed = true;
            return enc(String(await c.objects.getAt("x/y", "n")));
          },
          [],
          { wallMs: 100 },
        ),
      ],
      {
        objectBinding: "implicit",
        noAnchors: true,
        objects: (i) => ({
          ...i,
          getObject: (p: string) =>
            armed && p === "/x/y" ? new Promise(() => undefined) : i.getObject(p),
        }),
      },
    );
    await r.inner.putObject?.(
      "/x/y",
      { owner: "alice", members: { n: 1 }, policy: { read: ["public"] } } as never,
      null,
    );
    await r.inner.putObject?.(
      "/n",
      { owner: "alice", members: {}, policy: { read: ["public"] } } as never,
      null,
    );
    await upAct(r, "p:v", [["call", "n:v", { mode: "catch" }]], ["n:v"]);
    const t0 = Date.now();
    const res = await post(r, "p:v");
    assert.equal(res.status, 200, await body(res));
    assert.equal(await res.text(), "caught:timeout");
    assert.ok(
      Date.now() - t0 < 1500,
      "answered near the child's end, not held on the objects call",
    );
  });
});

describe("a native child at its cap (section 5, section 7)", () => {
  it("its parent sees 503 unavailable with NATIVE_FULL alone; a root that passes it up gives NATIVE_FULL with MAY_HAVE_WRITTEN and no Retry-After, and the refused child gives nothing back", async () => {
    const m = modal();
    let seen: [unknown, unknown] | undefined;
    const r = crig([
      act("c:v", m.handler, { maxConcurrent: 1, wallMs: 3000 }),
      act1(
        "p:v",
        async (c: Ctx) => {
          try {
            return await c.compose("c:v", enc("ok"));
          } catch (e) {
            const x = e as { code?: string; message?: string };
            seen = [x.code, x.message];
            throw e;
          }
        },
        [["c:v", "action"]],
      ),
    ]);
    const held = post(r, "c:v", { body: "hang" });
    await until(() => m.entered === 1, "the child's one place taken");
    const res = await post(r, "p:v");
    const b = await verbProblem(res, 503, "unavailable", ":v");
    assert.deepEqual(seen, ["unavailable", fixed("NATIVE_FULL")]);
    assert.equal(b.detail, withClause(fixed("NATIVE_FULL"), MAY_HAVE_WRITTEN));
    assert.equal(res.headers.get("retry-after"), null);
    m.gate.open();
    await (await held).arrayBuffer();
    await until(() => m.settled === m.entered, "the hanger settled");
    await flush();
    await capCheck(r, m, "c:v", 1);
  });

  it("a child whose handler hangs past its 504 and then rejects gives its place back once it has rejected", async () => {
    const m = modal();
    const r = crig([
      act("c:v", m.handler, { maxConcurrent: 1, wallMs: 100 }),
      act1(
        "p:v",
        async (c: Ctx) => {
          await c.compose("c:v", enc("hang-throw")).catch(() => undefined);
          return enc("parent-ok");
        },
        [["c:v", "action"]],
      ),
    ]);
    const res = await post(r, "p:v");
    assert.equal(res.status, 200, await body(res));
    m.gate.open();
    await until(() => m.settled === m.entered, "the child's handler rejected");
    await flush();
    await capCheck(r, m, "c:v", 1);
  });
});

describe("no composition: in process, and a driver that does not compose", () => {
  for (const [name, flags] of [
    ["in process (preempts: false)", { asyncImports: false, preempts: false }],
    [
      "a driver with preempts: true and composes: false",
      { asyncImports: true, preempts: true, composes: false },
    ],
  ] as const) {
    it(`${name}: a registration with calls constructs, every ctx.compose rejects 501, discovery shows the callGraph and no compose interface`, async () => {
      const seen: unknown[] = [];
      const r = crig(
        [
          act1(
            "n:a",
            async (c: Ctx) => {
              seen.push(
                await c.compose("m:f").then(
                  () => "ok",
                  (e: { code?: string }) => e.code,
                ),
              );
              return enc("done");
            },
            [["m:f", "function"]],
          ),
          fn("m:f", () => enc("x")),
        ],
        { flags },
      );
      assert.equal((await post(r, "n:a")).status, 200);
      assert.deepEqual(seen, ["unsupported-feature"], "the declared edge included");
      const doc = (await (
        await r.core.fetch(
          new Request("http://localhost/restact/.well-known/restact", {
            headers: { "x-as": "alice" },
          }),
          {},
          "/restact/.well-known/restact",
        )
      ).json()) as {
        verbs?: { route: string; verb: { callGraph?: unknown } }[];
        capabilities?: { interfaces?: string[] };
      };
      const e = doc.verbs?.find((v) => v.route === "n:a");
      assert.ok(e, "the native verb is listed");
      assert.deepEqual(e.verb.callGraph, [{ verb: "m:f", kind: "function" }]);
      assert.ok(!JSON.stringify(doc).includes("plugin/compose"), "interfaces list no compose");
    });
  }
});

describe("deploying an uploaded verb with an edge to a native verb", () => {
  it("an uploaded action's edge to a native function records kind function; an uploaded function's edge to a native action is 400 invalid-call-graph", async () => {
    const r = crig([fn("ns/f:v", () => enc("f")), act("ns/a:v", () => enc("a"))]);
    const dep = (route: string, kind: string, edge: string) =>
      r.call("POST", `/modules?verb=${encodeURIComponent(route)}&kind=${kind}&${callsQ(edge)}`, {
        as: "alice",
        body: "export default () => 1",
        headers: { "content-type": "text/javascript" },
      });
    const okRes = await dep("ns/up:act", "action", "ns/f:v");
    assert.equal(okRes.status, 201, await body(okRes));
    const rec = await r.innerVerbs.get?.("ns/up", "act");
    const graph = (rec as { declarations?: { callGraph?: unknown } } | undefined)?.declarations
      ?.callGraph;
    assert.deepEqual(graph, [{ verb: "ns/f:v", kind: "function" }]);
    const bad = await dep("ns/up2:fn", "function", "ns/a:v");
    assert.equal(bad.status, 400, await body(bad));
    assert.equal(
      ((await bad.json()) as { restact_code?: string }).restact_code,
      "invalid-call-graph",
    );
  });
});

describe("ctx.compose input whose byte view cannot be read (a rejection, never a synchronous throw)", () => {
  // Hostile views: a detached buffer and getters that lie or throw must still surface as a rejected promise.
  const hostile: [string, () => unknown][] = [
    [
      "a Uint8Array whose buffer was detached",
      () => {
        const u = new Uint8Array(8);
        structuredClone(u.buffer, { transfer: [u.buffer] });
        return u;
      },
    ],
    [
      "a subclass whose byteOffset getter lies",
      () => {
        class Liar extends Uint8Array {
          override get byteOffset() {
            return 1 << 30;
          }
        }
        return new Liar(8);
      },
    ],
    [
      "a subclass whose byteOffset getter throws",
      () => {
        class Boom extends Uint8Array {
          override get byteOffset(): number {
            throw new Error("boom");
          }
        }
        return new Boom(8);
      },
    ],
    [
      "a subclass whose buffer getter lies",
      () => {
        class Liar extends Uint8Array {
          override get buffer(): ArrayBuffer {
            return new ArrayBuffer(0);
          }
        }
        return new Liar(8);
      },
    ],
    [
      "an own byteOffset getter that throws a revoked Proxy",
      () => {
        // instanceof on a revoked proxy itself throws, so a catch that inspects the thrown value must not.
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        const u = new Uint8Array(8);
        Object.defineProperty(u, "byteOffset", {
          get() {
            throw proxy;
          },
        });
        return u;
      },
    ],
    [
      "a subclass whose buffer getter throws",
      () => {
        class Boom extends Uint8Array {
          override get buffer(): ArrayBuffer {
            throw new Error("boom");
          }
        }
        return new Boom(8);
      },
    ],
  ];
  for (const [name, make] of hostile) {
    it(`${name}: compose returns a rejected promise and the child does not run`, async () => {
      let ran = 0;
      const seen: string[] = [];
      const r = crig([
        act1(
          "p:v",
          async (c: Ctx) => {
            let p: unknown;
            try {
              p = c.compose("c:v", make() as never);
            } catch {
              seen.push("sync-throw");
              return enc(seen.join());
            }
            await (p as Promise<unknown>).then(
              () => seen.push("resolved"),
              (e: unknown) =>
                seen.push(e instanceof TypeError ? "rejected:TypeError" : "rejected:other"),
            );
            return enc(seen.join());
          },
          [["c:v", "function"]],
        ),
        fn("c:v", () => {
          ran++;
          return enc("child");
        }),
      ]);
      const res = await post(r, "p:v");
      assert.equal(res.status, 200, await body(res));
      assert.equal(
        await res.text(),
        "rejected:TypeError",
        "a TypeError rejection, not a synchronous throw",
      );
      assert.equal(ran, 0, "the child handler never ran");
    });
  }
});

describe("a native verb composes a script that throws (ADR 0045)", () => {
  it("the handler sees the fixed text; passed up, only who may replace the script is told its message", async () => {
    const seen: [unknown, unknown][] = [];
    const r = crig([
      act1(
        "p:v",
        async (c: Ctx) => {
          try {
            return await c.compose("up:v");
          } catch (e) {
            const x = e as { code?: string; message?: string };
            seen.push([x.code, x.message]);
            throw e;
          }
        },
        [["up:v", "action"]],
      ),
    ]);
    await upActPublic(r, "up:v", [["err", "script-error", thrown(), false]]);
    await assertWithheld(await post(r, "p:v", { as: "bob" }));
    await assertAdmitted(await post(r, "p:v"), "up:v");
    assert.deepEqual(seen, [
      ["script-error", SCRIPT_TEXT],
      ["script-error", SCRIPT_TEXT],
    ]);
  });
});
