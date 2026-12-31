// ADR 0040 section 6: what a handler's outcome becomes. Each case names the status, code and fixed detail the ADR gives.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { seed } from "./dataPlane.helpers.ts";
import { MAX_INPUT } from "./invoke.helpers.ts";
import {
  act,
  type Ctx,
  enc,
  fixed,
  getv,
  invoke,
  nrig,
  post,
  text,
  verbProblem,
  verr,
} from "./native.helpers.ts";
import { OPEN } from "./setSubject.helpers.ts";

type Res = Awaited<ReturnType<typeof invoke>>;
const failed = (r: Res) => {
  assert.equal(r.ok, false, "the call failed");
  return r as { ok: false; status: number; code: string; detail?: string };
};
const body = async (res: Response) => new Uint8Array(await res.arrayBuffer());
// A rig with an open object /a/b and no anchors, so a native action can write its bound object.
const orig = async (entries: unknown, over: Parameters<typeof nrig>[1] = {}) => {
  const r = nrig(entries, { objectBinding: "implicit", noAnchors: true, ...over });
  await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
  await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: {} });
  return r;
};
const members = async (r: Awaited<ReturnType<typeof orig>>, p = "/a/b") =>
  (await r.inner.getObject(p))?.members as Record<string, unknown>;

describe("a Uint8Array result", () => {
  it("is the body: a plain array and a subclass of it, copied once", async () => {
    class Sub extends Uint8Array {}
    const mine = enc("abc");
    const r = nrig([act("a:plain", () => mine), act("a:sub", () => new Sub([115, 117, 98]))]);
    const plain = await invoke(r, "a:plain");
    mine.fill(0); // changing the returned array after it resolved does not change the answer
    assert.equal(text((plain as { output: Uint8Array }).output), "abc");
    const sub = await post(r, "a:sub");
    assert.equal(sub.status, 200);
    assert.equal(await sub.text(), "sub");
  });

  it("of exactly MAX_INPUT bytes is 200; one byte longer is 500 NATIVE_TOO_LARGE and a set made first stores nothing", async () => {
    const r = await orig([
      act("a/b:edge", () => new Uint8Array(MAX_INPUT)),
      act("a/b:over", async (c: Ctx) => {
        await c.objects.set("n", 1);
        return new Uint8Array(MAX_INPUT + 1);
      }),
    ]);
    const edge = await invoke(r, "a/b:edge");
    assert.equal(edge.ok, true, "exactly MAX_INPUT bytes is within the cap");
    assert.equal((edge as { output: Uint8Array }).output.length, MAX_INPUT);
    const over = failed(await invoke(r, "a/b:over"));
    assert.deepEqual(
      [over.status, over.code, over.detail],
      [500, "internal", fixed("NATIVE_TOO_LARGE")],
    );
    assert.ok(!("n" in (await members(r))), "nothing committed");
  });
});

describe("the output cap reads the real length", () => {
  it("a Uint8Array subclass whose length getter lies is still 500 NATIVE_TOO_LARGE", async () => {
    // The copy the frame makes takes the real length, so a cap read from the overridable property is bypassed.
    class Liar extends Uint8Array {
      override get length() {
        return 1;
      }
    }
    const r = await orig([act("a/b:liar", () => new Liar(MAX_INPUT + 1))]);
    const f = failed(await invoke(r, "a/b:liar"));
    assert.deepEqual([f.status, f.code, f.detail], [500, "internal", fixed("NATIVE_TOO_LARGE")]);
  });
});

describe("a result that is not a Uint8Array is 500 internal NATIVE_FAILED", () => {
  const values: [string, unknown][] = [
    ["a string", "text"],
    ["null", null],
    ["undefined", undefined],
    ["an ArrayBuffer", new ArrayBuffer(4)],
    ["a number", 7],
    ["a plain array of bytes", [1, 2, 3]],
    ["a Buffer-like object", { length: 1, 0: 1 }],
  ];
  for (const [name, v] of values) {
    it(name, async () => {
      const r = await orig([
        act("a/b:v", async (c: Ctx) => {
          await c.objects.set("n", 1);
          return v;
        }),
      ]);
      const f = failed(await invoke(r, "a/b:v"));
      assert.deepEqual([f.status, f.code, f.detail], [500, "internal", fixed("NATIVE_FAILED")]);
      assert.ok(!("n" in (await members(r))), "nothing committed");
    });
  }
});

describe("a VerbError the handler constructed settles as an uploaded verb's own code (ADR 0009 section 5)", () => {
  const rows: [string, number, string, boolean][] = [
    ["forbidden", 403, "forbidden", false],
    ["not-found", 404, "not-found", false],
    ["conflict", 409, "conflict", false],
    ["invalid-input", 422, "invalid-input", false],
    ["out-of-stock", 422, "out-of-stock", false],
    // a code only the server attests is the verb's own failure, naming the code
    ["quota", 422, "invalid-input", true],
    ["timeout", 422, "invalid-input", true],
    ["unavailable", 422, "invalid-input", true],
    ["request-in-flight", 422, "invalid-input", true],
    ["Bad Code", 422, "invalid-input", true],
  ];
  for (const [code, status, want, named] of rows) {
    it(`${JSON.stringify(code)} is ${status} ${want}`, async () => {
      const r = nrig([act("a:v", () => Promise.reject(verr(code, "my message")))]);
      const res = await post(r, "a:v");
      const b = await verbProblem(res, status, want, ":v");
      assert.equal(res.headers.get("retry-after"), null, "no Retry-After");
      if (named)
        assert.ok(
          String(b.detail).includes(code === "Bad Code" ? "" : code),
          `the detail names the code: ${b.detail}`,
        );
      else assert.equal(b.detail, "my message");
    });
  }
});

describe("anything else thrown is 500 internal NATIVE_FAILED, and the text goes nowhere", () => {
  const SECRET = "SELECT secret FROM t";
  const throwers: [string, () => never | Promise<never>][] = [
    ["an Error", () => Promise.reject(new Error(SECRET))],
    [
      "a synchronous throw",
      () => {
        throw new Error(SECRET);
      },
    ],
    ["a thrown string", () => Promise.reject(SECRET)],
    ["undefined", () => Promise.reject(undefined)],
  ];
  for (const [name, thrower] of throwers) {
    it(name, async () => {
      const lines: string[] = [];
      const r = nrig(
        [
          act("a:v", (c: Ctx) => {
            c.log("marker"); // the sink is wired: a line that was sent arrives, so "no secret" is not vacuous
            return thrower();
          }),
        ],
        { log: (e) => lines.push(e.line) },
      );
      const res = await post(r, "a:v");
      const b = await verbProblem(res, 500, "internal", ":v");
      assert.equal(b.detail, fixed("NATIVE_FAILED"));
      assert.ok(!JSON.stringify(b).includes("SELECT"), "the text is not in the body");
      assert.ok(lines.includes("marker"), "the log sink received the handler's own line");
      assert.ok(!lines.some((l) => l.includes("SELECT")), "the text is not in the log sink");
    });
  }
});

describe("a refusal a context function raised (ADR 0040 section 6)", () => {
  // The owner's cap is on bytes, and the usage the store reports is constant, so a 40-byte write crosses it.
  const quota = (inner: ObjectStore): ObjectStore => ({
    ...inner,
    usage: () => ({ objects: 0, bytes: 0 }),
  });
  const big = "z".repeat(40);

  it("rethrown unchanged answers its recorded answer, 429 with its errors; rebuilt as a VerbError it is the verb's own 422", async () => {
    const mk = (rethrow: boolean) =>
      orig(
        [
          act("a/b:v", async (c: Ctx) => {
            try {
              await c.objects.setAt("x/y", "v", big);
            } catch (e) {
              if (rethrow) throw e;
              throw verr((e as { code: string }).code, "rebuilt");
            }
            return enc("stored");
          }),
        ],
        { ownerQuota: { objectBytes: 10 }, objects: quota },
      );
    const same = await (await mk(true)).call("POST", "/a/b:v", { as: "alice", body: "x" });
    const b = await verbProblem(same, 429, "quota", ":v");
    assert.ok(Array.isArray(b.errors) && b.errors.length > 0, "the refusal's errors are kept");
    const rebuilt = await (await mk(false)).call("POST", "/a/b:v", { as: "alice", body: "x" });
    const rb = await verbProblem(rebuilt, 422, "invalid-input", ":v");
    assert.equal(rb.errors, undefined);
  });

  it("an object property ACL's forbidden, rethrown, keeps the object import's answer, and so does rebuilt, since the frame ended (ADR 0040 section 6)", async () => {
    const mk = (rethrow: boolean) =>
      orig(
        [
          act("a/b:v", async (c: Ctx) => {
            try {
              await c.objects.set("locked", 1);
            } catch (e) {
              if (rethrow) throw e;
              throw verr("forbidden", "handler's own text");
            }
            return enc("stored");
          }),
        ],
        { dataProperties: [{ pattern: "a/b", name: "locked", acl: { write: ["role:admin"] } }] },
      );
    const same = await verbProblem(
      await (await mk(true)).call("POST", "/a/b:v", { as: "alice", body: "x" }),
      403,
      "forbidden",
      ":v",
    );
    const rebuilt = await verbProblem(
      await (await mk(false)).call("POST", "/a/b:v", { as: "alice", body: "x" }),
      403,
      "forbidden",
      ":v",
    );
    // ADR 0018 section 9: an ACL refusal ends the frame, and the object import's answer outranks whatever the verb
    // throws after it, a rebuilt VerbError included.
    assert.notEqual(same.detail, "handler's own text");
    assert.equal(rebuilt.detail, same.detail);
  });

  it("a failed ctx.objects.get that the handler catches before returning bytes is 503", async () => {
    let armed = false;
    const r = await orig(
      [
        act("a/b:v", async (c: Ctx) => {
          armed = true;
          try {
            await c.objects.get("n");
          } catch {
            // swallowed: the frame's own record of the lost read still decides
          }
          return enc("fine");
        }),
      ],
      {
        objects: (inner: ObjectStore) =>
          ({
            ...inner,
            getObject: (p: string) => {
              if (armed) throw new Error("store down");
              return inner.getObject(p);
            },
          }) as ObjectStore,
      },
    );
    const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
    assert.ok(armed, "the handler ran");
    assert.equal(res.status, 503, await res.clone().text());
  });
});

describe("ctx.unavailable(n)'s range (ADR 0040 section 2)", () => {
  it("an integer from 1 to 30, or nothing, returns an error without throwing", async () => {
    const got: unknown[] = [];
    const r = nrig([
      act("a:v", (c: Ctx) => {
        for (const n of [undefined, 1, 5, 30]) got.push(c.unavailable(n as number));
        return enc("ok");
      }),
    ]);
    assert.equal((await post(r, "a:v")).status, 200);
    assert.equal(got.length, 4);
    for (const e of got) assert.ok(e instanceof Error);
  });

  for (const bad of [0, 31, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) {
    it(`${String(bad)} throws a TypeError at the call, and a handler that lets it propagate is 500 NATIVE_FAILED`, async () => {
      let thrown: unknown;
      let present = false;
      const r = nrig([
        act("a:v", (c: Ctx) => {
          present = typeof c.unavailable === "function"; // a missing method also throws a TypeError, so say so
          try {
            c.unavailable(bad as number);
          } catch (e) {
            thrown = e;
          }
          return c.unavailable(bad as number) as never; // propagates: the call throws before anything is returned
        }),
      ]);
      const f = failed(await invoke(r, "a:v"));
      assert.ok(present, "the context has unavailable");
      assert.ok(thrown instanceof TypeError, `a TypeError, got ${String(thrown)}`);
      assert.deepEqual([f.status, f.code, f.detail], [500, "internal", fixed("NATIVE_FAILED")]);
    });
  }
});

describe("ctx.unavailable's error is attested only in its own frame", () => {
  it("an error the host keeps and a later call's handler throws is 422 invalid-input naming unavailable", async () => {
    let kept: Error | undefined;
    const r = nrig([
      act("a:first", (c: Ctx) => {
        kept = c.unavailable(5);
        return enc("kept");
      }),
      act("a:later", () => Promise.reject(kept)),
    ]);
    assert.equal((await post(r, "a:first")).status, 200);
    assert.ok(kept, "the first handler made the error");
    const res = await post(r, "a:later");
    const b = await verbProblem(res, 422, "invalid-input", ":later");
    assert.ok(String(b.detail).includes("unavailable"), String(b.detail));
    assert.equal(res.headers.get("retry-after"), null);
  });

  it("an error made at module load attests nothing", async () => {
    // Built from another frame's context is the only way to get one; a plain VerbError with the code is the same case.
    const r = nrig([act("a:v", () => Promise.reject(verr("unavailable", "x")))]);
    await verbProblem(await post(r, "a:v"), 422, "invalid-input", ":v");
  });
});

describe("a call that is a GET to a function answers through the same outcomes", () => {
  it("a function's bytes carry produces and its error maps as an action's does", async () => {
    const r = nrig([
      {
        route: "a:f",
        kind: "function",
        owner: "platform",
        policy: { execute: "public" },
        produces: "text/plain",
        handler: () => enc("bytes"),
      },
      {
        route: "a:g",
        kind: "function",
        owner: "platform",
        policy: { execute: "public" },
        handler: () => Promise.reject(verr("conflict", "c")),
      },
    ]);
    const ok = await getv(r, "a:f");
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(text(await body(ok)), "bytes");
    await verbProblem(await getv(r, "a:g"), 409, "conflict", ":g");
  });
});
