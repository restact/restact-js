// ADR 0043: a verb that runs on lent authority (below a runs_as=owner switch) reaches only owners its lender chose. The
// lender is the principal of the incoming frame; the choice is the owner each exact edge reached when the calling verb
// was last saved, recorded as callOwners. A definition another principal puts at a declared edge afterwards, or a verb
// that answers an edge which reached nothing, is refused 503 unavailable before it runs. These cells run where
// runsAsLentCompose runs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as texts from "../src/texts.ts";
import { calls } from "./compose.helpers.ts";
import { deploy, discovery, listing, putCode, putPolicy } from "./deploy.helpers.ts";
import { BASE } from "./helpers.ts";
import { act } from "./native.helpers.ts";
import { run } from "./object.helpers.ts";
import { as, type FRig, fRig, OPEN, player, seed, trace, verbAt } from "./runsAsFrame.helpers.ts";
import { assertAdmitted, assertWithheld, thrown } from "./withheld.helpers.ts";

// restactd's text, copied byte for byte (restactd ADR-0197); the constant in texts.ts must equal it.
const REACH =
  "a verb in this request would run with lent authority, but the verb it reaches belongs to another principal that neither lends this authority nor was chosen by the calling verb's owner";
const NOT_OWNER =
  "a composed verb's code was not written by its owner, so it cannot run with lent authority now";
const DELEGATED_CHILD =
  "a composed verb's code was not written with its owner's full authority, so it cannot run with lent authority; its owner saving it again ends this";

const ALICE_SRC = JSON.stringify([["id"]]);
const CAROL_SRC = JSON.stringify([["get", "carol-ran"]]);
const ZED_SRC = JSON.stringify([["get", "zed-ran"]]);
const MALLORY_SRC = JSON.stringify([["get", "mallory-ran"]]);

type Compose = { invoke?: (...a: unknown[]) => unknown };
type Caught = { code: string; message: string };

// A verb whose program is "catch:<route>" composes the route and reports what it was refused with; "leak:<route>"
// lets the refusal out, so the response shows what a root is told. Anything else is a JSON program.
function world(over: Record<string, unknown> = {}, o: Parameters<typeof fRig>[1] = {}) {
  const r = fRig(over, o);
  const ran: string[] = [];
  const play = player();
  r.use(async (obj, c) => {
    ran.push(c.source);
    if (c.source === "throws") {
      return { fail: { code: "script-error", message: thrown(), minted: false } };
    }
    const m = /^(catch|leak):(.*)$/.exec(c.source);
    if (!m) return play(obj, c);
    const compose = (c.opts.imports as { compose?: Compose } | undefined)?.compose;
    const call = () =>
      compose?.invoke?.call(compose, m[2], new Uint8Array(), { remainingMs: 5000 });
    if (m[1] === "leak") return call();
    try {
      await call();
      return { code: "ok", message: "" } satisfies Caught;
    } catch (e) {
      const x = e as { code?: string; message?: string };
      return { code: String(x.code), message: String(x.message) } satisfies Caught;
    }
  });
  return Object.assign(r, { ran });
}
type W = ReturnType<typeof world>;

const dep = async (
  r: FRig,
  route: string,
  src: string,
  by: string,
  query = "",
  kind: "action" | "function" = "action",
) => {
  const res = await deploy(r, route, { as: by, kind, src, ...(query ? { query } : {}) });
  assert.ok(
    res.status === 201 || res.status === 200,
    `deploying ${route} as ${by}: ${await res.clone().text()}`,
  );
};
// The same, open for everyone to run. These cells ask what lent authority reaches, and a callee its owner keeps to itself
// is 403 before that question comes up (L8).
const depPublic = (
  r: FRig,
  route: string,
  src: string,
  by: string,
  query = "",
  kind: "action" | "function" = "action",
) => dep(r, route, src, by, q("exec=public", query), kind);
// A route's anchor object, owned by whoever deploys there (the ancestor guard wants the object to exist).
const anchor = (r: FRig, path: string, owner: string) =>
  seed(r.inner, path, { owner, policy: OPEN, members: {} });
// A verb has no delete route, so the store loses it as a withdrawn deployment would.
const withdraw = async (r: FRig, pattern: string, name: string) => {
  const rec = (await r.innerVerbs.get(pattern, name)) as { version?: string } | undefined;
  assert.equal(await r.innerVerbs.delete?.(pattern, name, String(rec?.version)), true);
};
const q = (...parts: string[]) => parts.filter(Boolean).join("&");
const SWITCH = "runs_as=owner";

// The callee's own program ran, whoever it ran as: the runner was handed that source.
const ranIt = (r: W, src: string) => r.ran.includes(src);
const caught = async (r: W, route: string, by = "bob") => {
  const res = await run(r, route, by);
  assert.equal(res.status, 200, JSON.stringify(res.out));
  return res.out as Caught;
};
const record = (r: FRig, route: string) => {
  const i = route.lastIndexOf(":");
  return r.innerVerbs.get(route.slice(0, i), route.slice(i + 1)) as Promise<
    Record<string, unknown> | undefined
  >;
};
const owners = async (r: FRig, route: string) =>
  (await record(r, route))?.callOwners as Record<string, unknown> | undefined;

// alice's ws/{id}:render, then her owner-run r (catching) and u (leaking) that declare ws/1:render. /ws/1 is carol's.
async function shadowWorld(over: Record<string, unknown> = {}, o: Parameters<typeof fRig>[1] = {}) {
  const r = world(over, o);
  await seed(r.inner, "/ws", { owner: "alice", policy: OPEN, members: {} });
  await seed(r.inner, "/ws/1", { owner: "carol", policy: OPEN, members: {} });
  await depPublic(r, "ws/{id}:render", ALICE_SRC, "alice");
  await deployCallers(r, "ws/1:render");
  return r;
}
const deployCallers = async (r: W, edge: string) => {
  await depPublic(r, "a/r:v", `catch:${edge}`, "alice", q(SWITCH, calls(edge)));
  await depPublic(r, "a/u:v", `leak:${edge}`, "alice", q(SWITCH, calls(edge)));
};
const carolShadow = (r: W) => depPublic(r, "ws/1:render", CAROL_SRC, "carol");

describe("L1: a shadowing definition below a switch", () => {
  it("is refused 503 unavailable with the fixed detail, and carol's code does not run", async () => {
    const r = await shadowWorld();
    assert.deepEqual(
      await caught(r, "a/r:v"),
      { code: "ok", message: "" },
      "alice's own runs first",
    );
    assert.ok(!ranIt(r, CAROL_SRC));
    await carolShadow(r);
    const c = await caught(r, "a/r:v");
    assert.equal(c.code, "unavailable");
    assert.equal(c.message, REACH, "the compose error carries the fixed detail");
    assert.ok(!ranIt(r, CAROL_SRC), "carol's code ran nothing");
  });
  it("answers a root that lets the refusal out with 503, the detail starting with the fixed text, no Retry-After", async () => {
    const r = await shadowWorld();
    await carolShadow(r);
    const res = await r.call("POST", "/a/u:v", { as: "bob", body: "x" });
    assert.equal(res.status, 503, await res.clone().text());
    const b = (await res.json()) as Record<string, unknown>;
    assert.equal(b.restact_code, "unavailable");
    assert.ok(String(b.detail).startsWith(REACH), String(b.detail));
    assert.equal(res.headers.get("retry-after"), null);
    assert.ok(!ranIt(r, CAROL_SRC), "nothing of carol's ran");
  });
  it("controls: carol's shadow called directly runs; deleting it restores alice's; restoring it refuses again", async () => {
    const r = await shadowWorld();
    await carolShadow(r);
    assert.equal((await run(r, "ws/1:render", "carol")).status, 200);
    assert.ok(ranIt(r, CAROL_SRC), "called directly it runs");
    await withdraw(r, "ws/1", "render");
    assert.deepEqual(await caught(r, "a/r:v"), { code: "ok", message: "" });
    await carolShadow(r);
    assert.equal((await caught(r, "a/r:v")).message, REACH);
  });
});

describe("L2: the calling verb's owner vouches by saving it again", () => {
  it("a redeploy of r through POST /modules, with the shadow in place, runs carol's", async () => {
    const r = await shadowWorld();
    await carolShadow(r);
    assert.equal((await caught(r, "a/r:v")).code, "unavailable");
    await depPublic(r, "a/r:v", "catch:ws/1:render", "alice", q(SWITCH, calls("ws/1:render")));
    assert.deepEqual(await caught(r, "a/r:v"), { code: "ok", message: "" });
    assert.ok(ranIt(r, CAROL_SRC), "carol's ran with alice's lent authority, as alice chose");
  });
  it("alice's PUT :code of the same bytes vouches the same way", async () => {
    const r = await shadowWorld();
    await carolShadow(r);
    assert.equal((await caught(r, "a/r:v")).code, "unavailable");
    const res = await putCode(r, "/a/r:v", { as: "alice", src: "catch:ws/1:render" });
    assert.ok(res.status < 300, await res.clone().text());
    assert.deepEqual(await caught(r, "a/r:v"), { code: "ok", message: "" });
  });
});

describe("L3: an edge that reached nothing at deploy", () => {
  it("pins no one: alice's later definition runs, carol's later one is refused", async () => {
    const r = world();
    await seed(r.inner, "/ws2", { owner: "alice", policy: OPEN, members: {} });
    await seed(r.inner, "/ws2/1", { owner: "carol", policy: OPEN, members: {} });
    await deployCallers(r, "ws2/1:render");
    await depPublic(r, "ws2/{id}:render", ALICE_SRC, "alice");
    assert.deepEqual(await caught(r, "a/r:v"), { code: "ok", message: "" }, "the lender's own");
    await depPublic(r, "ws2/1:render", CAROL_SRC, "carol");
    const c = await caught(r, "a/r:v");
    assert.deepEqual([c.code, c.message], ["unavailable", REACH]);
    assert.ok(!ranIt(r, CAROL_SRC));
    await depPublic(r, "a/r:v", "catch:ws2/1:render", "alice", q(SWITCH, calls("ws2/1:render")));
    assert.deepEqual(
      await caught(r, "a/r:v"),
      { code: "ok", message: "" },
      "saved again, it vouches",
    );
  });
});

describe("L4: a library pinned at deploy", () => {
  it("carol's lib/f:fmt runs, and keeps running after carol's own PUT :code", async () => {
    const r = world();
    await anchor(r, "/lib/f", "carol");
    await verbAt(r, "lib/f:fmt", [["get", "carol-ran"]], { owner: "carol", codeBy: "carol" });
    await depPublic(r, "a/r:v", "catch:lib/f:fmt", "alice", q(SWITCH, calls("lib/f:fmt")));
    assert.deepEqual(await caught(r, "a/r:v"), { code: "ok", message: "" });
    assert.ok(ranIt(r, CAROL_SRC));
    assert.deepEqual(await owners(r, "a/r:v"), { "lib/f:fmt": "carol" }, "pinned at r's deploy");
    r.ran.length = 0;
    const put = await putCode(r, "/lib/f:fmt", { as: "carol", src: CAROL_SRC });
    assert.ok(put.status < 300, await put.clone().text());
    assert.deepEqual(await caught(r, "a/r:v"), { code: "ok", message: "" });
    assert.ok(ranIt(r, CAROL_SRC), "still carol's");
  });
  it("a more specific definition zed adds keeps running: the pin records the owner, not the definition", async () => {
    const r = world();
    await anchor(r, "/lib", "carol");
    await anchor(r, "/lib/f", "carol");
    await depPublic(r, "lib/{id}:fmt", CAROL_SRC, "carol");
    await depPublic(r, "a/r:v", "catch:lib/f:fmt", "alice", q(SWITCH, calls("lib/f:fmt")));
    assert.deepEqual(await owners(r, "a/r:v"), { "lib/f:fmt": "carol" });
    assert.deepEqual(await caught(r, "a/r:v"), { code: "ok", message: "" });
    r.ran.length = 0;
    const DEEPER = JSON.stringify([["get", "carol-deeper"]]);
    await depPublic(r, "lib/f:fmt", DEEPER, "carol");
    assert.deepEqual(await caught(r, "a/r:v"), { code: "ok", message: "" });
    assert.ok(ranIt(r, DEEPER), "the deeper definition ran");
  });
});

describe("L5a: a code write drops a pin whose edge now reaches nothing", () => {
  it("a grantee's pin on his own shadow does not survive the owner's PUT :code", async () => {
    const r = world();
    await seed(r.inner, "/ws3", { owner: "alice", policy: OPEN, members: {} });
    await seed(r.inner, "/ws3/1", { owner: "bob", policy: OPEN, members: {} });
    const EDGE = "ws3/1:x";
    await depPublic(r, "a/c:v", `leak:${EDGE}`, "alice", calls(EDGE));
    await depPublic(r, "a/r:v", "catch:a/c:v", "alice", q(SWITCH, calls("a/c:v")));
    const res = await putPolicy(r, "/a/c:v", { execute: ["public"], write: ["owner", "sub:bob"] });
    assert.ok(res.status < 300, await res.clone().text());
    await depPublic(r, EDGE, CAROL_SRC, "bob");
    await dep(r, "a/c:v", `leak:${EDGE}`, "bob", calls(EDGE));
    assert.deepEqual(
      await owners(r, "a/c:v"),
      { [EDGE]: "bob" },
      "the grantee's save pinned himself",
    );
    await withdraw(r, "ws3/1", "x");
    const put = await putCode(r, "/a/c:v", { as: "alice", src: `leak:${EDGE}` });
    assert.ok(put.status < 300, await put.clone().text());
    assert.deepEqual((await owners(r, "a/c:v")) ?? {}, {}, "the edge reaches nothing now");
    await depPublic(r, EDGE, CAROL_SRC, "bob");
    const c = await caught(r, "a/r:v");
    assert.deepEqual([c.code, c.message], ["unavailable", REACH]);
    assert.ok(!ranIt(r, CAROL_SRC));
  });
});

describe("L5: pins are per record, and they chain through exact edges", () => {
  it("a caller-run c below the switch has its own shadowed edge refused at c's call", async () => {
    const r = world();
    await seed(r.inner, "/ws", { owner: "alice", policy: OPEN, members: {} });
    await seed(r.inner, "/ws/1", { owner: "carol", policy: OPEN, members: {} });
    await depPublic(r, "ws/{id}:render", ALICE_SRC, "alice");
    await depPublic(r, "a/c:v", "catch:ws/1:render", "alice", calls("ws/1:render"));
    await depPublic(r, "a/r:v", "catch:a/c:v", "alice", q(SWITCH, calls("a/c:v")));
    await depPublic(r, "ws/1:render", CAROL_SRC, "carol");
    const t = await caught(r, "a/r:v");
    assert.equal(t.code, "ok", "r reaches alice's own c");
    assert.ok(!ranIt(r, CAROL_SRC), "c's call of the shadow was refused");
  });
  it("r pinning zed for lib/f:fmt does not pin it for c, which names it with no pin of its own", async () => {
    const r = world();
    await verbAt(r, "lib/f:fmt", [["get", "zed-ran"]], { owner: "zed", codeBy: "zed" });
    // c is alice's, deployed before lib/f:fmt existed in her view: her record pins nothing for it.
    await verbAt(r, "a/c:v", [["call", "lib/f:fmt"]], {
      owner: "alice",
      codeBy: "alice",
      pins: {},
    });
    await depPublic(r, "a/r:v", "catch:a/c:v", "alice", q(SWITCH, calls("a/c:v")));
    const res = await run(r, "a/r:v", "bob");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.ok(!ranIt(r, ZED_SRC), "zed's lib was refused at c's call");
  });
  it("zed's lib, pinned by r, runs mallory's m:x that zed's own record pinned", async () => {
    const r = world();
    await verbAt(r, "m:x", [["get", "mallory-ran"]], { owner: "mallory", codeBy: "mallory" });
    // zed's record, as his own deploy wrote it: the edge reached mallory's verb.
    await verbAt(r, "lib/f:fmt", [["call", "m:x"]], {
      owner: "zed",
      codeBy: "zed",
      pins: { "m:x": "mallory" },
    });
    await depPublic(r, "a/r:v", "catch:lib/f:fmt", "alice", q(SWITCH, calls("lib/f:fmt")));
    assert.deepEqual(await caught(r, "a/r:v"), { code: "ok", message: "" });
    assert.ok(ranIt(r, MALLORY_SRC), "the pin chains through zed's record");
  });
});

describe("L6: exemptions", () => {
  it("a shadow that itself runs as its owner runs as carol, not refused here", async () => {
    const r = await shadowWorld();
    await depPublic(r, "ws/1:render", CAROL_SRC, "carol", SWITCH);
    assert.deepEqual(await caught(r, "a/r:v"), { code: "ok", message: "" });
    assert.ok(ranIt(r, CAROL_SRC));
  });
  const nativeRig = () => {
    const h = { runs: 0 };
    const r = world({
      nativeVerbs: [
        act(
          "a/{id}:f",
          () => {
            h.runs++;
            return new TextEncoder().encode("{}");
          },
          { shadow: "allow" },
        ),
      ],
    });
    return { r, h };
  };
  it("a native callee below the switch runs", async () => {
    const { r, h } = nativeRig();
    await depPublic(r, "a/r:v", "catch:a/n:f", "alice", q(SWITCH, calls("a/n:f")));
    assert.deepEqual(await caught(r, "a/r:v"), { code: "ok", message: "" });
    assert.equal(h.runs, 1);
  });
  it("carol's upload shadowing a native is refused; alice's own shadow of it runs", async () => {
    const { r, h } = nativeRig();
    await seed(r.inner, "/a/c", { owner: "alice", policy: OPEN, members: {} });
    await depPublic(r, "a/r:v", "catch:a/c:f", "alice", q(SWITCH, calls("a/c:f")));
    await depPublic(r, "a/c:f", CAROL_SRC, "carol");
    const c = await caught(r, "a/r:v");
    assert.deepEqual([c.code, c.message], ["unavailable", REACH]);
    assert.ok(!ranIt(r, CAROL_SRC));
    await withdraw(r, "a/c", "f");
    await depPublic(r, "a/c:f", ALICE_SRC, "alice");
    assert.deepEqual(await caught(r, "a/r:v"), { code: "ok", message: "" });
    assert.equal(h.runs, 0, "the native handler never ran");
  });
});

describe("L7: a native caller pins no one", () => {
  async function chain(callee: "zed" | "alice") {
    const got: string[] = [];
    const h = async (c: { compose: (r: string) => Promise<unknown> }) => {
      try {
        await c.compose("a/c:w");
        got.push("ok");
      } catch (e) {
        got.push((e as { code?: string })?.code ?? String(e));
      }
      return new TextEncoder().encode(JSON.stringify({ codes: ["ok"] }));
    };
    const r = world({
      nativeVerbs: [act("a/n:f", h as never, { calls: [{ route: "a/c:w", kind: "action" }] })],
    });
    await seed(r.inner, "/a/c", { owner: "alice", policy: OPEN, members: {} });
    await verbAt(r, "a/c:w", [["set", "m", "ran"]], { owner: callee, codeBy: callee });
    await depPublic(r, "a/r:v", "catch:a/n:f", "alice", q(SWITCH, calls("a/n:f")));
    await run(r, "a/r:v", "bob");
    return got;
  }
  it("a native frame below the switch composing zed's verb is refused", async () => {
    assert.deepEqual(await chain("zed"), ["unavailable"]);
  });
  it("control: the same native frame composing alice's verb runs it", async () => {
    assert.deepEqual(await chain("alice"), ["ok"]);
  });
});

describe("L8: order against the other refusals", () => {
  it("a shadow whose execute is owner-only is 403 forbidden, not the reach detail", async () => {
    const r = await shadowWorld();
    await dep(r, "ws/1:render", CAROL_SRC, "carol", "exec=owner");
    const c = await caught(r, "a/r:v");
    assert.equal(c.code, "forbidden", JSON.stringify(c));
    assert.notEqual(c.message, REACH);
  });
  it("a shadow whose code a grantee wrote answers the reach refusal, not the not-owner one", async () => {
    const r = await shadowWorld();
    await verbAt(r, "ws/1:render", [["get", "grantee"]], { owner: "carol", codeBy: "bob" });
    const c = await caught(r, "a/r:v");
    assert.deepEqual([c.code, c.message], ["unavailable", REACH]);
    assert.notEqual(c.message, NOT_OWNER);
  });
  it("a shadow written under a delegation answers the reach refusal, not delegation-bound", async () => {
    const r = await shadowWorld();
    const delegated = as("carol", { claims: { act: '{"sub":"svc"}' } });
    await depPublic(r, "ws/1:render", CAROL_SRC, delegated);
    const c = await caught(r, "a/r:v");
    assert.deepEqual([c.code, c.message], ["unavailable", REACH]);
    assert.notEqual(c.message, DELEGATED_CHILD);
  });
});

describe("L9: no lent authority, no check", () => {
  it("a caller-run parent runs carol's shadow", async () => {
    const r = await shadowWorld();
    await depPublic(r, "a/p:v", "catch:ws/1:render", "alice", calls("ws/1:render"));
    await carolShadow(r);
    assert.deepEqual(await caught(r, "a/p:v"), { code: "ok", message: "" });
    assert.ok(ranIt(r, CAROL_SRC));
  });
  it("a root reached through /mcp call_action with no switch runs it", async () => {
    const r = await shadowWorld({ mcp: true });
    await carolShadow(r);
    const res = await r.core.fetch(
      new Request(`http://localhost${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "bob" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "call_action", arguments: { route: "ws/1:render" } },
        }),
      }),
      {},
      null,
    );
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok(ranIt(r, CAROL_SRC));
  });
});

describe("L10: callOwners is written beside the edges", () => {
  it("deploy records the owner each resolved edge reached, and nothing for an unresolved one", async () => {
    const r = world();
    await depPublic(r, "ws/{id}:render", ALICE_SRC, "alice");
    await depPublic(
      r,
      "a/r:v",
      "catch:ws/1:render",
      "alice",
      q(SWITCH, calls("ws/1:render", "none:there")),
    );
    assert.deepEqual(await owners(r, "a/r:v"), { "ws/1:render": "alice" });
  });
  it("a null-owned callee gets no entry", async () => {
    const r = world();
    await verbAt(r, "n/x:v", [["id"]], { owner: null, codeBy: null });
    await depPublic(r, "a/r:v", "catch:n/x:v", "alice", q(SWITCH, calls("n/x:v")));
    assert.deepEqual((await owners(r, "a/r:v")) ?? {}, {});
    assert.notEqual(await record(r, "a/r:v"), undefined);
  });
  it("an edge that resolves to the verb being deployed records the deployer", async () => {
    const r = world();
    await depPublic(r, "ws/{id}:x", ALICE_SRC, "alice", calls("ws/7:x"));
    assert.deepEqual(await owners(r, "ws/{id}:x"), { "ws/7:x": "alice" });
  });
  it("records are written whether or not runsAsOwner is on", async () => {
    const r = world({ runsAsOwner: false });
    await depPublic(r, "ws/{id}:render", ALICE_SRC, "alice");
    await depPublic(r, "a/r:v", "catch:ws/1:render", "alice", calls("ws/1:render"));
    assert.deepEqual(await owners(r, "a/r:v"), { "ws/1:render": "alice" });
  });
  it("a policy write keeps it", async () => {
    const r = await shadowWorld();
    const res = await putPolicy(r, "/a/r:v", { execute: ["public"], write: ["owner"] });
    assert.ok(res.status < 300, await res.clone().text());
    assert.deepEqual(await owners(r, "a/r:v"), { "ws/1:render": "alice" });
  });
  it("PUT :code re-records it from the edges as they stand now", async () => {
    const r = await shadowWorld();
    await carolShadow(r);
    const res = await putCode(r, "/a/r:v", { as: "alice", src: "catch:ws/1:render" });
    assert.ok(res.status < 300, await res.clone().text());
    assert.deepEqual(await owners(r, "a/r:v"), { "ws/1:render": "carol" });
  });
  it("a replacement that omits calls drops it", async () => {
    const r = await shadowWorld();
    assert.deepEqual(await owners(r, "a/r:v"), { "ws/1:render": "alice" }, "recorded first");
    await depPublic(r, "a/r:v", ALICE_SRC, "alice", SWITCH);
    assert.deepEqual((await owners(r, "a/r:v")) ?? {}, {});
  });
});

describe("L11: a record without usable pins fails closed", () => {
  const BAD: [string, unknown][] = [
    ["absent", undefined],
    ["an array", [{ "ws/1:render": "carol" }]],
    ["a number", 7],
    ["a non-string value", { "ws/1:render": 5 }],
    ["a null value", { "ws/1:render": null }],
  ];
  for (const [what, pins] of BAD) {
    it(`${what}: carol's callee is refused, the lender's own runs`, async () => {
      const r = await shadowWorld();
      const decl = { callGraph: [{ verb: "ws/1:render", kind: "action" }] };
      const mk = (route: string) =>
        verbAt(r, route, [["call", "ws/1:render"]], { runs: true, pins, decl });
      await carolShadow(r);
      await mk("a/old:v");
      const refused = await run(r, "a/old:v", "bob");
      assert.equal(refused.status, 200, JSON.stringify(refused.out));
      assert.deepEqual(trace(refused.out).codes, ["unavailable"], JSON.stringify(refused.out));
      assert.ok(!ranIt(r, CAROL_SRC));
      await run(r, "ws/1:render", "carol");
      assert.ok(ranIt(r, CAROL_SRC), "control: direct call still runs");
      // The lender's own callee, with the same record, runs.
      await withdraw(r, "ws/1", "render");
      await depPublic(r, "ws/1:render", ALICE_SRC, "alice");
      r.ran.length = 0;
      const own = await run(r, "a/old:v", "bob");
      assert.deepEqual(trace(own.out).codes, ["ok"], JSON.stringify(own.out));
    });
  }
  it("an inherited key is no pin", async () => {
    const r = await shadowWorld();
    const pins = Object.create({ "ws/1:render": "carol" });
    await carolShadow(r);
    await verbAt(r, "a/old:v", [["call", "ws/1:render"]], {
      runs: true,
      pins,
      decl: { callGraph: [{ verb: "ws/1:render", kind: "action" }] },
    });
    const res = await run(r, "a/old:v", "bob");
    assert.deepEqual(trace(res.out).codes, ["unavailable"], JSON.stringify(res.out));
  });
  it("a throwing getter is a failed store read: 503, and nothing runs", async () => {
    const st = { hits: 0 };
    const wrap = (v: import("../src/index.ts").VerbStore): import("../src/index.ts").VerbStore => ({
      ...v,
      get: async (p, n) => {
        const rec = await v.get(p, n);
        if (!rec || n !== "v" || p !== "a/u") return rec;
        return Object.defineProperty({ ...rec }, "callOwners", {
          enumerable: true,
          get() {
            st.hits++;
            throw new Error("store read failed");
          },
        });
      },
    });
    const r = await shadowWorld({}, { verbs: wrap });
    await carolShadow(r);
    const res = await r.call("POST", "/a/u:v", { as: "bob", body: "x" });
    assert.equal(res.status, 503, await res.clone().text());
    assert.ok(st.hits > 0, "the member was read");
    assert.ok(!ranIt(r, CAROL_SRC), "nothing of carol's ran");
  });
});

describe("L12: callOwners is shown nowhere", () => {
  it("not in discovery, meta, the deploy body, policy, MCP list_verbs or the executor context", async () => {
    const r = await shadowWorld({ mcp: true });
    await carolShadow(r);
    assert.equal((await putPolicy(r, "/a/r:v", { read: ["public"] })).status, 200);
    const seen: string[] = [];
    seen.push(JSON.stringify(await listing(r, "alice")));
    seen.push(await (await discovery(r, "bob")).text());
    for (const as of ["alice", "bob"]) {
      seen.push(await (await r.call("GET", "/a/r:v/meta", { as })).text());
    }
    seen.push(await (await r.call("GET", "/a/r:v/policy", { as: "alice" })).text());
    const re = await deploy(r, "a/r:v", {
      as: "alice",
      src: "catch:ws/1:render",
      query: q(SWITCH, calls("ws/1:render")),
    });
    assert.equal(re.status, 200, "a replacement");
    seen.push(await re.text());
    const mcp = await r.core.fetch(
      new Request(`http://localhost${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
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
    seen.push(await mcp.text());
    await caught(r, "a/r:v");
    const ctxs = r.calls.map((c) => {
      const id = (c.opts as { correlationId?: string }).correlationId;
      return JSON.stringify(
        (r.core as unknown as { executorContext(id: string): unknown }).executorContext(
          id as string,
        ),
      );
    });
    seen.push(...ctxs);
    // The record must hold it for the check to mean anything.
    assert.notEqual(await owners(r, "a/r:v"), undefined, "the record carries callOwners");
    for (const s of seen) assert.ok(!s.includes("callOwners"), s.slice(0, 300));
  });
});

describe("L15: the constant", () => {
  it("LENT_REACH is restactd's sentence byte for byte", () => {
    assert.equal((texts as Record<string, unknown>).LENT_REACH, REACH);
  });
});

describe("the message of a verb that failed below a switch further down the tree (ADR 0045)", () => {
  // bob calls alice's caller-run root, which calls her owner-run a/m:v, which calls carol's throwing a/g:v.
  async function failing() {
    const r = world();
    await anchor(r, "/a", "alice");
    await anchor(r, "/a/g", "carol");
    await depPublic(r, "a/g:v", "throws", "carol");
    await depPublic(r, "a/m:v", "leak:a/g:v", "alice", q(SWITCH, calls("a/g:v")));
    await depPublic(r, "a/root:v", "leak:a/m:v", "alice", calls("a/m:v"));
    const grant = await putPolicy(
      r,
      "/a/g:v",
      { execute: ["public"], write: ["owner", "sub:alice", "sub:bob"] },
      "carol",
    );
    assert.equal(grant.status, 200, await grant.clone().text());
    return r;
  }
  const post = (r: W, route: string, by: string) =>
    r.call("POST", `/${route}`, { as: by, body: "x" });

  it("is told to the failed verb's owner, and never to the lender or a write grantee", async () => {
    const r = await failing();
    await assertWithheld(await post(r, "a/root:v", "alice"));
    await assertWithheld(await post(r, "a/root:v", "bob"));
    await assertAdmitted(await post(r, "a/root:v", "carol"), "a/g:v");
    // Called directly it runs on nobody's lent authority, so the grantee is told.
    await assertAdmitted(await post(r, "a/g:v", "bob"), "a/g:v");
  });
});
