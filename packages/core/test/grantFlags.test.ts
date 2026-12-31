// Capability grant flags at deploy (the "Capability grants" paragraph of the draft's "Verb declaration (deployment
// profile)" section, #719). This host implements compose and object; event, llm and webhook are defined by the protocol
// and not implemented here.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type CRig,
  composeRig,
  IN_PROCESS,
  prog,
  refusedDeploy,
  stored,
} from "./compose.helpers.ts";
import { deploy, entryFor, member, putCode } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";

const HOST = "rest-act:plugin/host";
const COMPOSE = "rest-act:plugin/compose";
const OBJECT = "rest-act:plugin/object";
const ABSENT = ["event", "llm", "webhook"] as const;

const dep = (r: CRig, route: string, query: string) =>
  deploy(r, route, { as: "alice", query, src: prog(["out", "x"]) });
const interfacesOf = (o: Record<string, unknown> | undefined) =>
  (member(o, "capabilities") as { interfaces?: unknown } | undefined)?.interfaces;
const shown = async (r: CRig, route: string) => interfacesOf(await entryFor(r, route, "alice"));
const grantsOf = async (r: CRig) => (await stored(r))[0]?.declarations.grants;
const body = async (res: Response) => (await res.json()) as Record<string, unknown>;

describe("deny for a capability this host does not implement", () => {
  for (const cap of ABSENT) {
    it(`${cap}=deny deploys 201 and stores nothing for it`, async () => {
      const r = composeRig();
      const res = await dep(r, "r:v", `${cap}=deny`);
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal(await grantsOf(r), undefined, "there is nothing to withhold");
      assert.deepEqual(await shown(r, "r:v"), [COMPOSE, HOST, OBJECT]);
    });

    it(`${cap}=deny replaces a verb 200`, async () => {
      const r = composeRig();
      assert.equal((await dep(r, "r:v", "")).status, 201);
      const res = await dep(r, "r:v", `${cap}=deny`);
      assert.equal(res.status, 200, await res.clone().text());
    });
  }

  it("one request that denies all five deploys, and the verb holds no gated capability", async () => {
    const r = composeRig();
    const res = await dep(r, "r:v", "compose=deny&object=deny&event=deny&llm=deny&webhook=deny");
    assert.equal(res.status, 201, await res.clone().text());
    assert.deepEqual((await body(res)).imports, []);
    assert.deepEqual(await grantsOf(r), { compose: "deny", object: "deny" });
    assert.deepEqual(await shown(r, "r:v"), [HOST]);
  });

  it("the same request deploys in process, where the host grants no compose", async () => {
    const r = composeRig({ flags: IN_PROCESS });
    const res = await dep(r, "r:v", "compose=deny&object=deny&event=deny&llm=deny&webhook=deny");
    assert.equal(res.status, 201, await res.clone().text());
    assert.deepEqual((await body(res)).imports, []);
  });
});

describe("allow for a capability this host does not implement", () => {
  for (const cap of ABSENT) {
    it(`${cap}=allow is 400 invalid-input naming the parameter and the capability, and deploys nothing`, async () => {
      const r = composeRig();
      const res = await dep(r, "r:v", `${cap}=allow`);
      const b = await assertProblem(res.clone(), 400, "invalid-input");
      assert.match(String(b.detail), new RegExp(`\\b${cap}\\b.*not implement`));
      await refusedDeploy(r, res, 400, "invalid-input", cap);
    });

    it(`${cap}=allow on a replacement is 400 and leaves the stored verb as it was`, async () => {
      const r = composeRig();
      assert.equal((await dep(r, "r:v", "compose=deny")).status, 201);
      const before = await stored(r);
      await assertProblem(await dep(r, "r:v", `${cap}=allow`), 400, "invalid-input");
      assert.deepEqual(await stored(r), before);
    });

    // Only the two exact values are read; anything else is refused rather than read as a grant or as a deny.
    for (const v of ["", "Deny", "DENY", "false", "none", "allow,deny", "deny%20"]) {
      it(`${cap}=${JSON.stringify(v)} is 400 naming ${cap}`, async () => {
        const r = composeRig();
        await refusedDeploy(r, await dep(r, "r:v", `${cap}=${v}`), 400, "invalid-input", cap);
      });
    }

    it(`a repeated ${cap} is 400 naming ${cap}`, async () => {
      const r = composeRig();
      const res = await dep(r, "r:v", `${cap}=deny&${cap}=deny`);
      await refusedDeploy(r, res, 400, "invalid-input", cap);
    });
  }
});

// A host that grants none of compose or object does not implement it either (ADR 0025 section 5).
describe("allow for a capability this host is configured to grant none of", () => {
  it("compose=allow in process is 400 invalid-input naming compose and the capability, and deploys nothing", async () => {
    const r = composeRig({ flags: IN_PROCESS });
    const res = await dep(r, "r:v", "compose=allow");
    const b = await assertProblem(res.clone(), 400, "invalid-input");
    assert.match(String(b.detail), /\bcompose\b.*not implement/);
    await refusedDeploy(r, res, 400, "invalid-input", "compose");
  });

  it("the refusal comes whatever else the request denies", async () => {
    const r = composeRig({ flags: IN_PROCESS });
    const res = await dep(r, "r:v", "object=deny&event=deny&llm=deny&webhook=deny&compose=allow");
    await refusedDeploy(r, res, 400, "invalid-input", "compose");
  });

  it("object=allow stays accepted there, since the host grants object", async () => {
    const r = composeRig({ flags: IN_PROCESS });
    const res = await dep(r, "r:v", "object=allow");
    assert.equal(res.status, 201, await res.clone().text());
    assert.deepEqual((await body(res)).imports, [OBJECT]);
  });
});

describe("the deploy response lists the gated capabilities the verb was granted", () => {
  const rows: [string, string, string[]][] = [
    ["no flag", "", [COMPOSE, OBJECT]],
    ["allow for both", "compose=allow&object=allow", [COMPOSE, OBJECT]],
    ["compose=deny", "compose=deny", [OBJECT]],
    ["object=deny", "object=deny", [COMPOSE]],
    ["both denied", "compose=deny&object=deny", []],
  ];
  for (const [name, query, want] of rows) {
    it(`${name}: imports is ${JSON.stringify(want)}`, async () => {
      const r = composeRig();
      const res = await dep(r, "r:v", query);
      assert.equal(res.status, 201, await res.clone().text());
      const b = await body(res);
      assert.deepEqual(b.imports, want);
      // The list is the gated part of what discovery and meta show for the verb.
      const listed = (await shown(r, "r:v")) as string[];
      assert.deepEqual(
        listed.filter((i) => i === COMPOSE || i === OBJECT),
        want,
      );
      const meta = await body(await r.call("GET", "/r:v/meta", { as: "alice" }));
      assert.deepEqual(interfacesOf(meta), listed);
    });
  }

  it("lists no compose where the host grants none", async () => {
    const r = composeRig({ flags: IN_PROCESS });
    assert.deepEqual((await body(await dep(r, "a:v", ""))).imports, [OBJECT]);
  });

  it("a replacement's 200 lists them too", async () => {
    const r = composeRig();
    await dep(r, "r:v", "");
    const res = await dep(r, "r:v", "object=deny");
    assert.equal(res.status, 200);
    assert.deepEqual((await body(res)).imports, [COMPOSE]);
  });

  it("a code write's answer lists them, created or replaced", async () => {
    const r = composeRig();
    await putRaw(r, ":v");
    const created = await putCode(r, "/n:v", { as: "alice", src: prog(["out", "x"]) });
    assert.equal(created.status, 201);
    assert.deepEqual((await body(created)).imports, [COMPOSE, OBJECT]);
    await dep(r, "r:v", "compose=deny");
    const replaced = await putCode(r, "/r:v", { as: "alice", src: prog(["out", "y"]) });
    assert.equal(replaced.status, 200);
    assert.deepEqual((await body(replaced)).imports, [OBJECT]);
  });

  it("meta and discovery carry no imports member", async () => {
    const r = composeRig();
    await dep(r, "r:v", "");
    const meta = await body(await r.call("GET", "/r:v/meta", { as: "alice" }));
    assert.equal(meta.imports, undefined);
    assert.equal(member(await entryFor(r, "r:v", "alice"), "imports"), undefined);
  });
});

describe("a replacement keeps the grant its flag does not state", () => {
  for (const cap of ["compose", "object"] as const) {
    const IFACE = cap === "compose" ? COMPOSE : OBJECT;
    const other = cap === "compose" ? "object" : "compose";

    it(`${cap}: a redeploy with no flag keeps the stored deny`, async () => {
      const r = composeRig();
      await dep(r, "r:v", `${cap}=deny`);
      const res = await dep(r, "r:v", "");
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(await grantsOf(r), { [cap]: "deny" });
      assert.ok(!((await body(res)).imports as string[]).includes(IFACE));
      assert.ok(!((await shown(r, "r:v")) as string[]).includes(IFACE));
    });

    it(`${cap}: a redeploy that states only ${other} keeps the stored deny beside it`, async () => {
      const r = composeRig();
      await dep(r, "r:v", `${cap}=deny`);
      await dep(r, "r:v", `${other}=deny`);
      assert.deepEqual(await grantsOf(r), { compose: "deny", object: "deny" });
      await dep(r, "r:v", `${other}=allow`);
      assert.deepEqual(await grantsOf(r), { [cap]: "deny" });
    });

    it(`${cap}: only a stated allow lifts it`, async () => {
      const r = composeRig();
      await dep(r, "r:v", `${cap}=deny`);
      const res = await dep(r, "r:v", `${cap}=allow`);
      assert.equal(res.status, 200);
      assert.equal(await grantsOf(r), undefined);
      assert.ok(((await body(res)).imports as string[]).includes(IFACE));
    });

    it(`${cap}: a redeploy with no flag keeps a grant`, async () => {
      const r = composeRig();
      await dep(r, "r:v", "");
      await dep(r, "r:v", "");
      assert.equal(await grantsOf(r), undefined);
      assert.ok(((await shown(r, "r:v")) as string[]).includes(IFACE));
    });

    it(`${cap}: a code write changes no grant`, async () => {
      const r = composeRig();
      await dep(r, "r:v", `${cap}=deny`);
      const res = await putCode(r, "/r:v", { as: "alice", src: prog(["out", "y"]) });
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(await grantsOf(r), { [cap]: "deny" });
    });

    // A record written around the deploy may hold any value; whatever withholds the grant when the verb runs is kept
    // as a deny, so a redeploy never widens it.
    for (const g of [{ [cap]: "allow" }, { [cap]: null }, "deny", ["x"]]) {
      it(`${cap}: a redeploy with no flag over a stored grants of ${JSON.stringify(g)} stores a deny`, async () => {
        const r = composeRig();
        await putRaw(r, "r:v", {
          declarations: { kind: "action", grants: g },
          src: prog(["out", "x"]),
        });
        const res = await dep(r, "r:v", "");
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(((await grantsOf(r)) as Record<string, unknown>)[cap], "deny");
        assert.ok(!((await body(res)).imports as string[]).includes(IFACE));
      });
    }
  }
});
