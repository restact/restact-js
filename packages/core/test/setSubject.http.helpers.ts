// ADR 0028 section 8 over a real socket through an adapter, so the shared core logic is exercised through Hono and
// Express alike: each adapter's test file passes its own mount.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { type Core, createCore, memoryStore, type Principal } from "../src/index.ts";
import { outErr, outOk, type StubCall, stubRunner } from "./helpers.ts";
import { KEY } from "./identity.helpers.ts";

const BASE = "/restact";
export type Mount = (core: Core) => Promise<{ origin: string; close(): Promise<void> }>;
type Obj = Record<string, ((...a: unknown[]) => unknown) | undefined>;

// A verb's source names the call it makes: "setSubject" or "setSubjectAt". A refusal ends the invocation with its
// own code, as the real runner does for one the verb does not catch.
function runner(seen: { reached: number }) {
  const s = stubRunner((c: StubCall) => {
    const object = (c.opts.imports as { object?: Obj } | undefined)?.object;
    seen.reached++;
    const call = c.source === "setSubjectAt" ? object?.setSubjectAt : object?.setSubject;
    if (!call) return outErr("harness", `the object import has no ${c.source}`, false);
    try {
      if (c.source === "setSubjectAt") call.call(object, "x/y", "for");
      else call.call(object, "for");
      return outOk("done");
    } catch (e) {
      const x = e as { code?: unknown; message?: unknown };
      if (typeof x?.code === "string" && typeof x.message === "string") {
        return outErr(x.code, x.message, true);
      }
      throw e;
    }
  });
  return Object.assign(s, { preempts: true, heapCap: true, asyncImports: true });
}

async function start(t: TestContext, mount: Mount, identity: unknown) {
  const m = memoryStore();
  const seen = { reached: 0 };
  const core = createCore({
    basePath: BASE,
    runner: runner(seen),
    etagKey: "k".repeat(32),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: {
      configured: true,
      identityFields: ["authorization", "x-as"],
      challenge: 'Bearer realm="restact"',
      authenticate: (req) => {
        const as = req.headers.get("x-as");
        const principal: Principal = {
          sub: as === null || as === "" ? null : as,
          roles: [],
          groups: [],
          scopes: (req.headers.get("x-scopes") ?? "").split(",").filter(Boolean),
          claims: new Map(req.headers.get("x-act") ? [["act", "svc"]] : []),
        };
        return Promise.resolve({ principal });
      },
    },
    ...(identity === undefined ? {} : { identity }),
  } as Parameters<typeof createCore>[0]);
  const srv = await mount(core);
  t.after(() => srv.close());
  const open = { read: ["public"], write: ["public"] };
  for (const p of ["/a/b", "/x/y"])
    await m.objects.putObject?.(p, { owner: "alice", members: {}, policy: open }, null);
  // owner "alice" is the attacker's verb in these tests: bob and carol call a verb somebody else wrote.
  for (const [pattern, name, src, owner] of [
    ["a/b", "own", "setSubject", "bob"],
    ["a/b", "other", "setSubject", "alice"],
    ["a/b", "at", "setSubjectAt", "alice"],
  ] as const) {
    await m.verbs.put?.(
      {
        pattern,
        name,
        declarations: { kind: "action" },
        owner,
        policy: { execute: ["public"] },
        lang: "text/javascript",
        code: new TextEncoder().encode(src),
      },
      null,
    );
  }
  const send = (path: string, h: Record<string, string>, method = "POST") =>
    fetch(`${srv.origin}${BASE}${path}`, {
      method,
      headers: h,
      ...(method === "POST" ? { body: "x" } : {}),
    });
  const stored = async (p: string) =>
    (await m.objects.getObject(p))?.members as Record<string, unknown>;
  return { send, stored, seen };
}

export function setSubjectSuite(label: string, mount: Mount) {
  describe(`${label}: setSubject and setSubjectAt (ADR 0028 section 8)`, () => {
    it("a caller who owns the verb has their real sub stored as text, not the pairwise identifier", async (t) => {
      const s = await start(t, mount, { pairwiseKey: KEY });
      const res = await s.send("/act/a/b:own", { "x-as": "bob" });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(s.seen.reached, 1, "the verb ran (the intercept fired)");
      assert.equal((await s.stored("/a/b")).for, "bob");
    });

    // The attack the consent rule closes: another owner's verb names its caller into a property the owner can read.
    for (const fn of ["other", "at"]) {
      it(`pairwise: another owner's verb (${fn}) is forbidden and writes nothing, and the answer does not carry the sub`, async (t) => {
        const s = await start(t, mount, { pairwiseKey: KEY });
        const res = await s.send(`/act/a/b:${fn}`, { "x-as": "bob-the-caller" });
        const body = await res.text();
        assert.equal(s.seen.reached, 1, "the verb ran (the intercept fired)");
        assert.equal(res.status, 403, body);
        assert.match(body, /forbidden/);
        assert.ok(!body.includes("bob-the-caller"));
        assert.ok(!("for" in (await s.stored("/a/b"))) && !("for" in (await s.stored("/x/y"))));
      });
    }

    it("consent by the scope identity:disclose, and none for a delegated credential", async (t) => {
      const s = await start(t, mount, { pairwiseKey: KEY });
      const denied = await s.send("/act/a/b:other", {
        "x-as": "bob",
        "x-scopes": "identity:disclose",
        "x-act": "1",
      });
      assert.equal(denied.status, 403, await denied.clone().text());
      assert.ok(!("for" in (await s.stored("/a/b"))));
      const ok = await s.send("/act/a/b:other", { "x-as": "bob", "x-scopes": "identity:disclose" });
      assert.equal(ok.status, 200, await ok.clone().text());
      assert.equal((await s.stored("/a/b")).for, "bob");
    });

    it("an anonymous caller gets a refusal and nothing is written", async (t) => {
      const s = await start(t, mount, { pairwiseKey: KEY });
      const res = await s.send("/act/a/b:other", {});
      assert.equal(s.seen.reached, 1, "the verb ran (the intercept fired)");
      assert.equal(res.status, 401, await res.clone().text());
      assert.ok(!("for" in (await s.stored("/a/b"))));
    });

    it("a disclosing core needs no consent", async (t) => {
      const s = await start(t, mount, { discloseRealIdentity: true });
      const res = await s.send("/act/a/b:other", { "x-as": "bob" });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal((await s.stored("/a/b")).for, "bob");
    });

    for (const [name, identity, want] of [
      ["with identity", { pairwiseKey: KEY }, true],
      ["without identity", undefined, false],
    ] as const) {
      it(`discovery ${name}: object-set-subject is ${want ? "" : "not "}advertised`, async (t) => {
        const s = await start(t, mount, identity);
        const doc = (await (
          await s.send("/.well-known/restact", { "x-as": "bob" }, "GET")
        ).json()) as {
          service: { features: string[] };
        };
        assert.ok(doc.service.features.includes("object-data-access"), "the full tier is bound");
        assert.equal(doc.service.features.includes("object-set-subject"), want);
      });
    }
  });
}
