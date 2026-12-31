// #396: the verb-owned-by-caller token and the ownedByCaller member (restact#242). The member is true only when the
// caller is the owner and nobody else has written the verb's code or declarations since.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbRecord } from "../src/index.ts";
import { replaced } from "../src/verbRecord.ts";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import {
  deploy,
  discovery,
  listing,
  putCode,
  putPolicy,
  ROUTE,
  routeOf,
  SRC2,
  stored,
  VERB,
} from "./deploy.helpers.ts";
import { BASE, keepStrict } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { COMPONENT, ENV_SHA2, envelope, spyPuts, steerStore, wasmRig } from "./wasm.helpers.ts";

const TOKEN = "verb-owned-by-caller";
// An explicit write list replaces the default, so the owner is named to keep writing.
const GRANT = { write: ["owner", "sub:bob"] };
// A grantee who does not own the anchor is refused by strict binding; these tests are about the verb's own writers.
const loose = () => rig({ objectBinding: "implicit" });

const owned = async (r: Rig, who: string | null, route = ROUTE) => {
  const e = (await listing(r, who)).find((x) => routeOf(x) === route);
  assert.ok(e, `${route} is listed for ${who ?? "anonymous"}`);
  return e.ownedByCaller;
};

describe("verb-owned-by-caller: the token", () => {
  it("is advertised with a writable VerbStore, and every entry then carries a boolean ownedByCaller", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    const { service } = (await (await discovery(r, "alice")).json()) as {
      service: { features: string[] };
    };
    assert.ok(service.features.includes(TOKEN), TOKEN);
    const entries = await listing(r, "alice");
    assert.ok(entries.length > 0);
    for (const e of entries) assert.equal(typeof e.ownedByCaller, "boolean", e.route);
  });

  it("is absent with a read-only VerbStore, and no entry carries the member", async () => {
    const ro = rig({
      verbs: (v) =>
        keepStrict(
          {
            atomicConditional: true,
            list: v.list.bind(v),
            candidates: (...a) => v.candidates(...a),
            get: v.get.bind(v),
          },
          v,
        ),
    });
    // the wrapper has no put, so the record goes into the inner store
    await putRaw(ro, ROUTE, { policy: { read: ["public"] } });
    const { service } = (await (await discovery(ro, "alice")).json()) as {
      service: { features: string[] };
    };
    assert.ok(!service.features.includes(TOKEN));
    const entries = await listing(ro, "alice");
    assert.ok(entries.length > 0, "the interception fired: there is an entry to check");
    for (const e of entries) assert.ok(!("ownedByCaller" in e), e.route);
  });
});

describe("verb-owned-by-caller: creation", () => {
  it("POST deploy: the owner reads true, another listed caller false, the anonymous caller false", async () => {
    const r = rig();
    assert.equal((await deploy(r, ROUTE, { as: "alice", query: "exec=public" })).status, 201);
    assert.equal(await owned(r, "alice"), true);
    assert.equal(await owned(r, "bob"), false);
    assert.equal(await owned(r, null), false);
  });

  it("PUT code over an inherited verb: the new owner reads true", async () => {
    const r = rig();
    await putRaw(r, "animals:noise", { owner: "bob", codeBy: "bob", policy: { read: "public" } });
    const res = await putCode(r, VERB, { as: "alice" });
    assert.equal(res.status, 201);
    assert.equal(await owned(r, "alice"), true);
    assert.equal(await owned(r, "bob"), false);
  });
});

describe("verb-owned-by-caller: other writers (restact#242)", () => {
  it("a write-grantee's code PUT turns the owner's member false; the owner's own code PUT turns it true", async () => {
    const r = loose();
    await deploy(r, ROUTE, { as: "alice", query: "exec=public" });
    assert.equal((await putPolicy(r, VERB, GRANT, "alice")).status, 200);
    assert.equal(await owned(r, "alice"), true, "policy write keeps true");
    const res = await putCode(r, VERB, { as: "bob", src: SRC2 });
    assert.ok(res.status >= 200 && res.status < 300, `grantee PUT: ${res.status}`);
    assert.equal(await owned(r, "alice"), false, "someone else wrote the code");
    assert.equal(await owned(r, "bob"), false, "a grantee is not the owner");
    assert.ok((await putCode(r, VERB, { as: "alice" })).status < 300);
    assert.equal(await owned(r, "alice"), true, "declarations were never touched by the grantee");
  });

  it("a write-grantee's full deploy sets both writers: the owner's code PUT stays false, their full deploy reads true", async () => {
    const r = loose();
    await deploy(r, ROUTE, { as: "alice" });
    await putPolicy(r, VERB, GRANT, "alice");
    const res = await deploy(r, ROUTE, { as: "bob", src: SRC2 });
    assert.ok(res.status < 300, `grantee deploy: ${res.status}`);
    assert.equal(await owned(r, "alice"), false);
    assert.ok((await putCode(r, VERB, { as: "alice" })).status < 300);
    assert.equal(await owned(r, "alice"), false, "code alone does not restore the declarations");
    assert.ok((await deploy(r, ROUTE, { as: "alice" })).status < 300);
    assert.equal(await owned(r, "alice"), true);
  });

  it("a policy write keeps the writers", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    assert.equal(
      (await putPolicy(r, VERB, { read: ["public"], write: ["owner"] }, "alice")).status,
      200,
    );
    assert.equal(await owned(r, "alice"), true);
  });
});

describe("verb-owned-by-caller: records without recorded writers fail closed", () => {
  it("a stored record with no codeBy/declBy reads false even for its owner", async () => {
    const r = rig();
    await putRaw(r, ROUTE, { owner: "alice", policy: { read: ["public"] } });
    assert.equal(await owned(r, "alice"), false);
  });

  it("the anonymous caller reads false on a verb whose owner is null", async () => {
    const r = rig();
    await putRaw(r, ROUTE, { owner: null, policy: { read: ["public"] } });
    assert.equal(await owned(r, null), false);
    assert.equal(await owned(r, "alice"), false);
  });
});

describe("verb-owned-by-caller: artifact repin keeps the writers", () => {
  it("a record re-pinned on its first call still reads true for the owner", async () => {
    const sp = spyPuts();
    const store = steerStore();
    const r = wasmRig({ artifacts: store.wrap, verbs: sp.wrap });
    const dep = await deploy(r, ROUTE, { as: "alice", ct: "application/wasm", src: COMPONENT });
    assert.equal(dep.status, 201, await dep.clone().text());
    assert.equal(await owned(r, "alice"), true, "true before the repin");
    r.wasm.pin = "pin-fake-2";
    r.wasm.next = () => envelope({ artifactSha256: ENV_SHA2, artifact: new Uint8Array([8, 8]) });
    sp.puts.length = 0;
    const call = await r.call("POST", `/${ROUTE}`, { as: "alice", body: "hi" });
    assert.equal(call.status, 200, await call.clone().text());
    assert.equal(sp.puts.length, 1, "the repin wrote the record, so the test exercises it");
    assert.equal(await owned(r, "alice"), true, "still true after the repin");
  });

  // A repin rewrites the record without a code write, so the full-authority mark must survive it: a wasm child below an
  // owner-run switch is refused when the mark is missing.
  it("a repin keeps codeFullAuthority on a wasm record the owner's full authority wrote", async () => {
    const sp = spyPuts();
    const store = steerStore();
    const r = wasmRig({ artifacts: store.wrap, verbs: sp.wrap });
    const dep = await deploy(r, ROUTE, { as: "alice", ct: "application/wasm", src: COMPONENT });
    assert.equal(dep.status, 201, await dep.clone().text());
    const mark = async () => (await stored(r))[0]?.codeFullAuthority;
    assert.equal(await mark(), true, "the deploy set the mark");
    r.wasm.pin = "pin-fake-2";
    r.wasm.next = () => envelope({ artifactSha256: ENV_SHA2, artifact: new Uint8Array([8, 8]) });
    sp.puts.length = 0;
    const call = await r.call("POST", `/${ROUTE}`, { as: "alice", body: "hi" });
    assert.equal(call.status, 200, await call.clone().text());
    assert.equal(sp.puts.length, 1, "the repin wrote the record, so the test exercises it");
    assert.equal(await mark(), true, "the repin kept the mark");
  });

  it("replaced() keeps codeFullAuthority unless the write carries code", () => {
    const cur = {
      pattern: "a",
      name: "b",
      declarations: { kind: "action" },
      owner: "alice",
      version: "1",
      lang: "text/javascript",
      code: new Uint8Array([1]),
      codeBy: "alice",
      codeFullAuthority: true,
    } satisfies VerbRecord;
    const kept = replaced(cur, { artifactHashes: [{ pin: "p", sha256: "00".repeat(32) }] });
    assert.equal(kept.codeFullAuthority, true);
    const fresh = replaced(cur, { code: new Uint8Array([2]), lang: cur.lang });
    assert.equal(fresh.codeFullAuthority, undefined);
  });

  it("replaced() carries codeBy and declBy through a record rewrite unless overridden", () => {
    const cur = {
      pattern: "a",
      name: "b",
      declarations: { kind: "action" },
      owner: "alice",
      version: "1",
      lang: "text/javascript",
      code: new Uint8Array(),
      codeBy: "alice",
      declBy: "alice",
    } as unknown as VerbRecord;
    const kept = replaced(cur, {
      artifactHashes: [{ pin: "p", sha256: "00".repeat(32) }],
    }) as Record<string, unknown>;
    assert.equal(kept.codeBy, "alice");
    assert.equal(kept.declBy, "alice");
    const over = replaced(cur, { codeBy: "bob" } as never) as Record<string, unknown>;
    assert.equal(over.codeBy, "bob");
    assert.equal(over.declBy, "alice");
  });

  it("replaced() drops codeBy on a code write without one, keeps declBy, and takes an explicit codeBy", () => {
    const cur = {
      pattern: "a",
      name: "b",
      declarations: { kind: "action" },
      owner: "alice",
      version: "1",
      lang: "text/javascript",
      code: new Uint8Array([1]),
      codeBy: "alice",
      declBy: "alice",
    } as unknown as VerbRecord;
    const code = new Uint8Array([2, 3]);
    // A code write that names no author must not inherit the previous author's claim on the new bytes.
    const dropped = replaced(cur, { code, lang: cur.lang }) as Record<string, unknown>;
    assert.equal(dropped.codeBy, undefined);
    assert.equal(dropped.declBy, "alice");
    const named = replaced(cur, { code, codeBy: "bob" } as never) as Record<string, unknown>;
    assert.equal(named.codeBy, "bob");
    assert.equal(named.declBy, "alice");
  });
});

describe("verb-owned-by-caller: MCP list_verbs", () => {
  it("carries the same ownedByCaller member as discovery, true for the owner and false for another caller", async () => {
    const r = rig({ mcp: true });
    await deploy(r, ROUTE, { as: "alice", query: "exec=public" });
    for (const [who, want] of [
      ["alice", true],
      ["bob", false],
      [null, false],
    ] as const) {
      const disc = (await listing(r, who)).map((e) => e.ownedByCaller);
      assert.deepEqual(disc, [want], `discovery ${who}`);
      const res = await r.core.fetch(
        new Request(`http://localhost${BASE}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(who ? { "x-as": who } : {}) },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "list_verbs", arguments: {} },
          }),
        }),
        {},
        null,
      );
      const body = (await res.json()) as {
        result: { structuredContent: { verbs: Record<string, unknown>[] } };
      };
      assert.deepEqual(
        body.result.structuredContent.verbs.map((e) => e.ownedByCaller),
        [want],
        `mcp ${who}`,
      );
    }
  });
});

// restact#242: a write whose author the server did not record counts as another principal's.
describe("verb-owned-by-caller: anonymous writes (provider not configured)", () => {
  // configured:false lets the anonymous principal past refuseAnon; the policy then has to admit it too.
  const open = async () => {
    const r = rig({ configured: false, objectBinding: "implicit" });
    assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
    assert.equal(await owned(r, "alice"), true, "alice owns it before the attack");
    assert.equal((await putPolicy(r, VERB, { write: ["owner", "public"] }, "alice")).status, 200);
    return r;
  };

  it("an anonymous code PUT turns the owner's member false", async () => {
    const r = await open();
    const res = await putCode(r, VERB, { as: null, src: SRC2 });
    assert.equal(res.status, 200, "the anonymous write was admitted, so the test exercises it");
    assert.equal(await owned(r, "alice"), false);
  });

  it("an anonymous POST deploy over an owned verb never leaves the owner reading true on changed code", async () => {
    const r = await open();
    const before = (await stored(r))[0];
    assert.ok(before, "the verb is stored");
    const res = await deploy(r, ROUTE, { as: null, src: SRC2 });
    const after = (await stored(r))[0];
    const changed = after?.version !== before.version;
    // refused (unchanged, still true) or accepted (changed, must read false); never changed and true
    if (changed) assert.equal(await owned(r, "alice"), false, `status ${res.status}`);
    else assert.ok(res.status >= 400, "an unchanged record means the write was refused");
  });
});

describe("verb-owned-by-caller: delegated token", () => {
  // A delegated token authenticates as its subject; the act claim does not make a new owner.
  const delegated = JSON.stringify({ sub: "alice", claims: { act: "agent" } });

  it("a deploy under a delegated token is owned by the subject", async () => {
    const r = rig();
    assert.equal((await deploy(r, ROUTE, { as: delegated, query: "exec=public" })).status, 201);
    assert.equal(await owned(r, "alice"), true, "subject");
    assert.equal(await owned(r, delegated), true, "delegated listing");
    assert.equal(await owned(r, "bob"), false);
  });

  it("a verb alice owns reads true under the delegated token", async () => {
    const r = rig();
    assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
    assert.equal(await owned(r, delegated), true);
  });
});
