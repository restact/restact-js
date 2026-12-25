// ADR 0038 sections 1 to 3: the runs_as deploy parameter, the two record members it writes, and who may replace a verb
// that runs as its owner. Written before any of it exists.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { putCode, putPolicy, SRC2 } from "./deploy.helpers.ts";
import { features } from "./grants.helpers.ts";
import { assertProblem } from "./helpers.ts";
import {
  ANON_DETAIL,
  BAD_VALUE,
  declsOf,
  dep,
  OWNER_ONLY,
  PATH,
  problemWith,
  raRig,
  WARN,
} from "./runsAs.helpers.ts";
import { putRef, verbRecord, dep as whDep, whRig } from "./webhook.helpers.ts";

const OWNER = { runsAs: "owner", runsAsBy: "alice" };
const bobMayWrite = async (r: ReturnType<typeof raRig>) => {
  assert.equal((await putPolicy(r, PATH, { write: ["owner", "sub:bob"] })).status, 200);
};

describe("construction", () => {
  for (const v of ["true", 1, null, {}, [], "owner"]) {
    it(`runsAsOwner: ${JSON.stringify(v)} throws`, () => {
      assert.throws(() => raRig({ runsAsOwner: v }), /runsAsOwner/);
    });
  }
  for (const v of [true, false, undefined]) {
    it(`runsAsOwner: ${String(v)} constructs`, () => {
      raRig({ runsAsOwner: v });
    });
  }
});

describe("the option is off (the default)", () => {
  for (const [what, over] of [
    ["absent", { runsAsOwner: undefined }],
    ["false", { runsAsOwner: false }],
  ] as const) {
    it(`${what}: runs_as=owner is 400 invalid-input naming runs_as, and nothing is deployed`, async () => {
      const r = raRig(over);
      const res = await dep(r, "alice", "runs_as=owner");
      const b = await assertProblem(res, 400, "invalid-input");
      const errors = b.errors as { source?: { parameter?: string } }[];
      assert.equal(errors?.[0]?.source?.parameter, "runs_as", JSON.stringify(b));
      assert.equal(await declsOf(r), undefined, "no verb was stored");
    });
    it(`${what}: discovery does not advertise runs-as-owner`, async () => {
      assert.ok(!(await features(raRig(over))).includes("runs-as-owner"));
    });
  }
  it("the control: the option on advertises runs-as-owner, so the check above can see it", async () => {
    assert.ok((await features(raRig())).includes("runs-as-owner"));
  });
});

describe("the value", () => {
  it("runs_as=owner is 201 and the record carries runsAs owner and runsAsBy the deployer", async () => {
    const r = raRig();
    const res = await dep(r, "alice", "runs_as=owner");
    assert.equal(res.status, 201, await res.clone().text());
    const d = await declsOf(r);
    assert.equal(d?.runsAs, "owner");
    assert.equal(d?.runsAsBy, "alice");
  });
  it("runs_as=caller is 201 and the record carries neither member", async () => {
    const r = raRig();
    assert.equal((await dep(r, "alice", "runs_as=caller")).status, 201);
    const d = await declsOf(r);
    assert.ok(d, "stored");
    assert.ok(!("runsAs" in d) && !("runsAsBy" in d), JSON.stringify(d));
  });
  it("an omitted runs_as on a create records neither member", async () => {
    const r = raRig();
    assert.equal((await dep(r, "alice")).status, 201);
    const d = await declsOf(r);
    assert.ok(d && !("runsAs" in d) && !("runsAsBy" in d), JSON.stringify(d));
  });
  for (const v of ["", "other", "Owner", "true", "owner,caller"]) {
    it(`runs_as=${v} is 400 invalid-input with the fixed detail and an error naming runs_as`, async () => {
      const r = raRig();
      const res = await dep(r, "alice", `runs_as=${encodeURIComponent(v)}`);
      await problemWith(res, 400, "invalid-input", BAD_VALUE, "runs_as");
      assert.equal(await declsOf(r), undefined, "nothing was deployed");
    });
  }
});

describe("who may opt in", () => {
  it("the anonymous deployer is 400 naming runs_as, and nothing is deployed", async () => {
    // A server with no authentication lets the anonymous principal deploy, so the refusal is the opt-in's own.
    const r = raRig({ configured: false });
    const res = await dep(r, undefined, "runs_as=owner");
    await problemWith(res, 400, "invalid-input", ANON_DETAIL, "runs_as");
    assert.equal(await declsOf(r), undefined);
  });
  it("the control: the anonymous deployer may deploy a verb that runs as its caller there", async () => {
    const r = raRig({ configured: false });
    assert.equal((await dep(r, undefined, "runs_as=caller")).status, 201);
  });
  it("a principal from provider output with an act claim is 403 delegation-bound, and nothing is deployed", async () => {
    // An act-carrying credential holds less than its subject's authority; the opt-in would lend all of it.
    const r = raRig();
    const delegated = { sub: "alice", claims: { act: '{"sub":"svc"}' } };
    const res = await dep(r, delegated, "runs_as=owner");
    await assertProblem(res, 403, "delegation-bound");
    assert.equal(await declsOf(r), undefined);
  });
  it("the control: the same subject without act opts in", async () => {
    const r = raRig();
    assert.equal((await dep(r, "alice", "runs_as=owner")).status, 201);
  });
  it("an act-carrying deployer may still deploy a verb that runs as its caller", async () => {
    const r = raRig();
    const delegated = { sub: "alice", claims: { act: '{"sub":"svc"}' } };
    assert.equal((await dep(r, delegated, "runs_as=caller")).status, 201);
  });
});

describe("order: the value 400, the anonymous 400 and the act 403 come before any store call", () => {
  const cases: [string, () => ReturnType<typeof raRig>, Parameters<typeof dep>[1], string][] = [
    ["a bad value", () => raRig(), "alice", "runs_as=other"],
    ["an anonymous deployer", () => raRig({ configured: false }), undefined, "runs_as=owner"],
    [
      "an act-carrying deployer",
      () => raRig(),
      { sub: "alice", claims: { act: '{"sub":"svc"}' } },
      "runs_as=owner",
    ],
  ];
  for (const [what, make, as, q] of cases) {
    it(`${what} touches neither the verb store nor the object store`, async () => {
      const r = make();
      const res = await dep(r, as, q);
      assert.ok(res.status === 400 || res.status === 403, String(res.status));
      assert.deepEqual(r.verbs.calls, [], "the verb store");
      assert.deepEqual(r.spy.calls, [], "the object store");
    });
  }
  it("the control: a valid opt-in does reach the verb store, so the spies count", async () => {
    const r = raRig();
    assert.equal((await dep(r, "alice", "runs_as=owner")).status, 201);
    assert.ok(r.verbs.calls.length > 0);
  });
});

describe("replacement", () => {
  const made = async () => {
    const r = raRig();
    assert.equal((await dep(r, "alice", "runs_as=owner")).status, 201);
    await bobMayWrite(r);
    return r;
  };
  it("a write grantee replacing a verb that runs as its owner is 403 with the fixed detail, and the record stands", async () => {
    const r = await made();
    const before = await r.innerVerbs.get("animals/dogs/fido", "noise");
    const res = await dep(r, "bob");
    await problemWith(res, 403, "forbidden", OWNER_ONLY);
    assert.deepEqual(await r.innerVerbs.get("animals/dogs/fido", "noise"), before);
  });
  it("a grantee replacing with runs_as=caller is refused as well: the record runs as its owner", async () => {
    const r = await made();
    await problemWith(await dep(r, "bob", "runs_as=caller"), 403, "forbidden", OWNER_ONLY);
    assert.equal((await declsOf(r))?.runsAs, "owner");
  });
  it("a grantee setting runs_as=owner on a caller-run verb is 403 and the verb still runs as its caller", async () => {
    const r = raRig();
    assert.equal((await dep(r, "alice")).status, 201);
    await bobMayWrite(r);
    await problemWith(await dep(r, "bob", "runs_as=owner"), 403, "forbidden", OWNER_ONLY);
    const d = await declsOf(r);
    assert.ok(d && !("runsAs" in d) && !("runsAsBy" in d), JSON.stringify(d));
  });
  it("a grantee replacing a caller-run verb still succeeds, and the record stays caller-run", async () => {
    const r = raRig();
    assert.equal((await dep(r, "alice")).status, 201);
    await bobMayWrite(r);
    const res = await dep(r, "bob");
    assert.equal(res.status, 200, await res.clone().text());
    const d = await declsOf(r);
    assert.ok(d && !("runsAs" in d), JSON.stringify(d));
  });
  it("the owner's replacement that omits runs_as stores none (it re-declares the verb as caller-run)", async () => {
    const r = await made();
    const res = await dep(r, "alice");
    assert.equal(res.status, 200, await res.clone().text());
    const d = await declsOf(r);
    assert.ok(d && !("runsAs" in d) && !("runsAsBy" in d), JSON.stringify(d));
  });
  it("runs_as=owner on the owner's replacement keeps both members", async () => {
    const r = await made();
    const res = await dep(r, "alice", "runs_as=owner");
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(
      { runsAs: (await declsOf(r))?.runsAs, runsAsBy: (await declsOf(r))?.runsAsBy },
      OWNER,
    );
  });
  it("a caller with no write grant gets the write refusal, not the owner text", async () => {
    // carol may not write at all: what she learns is the ordinary refusal, nothing about the record.
    const r = await made();
    const res = await dep(r, "carol");
    assert.equal(res.status, 403);
    const b = (await res.json()) as { detail?: string };
    assert.notEqual(b.detail, OWNER_ONLY);
  });
});

describe("PUT :verb/code and PUT :verb/policy", () => {
  const made = async () => {
    const r = raRig();
    assert.equal((await dep(r, "alice", "runs_as=owner")).status, 201);
    await bobMayWrite(r);
    return r;
  };
  it("a grantee's code write on a verb that runs as its owner is 403 with the fixed detail", async () => {
    const r = await made();
    const before = await r.innerVerbs.get("animals/dogs/fido", "noise");
    await problemWith(
      await putCode(r, PATH, { as: "bob", src: SRC2 }),
      403,
      "forbidden",
      OWNER_ONLY,
    );
    assert.deepEqual(await r.innerVerbs.get("animals/dogs/fido", "noise"), before);
  });
  it("the control: a grantee's code write on a caller-run verb succeeds", async () => {
    const r = raRig();
    assert.equal((await dep(r, "alice")).status, 201);
    await bobMayWrite(r);
    const res = await putCode(r, PATH, { as: "bob", src: SRC2 });
    assert.ok(res.status < 300, await res.clone().text());
  });
  it("the owner's code write succeeds and keeps runsAs and runsAsBy", async () => {
    const r = await made();
    const res = await putCode(r, PATH, { as: "alice", src: SRC2 });
    assert.ok(res.status < 300, await res.clone().text());
    const d = await declsOf(r);
    assert.deepEqual({ runsAs: d?.runsAs, runsAsBy: d?.runsAsBy }, OWNER);
  });
  it("the owner's policy write keeps runsAs and runsAsBy", async () => {
    const r = await made();
    assert.equal((await putPolicy(r, PATH, { execute: ["owner"] })).status, 200);
    const d = await declsOf(r);
    assert.deepEqual({ runsAs: d?.runsAs, runsAsBy: d?.runsAsBy }, OWNER);
  });
});

describe("with webhooks on: clearing verify on a verb that runs as its owner", () => {
  const clear = { verify: "none", verify_secret: undefined };
  const ready = async (runs: string) => {
    const r = whRig({ runsAsOwner: true, objectBinding: "implicit" });
    await putRef(r);
    const res = await whDep(r, { over: { runs_as: runs } });
    assert.equal(res.status, 201, await res.clone().text());
    return r;
  };
  it("verify=none without runs_as is 400 naming runs_as, and the gate stands", async () => {
    const r = await ready("owner");
    const before = await verbRecord(r);
    const res = await whDep(r, { over: { ...clear } });
    await problemWith(
      res,
      400,
      "invalid-input",
      "state runs_as when clearing verify on a verb that runs as its owner",
      "runs_as",
    );
    assert.deepEqual(await verbRecord(r), before);
  });
  it("verify=none with runs_as=caller succeeds and the verb runs as its caller", async () => {
    const r = await ready("owner");
    const res = await whDep(r, { over: { ...clear, runs_as: "caller" } });
    assert.equal(res.status, 200, await res.clone().text());
    const d = ((await verbRecord(r))?.declarations ?? {}) as Record<string, unknown>;
    assert.ok(!("runsAs" in d), JSON.stringify(d));
  });
  it("verify=none with runs_as=owner states it, so it succeeds and keeps the opt-in", async () => {
    const r = await ready("owner");
    const res = await whDep(r, { over: { ...clear, runs_as: "owner" } });
    assert.equal(res.status, 200, await res.clone().text());
    const d = ((await verbRecord(r))?.declarations ?? {}) as Record<string, unknown>;
    assert.equal(d.runsAs, "owner");
  });
  it("the control: verify=none on a gated verb that runs as its caller needs no runs_as", async () => {
    const r = await ready("caller");
    const res = await whDep(r, { over: { ...clear } });
    assert.equal(res.status, 200, await res.clone().text());
  });
});

describe("the warning", () => {
  const warningsOf = async (res: Response) =>
    ((await res.json()) as { warnings?: string[] }).warnings ?? [];
  it("runs_as=owner with exec=public warns that anyone may run it as its owner", async () => {
    const r = raRig();
    const res = await dep(r, "alice", "runs_as=owner&exec=public");
    assert.equal(res.status, 201);
    assert.ok((await warningsOf(res)).includes(WARN));
  });
  for (const exec of ["", "&exec=owner"]) {
    it(`${exec ? "exec=owner" : "the born policy"} does not warn`, async () => {
      const r = raRig();
      const res = await dep(r, "alice", `runs_as=owner${exec}`);
      assert.equal(res.status, 201, await res.clone().text());
      assert.ok(!(await warningsOf(res)).includes(WARN));
    });
  }
  it("a verb that runs as its caller does not warn", async () => {
    const r = raRig();
    const res = await dep(r, "alice", "runs_as=caller&exec=public");
    assert.ok(!(await warningsOf(res)).includes(WARN));
  });
  it("a replacement that leaves such a record warns too", async () => {
    const r = raRig();
    assert.equal((await dep(r, "alice", "runs_as=owner&exec=public")).status, 201);
    const res = await dep(r, "alice", "runs_as=owner");
    assert.equal(res.status, 200);
    assert.ok((await warningsOf(res)).includes(WARN));
  });
});
