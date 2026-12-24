// ADR 0040 sections 2 to 4: a native verb through core.invoke and HTTP: what the handler receives, what resolves to it, and
// the checks that run before it. A stub runner records its calls, so "the runner never ran" is a count.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbStore } from "../src/index.ts";
import { seed } from "./dataPlane.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import {
  act,
  type Ctx,
  enc,
  fn,
  getv,
  invoke,
  nrig,
  post,
  text,
  verbProblem,
  who,
} from "./native.helpers.ts";
import { as, callAs, members, OPEN, PAIR, rigWith, verbOf } from "./setSubject.helpers.ts";

const out = (r: Awaited<ReturnType<typeof invoke>>) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return text((r as { output: Uint8Array }).output);
};

describe("the handler's context (ADR 0040 section 2)", () => {
  it("receives the frozen principal, the input bytes, a live signal, path and ids", async () => {
    let seen: Ctx | undefined;
    let aborted: boolean | undefined;
    const r = nrig([
      act("users/{id}/timeline:rank", (c: Ctx) => {
        seen = c;
        aborted = c.signal.aborted;
        return enc("done");
      }),
    ]);
    const res = await r.core.invoke("users/alice/timeline/x:rank", enc("payload"), {
      principal: {
        ...who("bob"),
        roles: ["admin"],
        claims: new Map([["email", "b@example.test"]]),
      },
    });
    assert.equal(out(res), "done");
    assert.ok(seen, "the handler was called");
    assert.equal(seen.principal.sub, "bob");
    assert.deepEqual([...seen.principal.roles], ["admin"]);
    assert.ok(Object.isFrozen(seen.principal), "the principal is frozen");
    assert.equal(seen.principal.claims.get("email"), "b@example.test");
    assert.equal(text(seen.input), "payload");
    assert.ok(seen.signal instanceof AbortSignal);
    assert.equal(aborted, false, "the signal is live when the handler is called");
    assert.deepEqual([...seen.path], ["users", "alice", "timeline", "x"]);
    assert.deepEqual([...seen.ids], ["alice"]);
    assert.equal(r.stub.calls.length, 0, "the runner is never called for a native verb");
  });

  it("the root route has empty path and ids", async () => {
    let seen: Ctx | undefined;
    const r = nrig([
      act(":v", (c: Ctx) => {
        seen = c;
        return enc("ok");
      }),
    ]);
    assert.equal(out(await invoke(r, ":v")), "ok");
    assert.deepEqual([[...(seen?.path ?? ["x"])], [...(seen?.ids ?? ["x"])]], [[], []]);
  });

  it("several {id} positions arrive in order", async () => {
    let ids: readonly string[] = [];
    const r = nrig([
      act("a/{id}/b/{id}:go", (c: Ctx) => {
        ids = c.ids;
        return enc("ok");
      }),
    ]);
    await invoke(r, "a/one/b/two:go");
    assert.deepEqual([...ids], ["one", "two"]);
  });

  it("a handler that changes ctx.principal.claims changes nothing the caller or a child reads", async () => {
    const claims = new Map([["email", "b@example.test"]]);
    const caller = { ...who("bob"), claims };
    const r = nrig([
      act("a:x", (c: Ctx) => {
        (c.principal.claims as Map<string, string>).clear();
        return enc("ok");
      }),
    ]);
    assert.equal(out(await r.core.invoke("a:x", enc(""), { principal: caller })), "ok");
    assert.equal(claims.get("email"), "b@example.test", "the caller's own claims were not reached");
  });
});

// ADR 0040 section 4 step 14: a native frame imports no identity, so it pays neither the pairwise HMAC nor the tenant
// digest. Counted at crypto.subtle, with an uploaded verb as the control that proves the counters see those calls.
describe("a native frame builds no identity view and no tenant digest", () => {
  it("makes no HMAC sign and no digest call, and answers normally", async (t) => {
    const r = nrig([act("a:nat", () => enc("native"))], { identity: PAIR });
    await putRaw(r, "a:up", {
      declarations: { kind: "action" },
      policy: { execute: "public" },
      src: "up",
    });
    let signs = 0;
    let digests = 0;
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    t.mock.method(crypto.subtle, "sign", (...a: Parameters<typeof sign>) => {
      signs++;
      return sign(...a);
    });
    t.mock.method(crypto.subtle, "digest", (...a: Parameters<typeof digest>) => {
      digests++;
      return digest(...a);
    });
    // Unique subjects: the tenant digest is memoised per caller key across the process.
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const nat = await r.core.invoke("a:nat", enc(""), { principal: who(`nat-${tag}`) });
    assert.equal(out(nat), "native");
    assert.deepEqual(
      [signs, digests],
      [0, 0],
      "a native frame computed an identity view or a digest",
    );
    const up = await r.core.invoke("a:up", enc(""), { principal: who(`up-${tag}`) });
    assert.equal(up.ok, true, JSON.stringify(up));
    assert.ok(
      signs > 0 && digests > 0,
      `the control did not reach the counters: ${signs}, ${digests}`,
    );
  });
});

describe("resolution and the branch (ADR 0040 sections 3 and 4)", () => {
  it("a stored record at the native key: the handler runs and the stored code never reaches the runner", async () => {
    const r = nrig([act("a:x", () => enc("native"))]);
    await putRaw(r, "a:x", { src: "stored code" });
    assert.equal(out(await invoke(r, "a:x")), "native");
    assert.equal(r.stub.calls.length, 0, "the stored code did not reach the runner");
  });

  it("a stored record elsewhere that copies a native record's fields runs on the runner and calls no handler", async () => {
    let calls = 0;
    const r = nrig([
      act("a:x", () => {
        calls++;
        return enc("native");
      }),
    ]);
    // The shape a native record has: an empty lang and code. No stored field marks a native verb.
    const v = await r.innerVerbs.put?.(
      {
        pattern: "b",
        name: "y",
        declarations: { kind: "action" },
        owner: "platform",
        policy: { execute: ["public"] },
        lang: "",
        code: new Uint8Array(),
      },
      null,
    );
    assert.equal(typeof v, "string");
    const res = await invoke(r, "b:y");
    assert.equal(calls, 0, "no handler is reachable through a stored record");
    assert.equal(out(res), "out", "the stub runner answered: the stored record ran as stored code");
    assert.equal(r.stub.calls.length, 1);
  });

  it("a stored definition at users/alice/timeline:rank wins over users/{id}/timeline:rank", async () => {
    let calls = 0;
    const r = nrig([
      act("users/{id}/timeline:rank", () => {
        calls++;
        return enc("native");
      }),
    ]);
    await putRaw(r, "users/alice/timeline:rank", { src: "stored" });
    assert.equal(
      out(await invoke(r, "users/alice/timeline:rank")),
      "out",
      "the stub runner's answer: the stored verb ran",
    );
    assert.equal(calls, 0);
    assert.equal(
      out(await invoke(r, "users/bob/timeline:rank")),
      "native",
      "another id still reaches the native verb",
    );
  });

  it("a stored users:rank loses to the native users/{id}:rank on users/bob:rank", async () => {
    const r = nrig([act("users/{id}:rank", () => enc("native"))]);
    await putRaw(r, "users:rank", { src: "stored" });
    assert.equal(out(await invoke(r, "users/bob:rank")), "native", "the deeper pattern wins");
    assert.equal(r.stub.calls.length, 0);
  });

  it("a VerbStore whose candidates throws answers 503 even where a native verb matches", async () => {
    const r = nrig([act("a:x", () => enc("native"))], {
      verbs: (inner: VerbStore) =>
        new Proxy(inner, {
          get: (t, k) =>
            k === "candidates"
              ? () => {
                  throw new Error("store down");
                }
              : (Reflect.get(t, k) as unknown),
        }),
    });
    const res = await invoke(r, "a:x");
    assert.equal(res.ok, false);
    assert.equal((res as { status: number }).status, 503);
    const http = await post(r, "a:x");
    assert.equal(http.status, 503);
  });

  it("owner platform with execute owner: the anonymous principal and others are refused, the owner runs it", async () => {
    let calls = 0;
    const r = nrig([
      act(
        "a:x",
        () => {
          calls++;
          return enc("native");
        },
        {
          owner: "platform",
          policy: { execute: "owner" },
        },
      ),
    ]);
    const anon = await r.call("POST", "/a:x", { body: "x" });
    await verbProblem(anon, 401, "unauthorized", ":x");
    assert.ok(anon.headers.get("www-authenticate"), "the challenge");
    await verbProblem(await post(r, "a:x"), 403, "forbidden", ":x");
    assert.equal(calls, 0, "no handler ran for a refused caller");
    const res = await post(r, "a:x", { as: { sub: "platform" } });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "native");
    assert.equal(calls, 1);
  });

  it("an unconfigured provider refuses a non-owner with 403, never the absent answer", async () => {
    const r = nrig([act("a:x", () => enc("n"), { policy: { execute: "role:ops" } })], {
      configured: false,
    });
    await verbProblem(await r.call("POST", "/a:x", { body: "x" }), 403, "forbidden", ":x");
  });

  it("the method must match the kind: POST to a function and GET to an action are 405", async () => {
    const r = nrig([fn("a:f", () => enc("f")), act("a:a", () => enc("a"))]);
    const p = await post(r, "a:f");
    await verbProblem(p, 405, "method-not-allowed", ":f");
    assert.equal(p.headers.get("allow"), "GET, HEAD, OPTIONS");
    const g = await getv(r, "a:a");
    await verbProblem(g, 405, "method-not-allowed", ":a");
    assert.equal(g.headers.get("allow"), "POST, OPTIONS");
    assert.equal((await r.call("OPTIONS", "/a:a", { as: "alice" })).status, 204);
  });

  it("every call goes through one invocation path: core.invoke and HTTP see the same handler", async () => {
    let n = 0;
    const r = nrig([act("a:x", () => enc(`call ${++n}`))]);
    assert.equal(out(await invoke(r, "a:x")), "call 1");
    assert.equal(await (await post(r, "a:x")).text(), "call 2");
  });
});

describe("pairwise identity: a native frame is never owned by the caller (ADR 0040 section 12)", () => {
  // The caller is bob; the verb's owner is bob too, so an uploaded verb is admitted by the own chain.
  const setup = async () => {
    const r = rigWith(PAIR, {
      nativeVerbs: [
        act(
          "a/b:nat",
          async (c: Ctx) => {
            let code = "ok";
            try {
              await c.objects.setSubject?.("for");
            } catch (e) {
              code = String((e as { code?: unknown }).code);
            }
            return enc(JSON.stringify({ code }));
          },
          { owner: "bob" },
        ),
      ],
    });
    await seed(r.inner, "/a/b", { owner: "bob", policy: OPEN });
    return r;
  };

  it("a native action whose owner is the caller: setSubject is refused 403 forbidden and nothing is written", async () => {
    const r = await setup();
    const res = await callAs(r, "a/b:nat", as("bob"));
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.deepEqual(res.out, { code: "forbidden" });
    assert.ok(
      !("for" in ((await members(r, "/a/b")) as Record<string, unknown>)),
      "no subject stored",
    );
    assert.ok(!r.spy.calls.includes("putObject"), "the store saw no write");
  });

  it("the caller's own uploaded action, called the same way, writes the subject (the control)", async () => {
    const r = await setup();
    await verbOf(r, "a/b:up", "bob", [["setSubject", "for"]]);
    const res = await callAs(r, "a/b:up", as("bob"));
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.equal(((await members(r, "/a/b")) as Record<string, unknown>).for, "bob");
  });
});
