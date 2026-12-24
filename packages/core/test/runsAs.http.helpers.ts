// ADR 0038 over a real socket through an adapter, so the shared core logic is exercised through Hono and Express alike:
// each adapter's test file passes its own mount. A verb's source names what it does: "write" sets a property on its
// bound object, "who" answers its identity subject.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { type Core, createCore, memoryStore, type Principal } from "../src/index.ts";
import { outErr, outOk, type StubCall, stubRunner } from "./helpers.ts";
import { expectedPairwise, KEY } from "./identity.helpers.ts";

const BASE = "/restact";
export type Mount = (core: Core) => Promise<{ origin: string; close(): Promise<void> }>;
type Obj = Record<string, ((...a: unknown[]) => unknown) | undefined>;
type Idn = Record<string, (() => unknown) | undefined>;
const OWNER_ONLY = "this verb runs as its owner; only its owner may replace it";
const CODE_DETAIL =
  "a delegated credential may not replace the code of a verb that runs as its owner";
const POLICY_DETAIL =
  "a delegated credential may not change the policy of a verb that runs as its owner";

function runner(seen: { reached: number }) {
  const s = stubRunner((c: StubCall) => {
    seen.reached++;
    const imports = c.opts.imports as { object?: Obj; identity?: Idn } | undefined;
    if (c.source === "who") return outOk(String(imports?.identity?.subject?.()));
    try {
      imports?.object?.set?.("n", { tag: "text", val: "hi" });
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

async function start(t: TestContext, mount: Mount, runsAsOwner: boolean) {
  const m = memoryStore();
  const seen = { reached: 0 };
  const core = createCore({
    basePath: BASE,
    runner: runner(seen),
    etagKey: "k".repeat(32),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    identity: { pairwiseKey: KEY },
    // Implicit, so a write grantee reaches the replacement check instead of the anchor's owner rule (ADR 0027).
    objectBinding: "implicit",
    ...(runsAsOwner ? { runsAsOwner: true } : {}),
    principal: {
      configured: true,
      identityFields: ["authorization", "x-as", "x-act"],
      challenge: 'Bearer realm="restact"',
      authenticate: (req) => {
        const as = req.headers.get("x-as");
        const principal: Principal = {
          sub: as === null || as === "" ? null : as,
          roles: [],
          groups: [],
          scopes: [],
          // An act claim is what makes a credential delegated (no full-authority mark).
          claims: new Map(req.headers.get("x-act") === null ? [] : [["act", '{"sub":"svc"}']]),
        };
        return Promise.resolve({ principal });
      },
    },
  } as Parameters<typeof createCore>[0]);
  const srv = await mount(core);
  t.after(() => srv.close());
  // alice owns the anchor, so she may deploy under it, and only she may write it.
  await m.objects.putObject?.(
    "/a/b",
    { owner: "alice", members: {}, policy: { read: ["public"], write: ["owner"] } },
    null,
  );
  const send = (as: string, method: string, path: string, init: RequestInit = {}) =>
    fetch(`${srv.origin}${BASE}/act${path}`, {
      ...init,
      method,
      headers: { "x-as": as, ...(init.headers as Record<string, string>) },
    });
  const deploy = (as: string, route: string, source: string, query = "") =>
    send(
      as,
      "POST",
      `/modules?verb=${encodeURIComponent(route)}&kind=action${query ? `&${query}` : ""}`,
      {
        headers: { "content-type": "text/javascript" },
        body: source,
      },
    );
  const discover = (as: string) =>
    fetch(`${srv.origin}${BASE}/.well-known/restact`, { headers: { "x-as": as } });
  const stored = async () =>
    (await m.objects.getObject("/a/b"))?.members as Record<string, unknown>;
  return { send, deploy, discover, stored, seen };
}

export function runsAsSuite(label: string, mount: Mount) {
  describe(`${label}: runs as owner (ADR 0038)`, () => {
    it("bob's call of alice's opted-in verb writes the object only alice may write", async (t) => {
      const s = await start(t, mount, true);
      const dep = await s.deploy("alice", "a/b:w", "write", "runs_as=owner&exec=public");
      assert.equal(dep.status, 201, await dep.clone().text());
      const res = await s.send("bob", "POST", "/a/b:w", { body: "x" });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(s.seen.reached, 1, "the verb ran (the intercept fired)");
      assert.equal((await s.stored()).n, "hi");
    });

    it("control: a verb that runs as its caller is refused bob's write, and nothing is stored", async (t) => {
      const s = await start(t, mount, true);
      assert.equal(
        (await s.deploy("alice", "a/b:p", "write", "runs_as=caller&exec=public")).status,
        201,
      );
      const res = await s.send("bob", "POST", "/a/b:p", { body: "x" });
      assert.equal(s.seen.reached, 1, "the verb ran (the intercept fired)");
      assert.equal(res.status, 403, await res.clone().text());
      assert.ok(!("n" in (await s.stored())));
    });

    it("the verb reads alice's identifier, and bob's appears nowhere in the answer", async (t) => {
      const s = await start(t, mount, true);
      assert.equal(
        (await s.deploy("alice", "a/b:who", "who", "runs_as=owner&exec=public")).status,
        201,
      );
      const res = await s.send("bob", "POST", "/a/b:who", { body: "x" });
      const text = await res.text();
      assert.equal(res.status, 200, text);
      assert.equal(text, expectedPairwise("alice", "alice"));
      assert.ok(!text.includes(expectedPairwise("alice", "bob")));
    });

    it("discovery advertises the token and lists runsAs owner, meta agrees, and neither shows the subject that opted in", async (t) => {
      const s = await start(t, mount, true);
      assert.equal(
        (await s.deploy("alice", "a/b:w", "write", "runs_as=owner&exec=public")).status,
        201,
      );
      const opened = await s.send("alice", "PUT", "/a/b:w/policy", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ read: ["public"] }),
      });
      assert.equal(opened.status, 200, await opened.clone().text());
      const text = await (await s.discover("bob")).text();
      const doc = JSON.parse(text) as {
        service: { features: string[] };
        verbs: { route: string; verb: Record<string, unknown> }[];
      };
      assert.ok(doc.service.features.includes("runs-as-owner"));
      assert.equal(
        doc.verbs.find((v) => v.route.replace(/^\//, "") === "a/b:w")?.verb.runsAs,
        "owner",
      );
      const meta = await (await s.send("bob", "GET", "/a/b:w/meta")).text();
      assert.equal((JSON.parse(meta) as { verb: Record<string, unknown> }).verb.runsAs, "owner");
      for (const body of [text, meta]) assert.ok(!body.includes("runsAsBy"), body);
    });

    it("refusals over HTTP: a grantee's replacement is 403, a bad value is 400 naming runs_as", async (t) => {
      const s = await start(t, mount, true);
      assert.equal((await s.deploy("alice", "a/b:w", "write", "runs_as=owner")).status, 201);
      const grant = await s.send("alice", "PUT", "/a/b:w/policy", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ write: ["sub:bob"] }),
      });
      assert.equal(grant.status, 200, await grant.clone().text());
      const replace = await s.deploy("bob", "a/b:w", "write", "runs_as=owner");
      assert.equal(replace.status, 403, await replace.clone().text());
      assert.equal(((await replace.json()) as { detail: string }).detail, OWNER_ONLY);
      const code = await s.send("bob", "PUT", "/a/b:w/code", {
        headers: { "content-type": "text/javascript" },
        body: "write",
      });
      assert.equal(code.status, 403, await code.clone().text());
      const bad = await s.deploy("alice", "a/b:x", "write", "runs_as=other");
      assert.equal(bad.status, 400);
      const b = (await bad.json()) as { errors?: { source?: { parameter?: string } }[] };
      assert.equal(b.errors?.[0]?.source?.parameter, "runs_as");
    });

    it("the owner's delegated credential is 403 delegation-bound on :code and :policy, and bob's call still writes", async (t) => {
      const s = await start(t, mount, true);
      assert.equal(
        (await s.deploy("alice", "a/b:w", "write", "runs_as=owner&exec=public")).status,
        201,
      );
      const code = await s.send("alice", "PUT", "/a/b:w/code", {
        headers: { "content-type": "text/javascript", "x-act": "svc" },
        body: "who",
      });
      assert.equal(code.status, 403, await code.clone().text());
      const cb = (await code.json()) as { restact_code?: string; detail?: string };
      assert.equal(cb.restact_code, "delegation-bound");
      assert.equal(cb.detail, CODE_DETAIL);
      const pol = await s.send("alice", "PUT", "/a/b:w/policy", {
        headers: { "content-type": "application/json", "x-act": "svc" },
        body: JSON.stringify({ execute: ["owner"] }),
      });
      assert.equal(pol.status, 403, await pol.clone().text());
      const pb = (await pol.json()) as { restact_code?: string; detail?: string };
      assert.equal(pb.restact_code, "delegation-bound");
      assert.equal(pb.detail, POLICY_DETAIL);
      // The stored code is still "write": bob's call sets the property, it does not answer a subject.
      const run = await s.send("bob", "POST", "/a/b:w", { body: "x" });
      assert.equal(run.status, 200, await run.clone().text());
      assert.equal(await run.text(), "done");
      assert.equal((await s.stored()).n, "hi");
    });

    it("a delegated deploy of runs_as=owner is 403 delegation-bound over HTTP, and nothing is stored", async (t) => {
      const s = await start(t, mount, true);
      const res = await s.send(
        "alice",
        "POST",
        "/modules?verb=a%2Fb%3Aw&kind=action&runs_as=owner",
        {
          headers: { "content-type": "text/javascript", "x-act": "svc" },
          body: "write",
        },
      );
      assert.equal(res.status, 403, await res.clone().text());
      assert.equal(
        ((await res.json()) as { restact_code?: string }).restact_code,
        "delegation-bound",
      );
      assert.equal((await s.send("alice", "POST", "/a/b:w", { body: "x" })).status, 404);
    });

    it("with the option off, runs_as is 400 and discovery has no token", async (t) => {
      const s = await start(t, mount, false);
      const res = await s.deploy("alice", "a/b:w", "write", "runs_as=owner");
      assert.equal(res.status, 400, await res.clone().text());
      const b = (await res.json()) as { errors?: { source?: { parameter?: string } }[] };
      assert.equal(b.errors?.[0]?.source?.parameter, "runs_as");
      const doc = (await (await s.discover("bob")).json()) as { service: { features: string[] } };
      assert.ok(!doc.service.features.includes("runs-as-owner"));
    });
  });
}
