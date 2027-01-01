// ADR 0040 native verbs over HTTP, shared by the Hono and Express adapters so the core's behaviour is asserted through both.
// A stub runner counts its calls, so "no script ran" is a number and not an inference. Each test names the ADR section it pins.
import assert from "node:assert/strict";
import { type IncomingMessage, request } from "node:http";
import { json } from "node:stream/consumers";
import { after, describe, it } from "node:test";
import type {
  Core,
  CoreOptions,
  ObjectStore,
  Principal,
  PrincipalProvider,
  VerbStore,
} from "../src/index.ts";
import { createCore, memoryLedger, memoryStore } from "../src/index.ts";
import { spyStore } from "./helpers.ts";
import {
  act,
  type Ctx,
  enc,
  fixed,
  fn,
  gate,
  MAY_HAVE_WRITTEN,
  verr,
  withClause,
} from "./native.helpers.ts";

export const BASE = "/restact";
type Served = { origin: string; port: number; close(): Promise<void> };
export type Adapter = { name: string; serve(core: Core): Promise<Served> };

const person = (sub: string | null): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});
// x-sub picks the caller; none is the anonymous principal.
const provider: PrincipalProvider = {
  configured: true,
  identityFields: ["authorization"],
  challenge: 'Bearer realm="restact"',
  authenticate: (req: Request) => Promise.resolve({ principal: person(req.headers.get("x-sub")) }),
};

// A runner whose answer the stored source names: "code:message" is a driver refusal, "!code:message" is a minted one (a
// minted timeout is the driver's own 504), "ok" answers bytes.
function scriptRunner() {
  const runs: string[] = [];
  return {
    runs,
    runner: {
      preempts: true,
      invoke: (source: string) => {
        runs.push(source);
        const minted = source.startsWith("!");
        const [code, message] = (minted ? source.slice(1) : source).split(":");
        if (code === "ok") return Promise.resolve({ ok: true as const, value: enc("script") });
        return Promise.resolve({
          ok: false as const,
          error: { code: code ?? "x", message: message ?? "m", minted },
        });
      },
    },
  };
}

type Built = Awaited<ReturnType<ReturnType<typeof builder>>>;
const builder =
  (a: Adapter) =>
  async (
    entries: unknown[],
    o: {
      ledger?: boolean;
      objects?: (i: ObjectStore) => ObjectStore;
      seed?: string[];
      // Section 11 needs strict binding; the rest of the suite asserts paths with no anchor.
      binding?: "strict" | "implicit";
      operator?: (p: Principal) => boolean;
      // A stored definition that predates the registration (section 10).
      verbSeed?: (v: VerbStore) => Promise<unknown>;
    } = {},
  ) => {
    const m = memoryStore();
    await o.verbSeed?.(m.verbs);
    const verbs = spyStore(m.verbs);
    for (const p of o.seed ?? ["/a/b", "/x/y"]) {
      await m.objects.putObject?.(
        p,
        { owner: "alice", members: {}, policy: { read: ["public"], write: ["public"] } } as never,
        null,
      );
    }
    const sr = scriptRunner();
    const core = createCore({
      basePath: BASE,
      runner: sr.runner,
      etagKey: "k".repeat(32),
      objects: o.objects ? o.objects(m.objects) : m.objects,
      verbs,
      artifacts: m.artifacts,
      principal: provider,
      objectBinding: o.binding ?? "implicit",
      ...(o.operator ? { operator: o.operator } : {}),
      nativeVerbs: entries,
      ...(o.ledger ? { idempotency: { ledger: memoryLedger() } } : {}),
    } as unknown as CoreOptions);
    const srv = await a.serve(core);
    const send = (path: string, init: RequestInit & { sub?: string | null } = {}) => {
      const { sub, ...rest } = init;
      const headers = new Headers(rest.headers);
      if (sub) headers.set("x-sub", sub);
      return fetch(`${srv.origin}${BASE}${path}`, { ...rest, headers });
    };
    return { core, srv, send, store: m.objects, runs: sr.runs, verbCalls: verbs.calls };
  };

const bodyOf = async (res: Response) =>
  JSON.parse(await res.clone().text()) as Record<string, unknown>;
async function problem(res: Response, status: number, code: string, verb: string) {
  assert.equal(res.status, status, await res.clone().text());
  assert.match(res.headers.get("content-type") ?? "", /^application\/problem\+json/);
  const b = await bodyOf(res);
  assert.equal(b.restact_code, code);
  assert.equal(b.restact_verb, verb, "every refusal of a verb path carries restact_verb");
  return b;
}
const POST = (_path: string, key?: string): RequestInit & { sub?: string } => ({
  method: "POST",
  sub: "alice",
  headers: { "content-type": "text/plain", ...(key ? { "idempotency-key": key } : {}) },
  body: "x",
});

export function nativeSuite(a: Adapter) {
  const build = builder(a);
  const open: Built[] = [];
  const mk = async (...args: Parameters<typeof build>) => {
    const b = await build(...args);
    open.push(b);
    return b;
  };
  after(async () => {
    for (const b of open) await b.srv.close();
  });

  describe(`native verbs over HTTP (${a.name})`, () => {
    it("GET on a native function: 200 with produces, nosniff, the CSP, private no-cache, Vary Authorization, a weak ETag; If-None-Match is 304", async () => {
      const b = await mk([
        fn("a:f", (c: Ctx) => enc(`got ${new TextDecoder().decode(c.input)}`), {
          produces: "text/plain",
        }),
      ]);
      const res = await b.send("/act/a:f?input=x", { sub: "alice" });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), "got x");
      assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.ok(res.headers.get("content-security-policy"), "the CSP");
      assert.equal(res.headers.get("cache-control"), "private, no-cache");
      assert.match(res.headers.get("vary") ?? "", /authorization/i);
      const tag = res.headers.get("etag") ?? "";
      assert.match(tag, /^W\//, "a weak entity tag");
      const again = await b.send("/act/a:f?input=x", {
        sub: "alice",
        headers: { "if-none-match": tag },
      });
      assert.equal(again.status, 304);
      assert.equal(b.runs.length, 0, "no script ran");
    });

    it("the method must match the kind: 405 with Allow, and OPTIONS is 204", async () => {
      const b = await mk([fn("a:f", () => enc("f")), act("a:a", () => enc("a"))]);
      const p = await b.send("/act/a:f", POST("/act/a:f"));
      await problem(p, 405, "method-not-allowed", ":f");
      assert.equal(p.headers.get("allow"), "GET, HEAD, OPTIONS");
      const g = await b.send("/act/a:a", { sub: "alice" });
      await problem(g, 405, "method-not-allowed", ":a");
      assert.equal(g.headers.get("allow"), "POST, OPTIONS");
      assert.equal((await b.send("/act/a:a", { method: "OPTIONS", sub: "alice" })).status, 204);
    });

    it("an anonymous POST to an owner-only action is 401 with the challenge; another subject is 403; the owner runs it; each refusal carries restact_verb", async () => {
      let ran = 0;
      const b = await mk([
        act(
          "a:a",
          () => {
            ran++;
            return enc("a");
          },
          { policy: { execute: "owner" } },
        ),
      ]);
      const anon = await b.send("/act/a:a", {
        method: "POST",
        body: "x",
        headers: { "content-type": "text/plain" },
      });
      await problem(anon, 401, "unauthorized", ":a");
      assert.ok(anon.headers.get("www-authenticate"), "the challenge");
      await problem(await b.send("/act/a:a", POST("/act/a:a")), 403, "forbidden", ":a");
      assert.equal(ran, 0);
      const mine = await b.send("/act/a:a", { ...POST("/act/a:a"), sub: "platform" });
      assert.equal(mine.status, 200);
      await problem(await b.send("/act/nowhere:a", POST("/act/nowhere:a")), 404, "not-found", ":a");
    });

    it("an Idempotency-Key replay of a native action returns the first answer and the handler runs once", async () => {
      let n = 0;
      const b = await mk([act("a:a", () => enc(`run ${++n}`))], { ledger: true });
      const key = `k-${crypto.randomUUID()}`;
      const first = await b.send("/act/a:a", POST("/act/a:a", key));
      assert.equal(await first.text(), "run 1");
      const replay = await b.send("/act/a:a", POST("/act/a:a", key));
      assert.equal(replay.status, 200);
      assert.equal(await replay.text(), "run 1");
      assert.equal(n, 1, "the handler ran once");
    });

    it("a native verb at its wall is 504 with the may-have-written detail", async () => {
      const g = gate();
      const b = await mk([
        act(
          "a:a",
          async () => {
            await g.p;
            return enc("late");
          },
          { wallMs: 200 },
        ),
      ]);
      const res = await b.send("/act/a:a", POST("/act/a:a"));
      const body = await problem(res, 504, "timeout", ":a");
      assert.ok(String(body.detail).includes(MAY_HAVE_WRITTEN), String(body.detail));
      g.open();
    });
  });

  describe(`a handler's 503 (${a.name}, ruling C3)`, () => {
    it("a native function's ctx.unavailable(5): 503 with Retry-After 5, NATIVE_UNAVAILABLE joined to NOTHING_WRITTEN; no argument gives 1", async () => {
      const b = await mk([
        fn("a:five", (c: Ctx) => Promise.reject(c.unavailable(5))),
        fn("a:one", (c: Ctx) => Promise.reject(c.unavailable())),
      ]);
      const res = await b.send("/act/a:five", { sub: "alice" });
      const body = await problem(res, 503, "unavailable", ":five");
      assert.equal(res.headers.get("retry-after"), "5");
      assert.equal(body.detail, withClause(fixed("NATIVE_UNAVAILABLE"), fixed("NOTHING_WRITTEN")));
      const one = await b.send("/act/a:one", { sub: "alice" });
      await problem(one, 503, "unavailable", ":one");
      assert.equal(one.headers.get("retry-after"), "1");
    });

    // A native action's own 503 never carries Retry-After: its handler ran, and the core cannot see what it wrote.
    // The last member says the store answers every conditional write at /x/y as a version conflict.
    const actions: [string, (c: Ctx) => Promise<unknown> | undefined, boolean][] = [
      ["wrote nothing first", () => undefined, false],
      ["set its bound object first", (c) => c.objects.set("n", 1), false],
      ["called setAt on another path first", (c) => c.objects.setAt("x/y", "n", 1), false],
      [
        "had its setAtIf answered as a version conflict first",
        (c) => c.objects.setAtIf("x/y", "n", 1, undefined).catch(() => undefined),
        true,
      ],
    ];
    for (const [name, before, conflict] of actions) {
      it(`a native action that ${name} and throws ctx.unavailable(5): 503 NATIVE_UNAVAILABLE joined to MAY_HAVE_WRITTEN, no Retry-After; the claim is released and a retry runs the handler again`, async () => {
        let ran = 0;
        const b = await mk(
          [
            act("a/b:v", async (c: Ctx) => {
              ran++;
              await before(c);
              throw c.unavailable(5);
            }),
          ],
          {
            ledger: true,
            objects: (i) =>
              ({
                ...i,
                putObject: (p: string, n: never, v: unknown) =>
                  conflict && p === "/x/y" && v !== null ? false : i.putObject?.(p, n, v as never),
              }) as ObjectStore,
          },
        );
        const key = `k-${crypto.randomUUID()}`;
        const res = await b.send("/act/a/b:v", POST("/act/a/b:v", key));
        const body = await problem(res, 503, "unavailable", ":v");
        assert.equal(res.headers.get("retry-after"), null, "never a hint");
        assert.equal(body.detail, withClause(fixed("NATIVE_UNAVAILABLE"), MAY_HAVE_WRITTEN));
        assert.ok(
          !("n" in (((await b.store.getObject("/a/b"))?.members ?? {}) as object)),
          "a held set stores nothing",
        );
        const again = await b.send("/act/a/b:v", POST("/act/a/b:v", key));
        await problem(again, 503, "unavailable", ":v");
        assert.equal(ran, 2, "the 503 released the claim: the retry ran the handler again");
      });
    }

    it("VerbError quota and timeout from a native function are 422 invalid-input naming the code, with no Retry-After", async () => {
      const b = await mk([
        fn("a:q", () => Promise.reject(verr("quota", "m"))),
        fn("a:t", () => Promise.reject(verr("timeout", "m"))),
      ]);
      for (const [route, code] of [
        ["a:q", "quota"],
        ["a:t", "timeout"],
      ] as const) {
        const res = await b.send(`/act/${route}`, { sub: "alice" });
        const body = await problem(res, 422, "invalid-input", `:${route.split(":")[1]}`);
        assert.ok(String(body.detail).includes(code), String(body.detail));
        assert.equal(res.headers.get("retry-after"), null);
      }
    });

    it("ctx.unavailable(31) throws: 500 with no Retry-After", async () => {
      const b = await mk([fn("a:f", (c: Ctx) => Promise.reject(c.unavailable(31)))]);
      const res = await b.send("/act/a:f", { sub: "alice" });
      await problem(res, 500, "internal", ":f");
      assert.equal(res.headers.get("retry-after"), null);
    });
  });

  describe(`a native verb's refusals equal a script's (${a.name})`, () => {
    // The same route and declarations, the same outcome: the problem document is the same bytes.
    const outcomes: [string, number, "action" | "function", () => unknown, string][] = [
      ["forbidden", 403, "action", () => Promise.reject(verr("forbidden", "m")), "forbidden:m"],
      ["not-found", 404, "action", () => Promise.reject(verr("not-found", "m")), "not-found:m"],
      ["conflict", 409, "action", () => Promise.reject(verr("conflict", "m")), "conflict:m"],
      [
        "out-of-stock",
        422,
        "action",
        () => Promise.reject(verr("out-of-stock", "m")),
        "out-of-stock:m",
      ],
    ];
    for (const [code, status, kind, handler, source] of outcomes) {
      it(`${status} ${code}`, async () => {
        const nat = await mk([nativeOf("a/x:v", kind, handler)]);
        const scr = await mk([]);
        const dep = await scr.send("/act/modules?verb=a%2Fx%3Av&kind=action", {
          method: "POST",
          sub: "alice",
          headers: { "content-type": "text/javascript" },
          body: source,
        });
        assert.equal(dep.status, 201, await dep.clone().text());
        const n = await nat.send("/act/a/x:v", POST("/act/a/x:v"));
        const s = await scr.send("/act/a/x:v", POST("/act/a/x:v"));
        assert.equal(n.status, status, await n.clone().text());
        assert.equal(await n.text(), await s.text(), "byte for byte");
        assert.equal(nat.runs.length, 0, "no script ran for the native verb");
        assert.equal(scr.runs.length, 1, "the script ran: the comparison is not against nothing");
      });
    }

    it("405 on a POST to a function", async () => {
      const nat = await mk([fn("a/x:v", () => enc("f"))]);
      const scr = await mk([]);
      const dep = await scr.send("/act/modules?verb=a%2Fx%3Av&kind=function", {
        method: "POST",
        sub: "alice",
        headers: { "content-type": "text/javascript" },
        body: "ok",
      });
      assert.equal(dep.status, 201, await dep.clone().text());
      const n = await nat.send("/act/a/x:v", POST("/act/a/x:v"));
      const s = await scr.send("/act/a/x:v", POST("/act/a/x:v"));
      assert.equal(n.status, 405);
      assert.equal(await n.text(), await s.text(), "byte for byte");
    });

    it("504 at the wall", async () => {
      const g = gate();
      const nat = await mk([
        act(
          "a/x:v",
          async () => {
            await g.p;
            return enc("late");
          },
          { wallMs: 200 },
        ),
      ]);
      const scr = await mk([]);
      // A minted timeout is the driver's own 504, the answer the ADR (section 5) says a native wall equals.
      const dep = await scr.send("/act/modules?verb=a%2Fx%3Av&kind=action", {
        method: "POST",
        sub: "alice",
        headers: { "content-type": "text/javascript" },
        body: "!timeout:m",
      });
      assert.equal(dep.status, 201, await dep.clone().text());
      const n = await nat.send("/act/a/x:v", POST("/act/a/x:v"));
      const s = await scr.send("/act/a/x:v", POST("/act/a/x:v"));
      const body = await problem(n, 504, "timeout", ":v");
      assert.ok(String(body.detail).includes(MAY_HAVE_WRITTEN), String(body.detail));
      assert.ok(!String(body.detail).includes("late"), "no handler text in the answer");
      assert.equal(await n.text(), await s.text(), "byte for byte");
      assert.equal(nat.runs.length, 0, "no script ran for the native verb");
      assert.equal(scr.runs.length, 1, "the script ran: the comparison is not against nothing");
      g.open();
    });
  });
  // ADR 0040 section 9: no write names a native key, whoever the caller is, and the store is not read for it.
  describe(`writes at a native key (${a.name})`, () => {
    const JS = { "content-type": "text/javascript" };
    const writes = (route: string): [string, string, RequestInit][] => [
      [
        "POST /modules",
        `/act/modules?verb=${encodeURIComponent(route)}&kind=function`,
        { method: "POST", headers: JS, body: "ok" },
      ],
      ["PUT code", `/act/${route}/code`, { method: "PUT", headers: JS, body: "ok" }],
      ["DELETE code", `/act/${route}/code`, { method: "DELETE" }],
      [
        "PUT policy",
        `/act/${route}/policy`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ execute: ["public"] }),
        },
      ],
    ];
    const REACHED = ["get", "put", "putBound", "delete"];
    const operator = (p: Principal) => p.sub === "alice";

    for (const route of ["a/x:f", ":search"]) {
      it(`${route}: 403 forbidden with NATIVE_KEY signed in (the operator included), 401 anonymous, and no verb store read or write`, async () => {
        const b = await mk([fn(route, () => enc("n"))], { operator });
        for (const [name, path, init] of writes(route)) {
          const res = await b.send(path, { ...init, sub: "alice" });
          const body = await bodyOf(res);
          assert.equal(res.status, 403, `${name}: ${JSON.stringify(body)}`);
          assert.equal(body.restact_code, "forbidden", name);
          assert.equal(body.detail, fixed("NATIVE_KEY"), name);
          const anon = await b.send(path, init);
          assert.equal(anon.status, 401, `${name} anonymous`);
          assert.ok(anon.headers.get("www-authenticate"), `${name}: the challenge`);
        }
        assert.deepEqual(
          b.verbCalls.filter((c) => REACHED.includes(c)),
          [],
          "the verb store was not read or written",
        );
        // The spy sees a write that is allowed, so the empty list above is not a renamed method.
        const ok = await b.send("/act/modules?verb=a%2Fy%3Ag&kind=function", {
          method: "POST",
          sub: "alice",
          headers: JS,
          body: "ok",
        });
        assert.equal(ok.status, 201, await ok.clone().text());
        assert.ok(
          b.verbCalls.some((c) => REACHED.includes(c)),
          "the spy counts store calls",
        );
      });
    }

    it("a declared body over the cap is answered 403 before any upload", async () => {
      const b = await mk([fn("a/x:f", () => enc("n"))]);
      // A full upload can race the early close. Withhold the body so a server
      // that tries to read it before checking the native key fails the test.
      const url = `${b.srv.origin}${BASE}/act/modules?verb=a%2Fx%3Af&kind=function`;
      const req = request(url, {
        method: "POST",
        headers: { ...JS, "x-sub": "alice", "content-length": 300_000, connection: "close" },
        signal: AbortSignal.timeout(5000),
      });
      try {
        const res = await new Promise<IncomingMessage>((resolve, reject) => {
          req.once("response", resolve);
          req.on("error", reject);
          req.flushHeaders();
        });
        const body = (await json(res)) as { detail?: string };
        assert.equal(res.statusCode, 403, JSON.stringify(body));
        assert.equal(body.detail, fixed("NATIVE_KEY"));
      } finally {
        req.destroy();
      }
    });

    it("at a root-scope native key, a signed-in caller who is not the operator gets the root-scope rule's detail, not the native one", async () => {
      const b = await mk([fn(":search", () => enc("n"))], { operator });
      const at = async (route: string) =>
        bodyOf(
          await b.send(`/act/modules?verb=${encodeURIComponent(route)}&kind=function`, {
            method: "POST",
            sub: "bob",
            headers: JS,
            body: "ok",
          }),
        );
      const control = await at(":other");
      assert.equal(control.status, 403);
      const native = await at(":search");
      assert.equal(native.status, 403);
      assert.equal(native.detail, control.detail, "the draft's own answer keeps its place");
      assert.notEqual(native.detail, fixed("NATIVE_KEY"));
    });
  });

  // ADR 0040 section 10: a definition at a more specific pattern would win over the native verb on some paths.
  describe(`shadowing (${a.name})`, () => {
    const JS = { "content-type": "text/javascript" };
    const NAT = "users/{id}/timeline:rank";
    const deploy = (b: Built, route: string, sub = "alice") =>
      b.send(`/act/modules?verb=${encodeURIComponent(route)}&kind=function`, {
        method: "POST",
        sub,
        headers: JS,
        body: "ok",
      });
    const put = (b: Built, route: string) =>
      b.send(`/act/${route}/code`, { method: "PUT", sub: "alice", headers: JS, body: "ok" });

    it("with shadow deny (the default): a deeper or more specific definition is 403 NATIVE_SHADOW, others are admitted", async () => {
      const b = await mk([fn(NAT, () => enc("native"))]);
      for (const route of ["users/alice/timeline:rank", "users/{id}/timeline/x:rank"]) {
        for (const res of [await deploy(b, route), await put(b, route)]) {
          const body = await bodyOf(res);
          assert.equal(res.status, 403, `${route}: ${JSON.stringify(body)}`);
          assert.equal(body.restact_code, "forbidden");
          assert.equal(body.detail, fixed("NATIVE_SHADOW"), route);
          assert.ok(!String(body.detail).includes("timeline"), "it names no native route");
        }
      }
      for (const route of ["users/{id}:rank", "posts/{id}/timeline:rank"]) {
        const res = await deploy(b, route);
        assert.equal(res.status, 201, `${route}: ${await res.clone().text()}`);
      }
    });

    it("a stored shadow that predates the registration can be deleted, and its replacement is refused", async () => {
      const b = await mk([fn(NAT, () => enc("native"))], {
        verbSeed: (v) =>
          Promise.resolve(
            v.put?.(
              {
                pattern: "users/alice/timeline",
                name: "rank",
                declarations: { kind: "function" },
                owner: "alice",
                lang: "text/javascript",
                code: enc("ok"),
              },
              null,
            ),
          ),
      });
      const del = await b.send("/act/users/alice/timeline:rank/code", {
        method: "DELETE",
        sub: "alice",
      });
      assert.ok(del.status >= 200 && del.status < 300, `DELETE answered ${del.status}`);
      const again = await deploy(b, "users/alice/timeline:rank");
      assert.equal(again.status, 403, await again.clone().text());
      assert.equal((await bodyOf(again)).detail, fixed("NATIVE_SHADOW"));
    });

    it("with shadow allow under strict binding: the anchor's owner deploys, the script wins where resolution says, and a stranger is refused by binding as today", async () => {
      const b = await mk([fn(NAT, () => enc("native"), { shadow: "allow" })], {
        binding: "strict",
        seed: [],
      });
      const own = (path: string, owner = "alice") =>
        b.store.putObject?.(
          path,
          { owner, members: {}, policy: { read: ["public"], write: ["owner"] } } as never,
          null,
        );
      await own("/users/alice/timeline");
      await own("/other/alice/x");
      const res = await deploy(b, "users/alice/timeline:rank");
      assert.equal(res.status, 201, await res.clone().text());
      const hit = await b.send("/act/users/alice/timeline:rank", { sub: "alice" });
      assert.equal(await hit.text(), "script", "the stored script wins at its own path");
      const miss = await b.send("/act/users/bob/timeline:rank", { sub: "alice" });
      assert.equal(await miss.text(), "native", "elsewhere the native default");
      // The refusal a stranger gets is the one an unshadowed route gets.
      const control = await deploy(b, "other/alice/x:rank", "bob");
      const stranger = await deploy(b, "users/alice/timeline:rank", "bob");
      assert.notEqual(control.status, 201);
      assert.equal(stranger.status, control.status);
    });
  });

  // ADR 0040 section 11: a DELETE of an object cascades to the verbs anchored there, and no caller may delete a native one.
  describe(`the strict-binding cascade (${a.name})`, () => {
    const objects = async (b: Built) => {
      for (const [path, read] of [
        ["/feed", "public"],
        ["/hid", "owner"],
        ["/solo", "public"],
      ]) {
        await b.store.putObject?.(
          path as string,
          { owner: "alice", members: {}, policy: { read: [read], write: ["owner"] } } as never,
          null,
        );
      }
    };
    const world = async () => {
      const b = await mk([fn("feed:rank", () => enc("n")), fn("hid:rank", () => enc("n"))], {
        binding: "strict",
        seed: [],
      });
      await objects(b);
      return b;
    };

    it("DELETE of an object with a native verb anchored there is 403 to a reader and 404 to a non-reader, and nothing is removed", async () => {
      const b = await world();
      const reader = await b.send("/act/feed", { method: "DELETE", sub: "bob" });
      assert.equal(reader.status, 403, await reader.clone().text());
      const blind = await b.send("/act/hid", { method: "DELETE", sub: "bob" });
      assert.equal(blind.status, 404, await blind.clone().text());
      const owner = await b.send("/act/feed", { method: "DELETE", sub: "alice" });
      assert.equal(owner.status, 403, "no caller may delete a native verb, its owner included");
      assert.ok(await b.store.getObject("/feed"), "the object is still there");
      assert.ok(await b.store.getObject("/hid"), "and the hidden one");
    });

    it("a caller who may delete the object but not read it gets 404 from the cascade, and nothing is removed", async () => {
      const b = await mk([fn("dr:rank", () => enc("n"))], { binding: "strict", seed: [] });
      // Bob passes the object's own delete rule, so the refusal below is the cascade's, and it must not confirm the object exists.
      await b.store.putObject?.(
        "/dr",
        {
          owner: "alice",
          members: {},
          policy: { read: ["owner"], write: ["owner"], delete: ["public"] },
        } as never,
        null,
      );
      const res = await b.send("/act/dr", { method: "DELETE", sub: "bob" });
      assert.equal(res.status, 404, await res.clone().text());
      assert.ok(await b.store.getObject("/dr"), "the object is still there");
    });

    it("with no native verb anchored at the object, the cascade is unchanged", async () => {
      const b = await world();
      const res = await b.send("/act/solo", { method: "DELETE", sub: "alice" });
      assert.ok(res.status >= 200 && res.status < 300, `DELETE answered ${res.status}`);
      assert.equal(await b.store.getObject("/solo"), undefined);
    });
  });
}

const nativeOf = (route: string, kind: "action" | "function", handler: unknown) =>
  kind === "action" ? act(route, handler) : fn(route, handler);
