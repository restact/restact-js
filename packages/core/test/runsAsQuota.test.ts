// ADR 0038 section 9 and spec escalation S1: a write made while a verb runs as its owner is the owner's. The object's
// $owner is the owner, and its count and bytes are charged to the owner's ownerQuota (ADR 0033), not to the caller
// who started the run and not to the webhook sender. Compute (admission) stays with the request, or the w: account for
// a delivery. Every cell has a control: a caller-run verb charges its caller.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, Stored } from "../src/index.ts";
import { adm, until } from "./admission.helpers.ts";
import { bodyOf, type Rig } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { objectRig, text } from "./object.helpers.ts";
import { type FRig, PAIR, player, type Step, verbAt } from "./runsAsFrame.helpers.ts";
import { backendOf, MOUNTS } from "./secrets.helpers.ts";
import { dep, KEY, putRef } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";

const NEW = "/pets/n";
const CREATE: Step[] = [["setAt", "pets/n", "k", "x"]];
const BODY = new Uint8Array([0x7b, 0x7d]);
const sizeOf = (members: Record<string, unknown>) =>
  new TextEncoder().encode(JSON.stringify(members)).length;

// The reference usage the other quota suites use, with the owner of each read kept, so a test says whose figure the
// core consulted and not only whether a write landed.
function tracked() {
  const paths = new Set<string>();
  const seen: (string | null)[] = [];
  const usageOf = (inner: ObjectStore, owner: string | null) => {
    let objects = 0;
    let bytes = 0;
    for (const p of paths) {
      const s = inner.getObject(p) as Stored | undefined;
      if (s === undefined || s.owner !== owner) continue;
      objects++;
      bytes += sizeOf(s.members);
    }
    return { objects, bytes };
  };
  let base: ObjectStore | undefined;
  return {
    seen,
    // The figure without recording a read.
    of: (owner: string | null) => usageOf(base as ObjectStore, owner),
    put: (inner: ObjectStore, path: string, rec: Omit<Stored, "version">) => {
      paths.add(path);
      return inner.putObject?.(path, rec, null);
    },
    wrap: (inner: ObjectStore): ObjectStore => {
      base = inner;
      return {
        ...inner,
        putObject: (p, n, v, o) => {
          paths.add(p);
          return inner.putObject?.(p, n, v, o) ?? false;
        },
        usage: (owner: string | null) => {
          seen.push(owner);
          return usageOf(inner, owner);
        },
      } as ObjectStore;
    },
  };
}

async function world(ownerQuota: Record<string, number>, over: Record<string, unknown> = {}) {
  const t = tracked();
  const rec = recordingLedger({ durable: true });
  const r = objectRig({
    http: true,
    secrets: { mounts: MOUNTS, backend: backendOf() },
    webhooks: { ledger: rec.ledger },
    ownerQuota,
    objects: t.wrap,
    runsAsOwner: true,
    identity: PAIR,
    ...over,
  } as unknown as Parameters<typeof objectRig>[0]);
  const runs: string[] = [];
  const gate = { open: () => {}, held: false };
  const play = player();
  // "run" lets the verb's own refusal out; "play" catches it and reports the code.
  let mode: "run" | "play" = "play";
  r.use(async (obj, c) => {
    runs.push(c.source);
    if (!c.source.startsWith("[")) return "ok";
    let out: unknown;
    if (mode === "play") out = await play(obj, c);
    else {
      await obj.setAt?.("pets/n", "k", text("x"));
      out = "ok";
    }
    // Only the first run waits, so a later call of the test is not held behind it.
    if (gate.held) {
      gate.held = false;
      await new Promise<void>((res) => (gate.open = res));
    }
    return out;
  });
  await putRef(r as unknown as Rig);
  await t.put(r.inner, "/a/b", {
    owner: "alice",
    policy: { read: ["owner"], write: ["owner"] },
    members: { n: 1 },
  });
  // The setup's own writes read alice's figure; the cells look only at reads the run made.
  t.seen.length = 0;
  return Object.assign(r, {
    t,
    rec,
    runs,
    gate,
    letOut: () => {
      mode = "run";
    },
    codes: async (res: Response) => ((await res.json()) as { codes?: string[] }).codes,
  });
}
type W = Awaited<ReturnType<typeof world>>;

let n = 0;
const deliver = (r: W, as: string | null = "carol") =>
  r.call("POST", "/a/b:v", {
    as,
    body: BODY,
    headers: {
      "content-type": "application/octet-stream",
      ...signed("github", KEY, BODY, { t: Math.floor(Date.now() / 1000), id: `msg_q${++n}` }),
    },
  });
const deployHook = async (r: W, runs: "owner" | "caller") => {
  const res = await dep(r as unknown as Rig, {
    over: { runs_as: runs },
    src: JSON.stringify(CREATE),
  });
  assert.equal(res.status, 201, await res.clone().text());
};
// alice's verbs at her object: one opted in, one that runs as its caller.
const putVerbs = async (r: W) => {
  await verbAt(r as unknown as FRig, "a/b:c", CREATE, { runs: true });
  await verbAt(r as unknown as FRig, "a/b:d", CREATE);
};
const call = (r: W, route: string, as: string) => r.call("POST", route, { as, body: "x" });
const quotaDetails = async (res: Response) => {
  const b = await assertProblem(res, 429, "quota");
  return ((b.errors ?? []) as { detail?: string }[]).map((e) => e.detail);
};

// alice's figures after setup (her webhook reference and /a/b), measured under a cap nothing reaches, so each cap
// below is exactly full for her: a create of {"k":"x"} adds an object and 9 bytes.
const full = async (dim: "objects" | "objectBytes") => {
  const u = (await world({ objects: 1e9, objectBytes: 1e12 })).t.of("alice");
  return { [dim]: dim === "objects" ? u.objects : u.bytes + 5 };
};

describe("a verified delivery to an opted-in verb writes the owner's object", () => {
  it("charges alice's count and bytes, keeps compute on the webhook account, and charges the sender nothing", async () => {
    const r = await world(
      { objects: 10, objectBytes: 10000 },
      { admission: adm({ calls: 1, anonCalls: 8 }) },
    );
    await deployHook(r, "owner");
    const own = await deploy(r as unknown as Rig, "g/h:o", {
      as: "carol",
      kind: "action",
      query: "http=true&exec=public",
      src: "OWN",
    });
    assert.equal(own.status, 201, await own.clone().text());
    const before = r.t.of("alice");
    r.gate.held = true;
    const first = deliver(r);
    await until(() => r.runs.length === 1, "the first delivery's run holds the account's call");
    // carol's one call slot is free: the delivery spent the owner's webhook account, not the sender.
    assert.equal(
      (await call(r, "/g/h:o", "carol")).status,
      200,
      "the sender's share was not spent",
    );
    assert.equal((await deliver(r)).status, 429, "the account's second delivery is refused");
    r.gate.open();
    assert.equal((await first).status, 200);
    const made = (await r.inner.getObject(NEW)) as Stored | undefined;
    assert.ok(made, "the write landed");
    assert.equal(made.owner, "alice");
    const after = r.t.of("alice");
    assert.equal(after.objects, before.objects + 1, "alice's count grew");
    assert.equal(
      after.bytes,
      before.bytes + sizeOf(made.members),
      "alice's bytes grew by the record",
    );
    assert.deepEqual(r.t.of("carol"), { objects: 0, bytes: 0 }, "nothing is the sender's");
    assert.ok(r.t.seen.length >= 1, "usage was read (the intercept fired)");
    for (const o of r.t.seen) assert.equal(o, "alice", "only alice's figure was consulted");
  });
});

describe("bob's call of alice's opted-in verb that creates at a free path", () => {
  it("makes alice's object, grows her figures and not bob's, and compute stays bob's", async () => {
    const r = await world({ objects: 10, objectBytes: 10000 }, { admission: adm({ calls: 1 }) });
    await putVerbs(r);
    const before = r.t.of("alice");
    r.gate.held = true;
    const held = call(r, "/a/b:c", "bob");
    await until(() => r.runs.length === 1, "bob's call is in the runner");
    assert.equal((await call(r, "/a/b:c", "bob")).status, 429, "bob's second call is bob's share");
    assert.equal((await call(r, "/a/b:d", "alice")).status, 200, "alice's own share is free");
    r.gate.open();
    assert.equal((await held).status, 200);
    const made = (await r.inner.getObject(NEW)) as Stored | undefined;
    assert.ok(made, "the write landed");
    assert.equal(made.owner, "alice");
    const after = r.t.of("alice");
    assert.equal(after.objects, before.objects + 1);
    assert.equal(after.bytes, before.bytes + sizeOf(made.members));
    assert.deepEqual(r.t.of("bob"), { objects: 0, bytes: 0 });
    assert.ok(r.t.seen.length >= 1, "usage was read (the intercept fired)");
    for (const o of r.t.seen) assert.equal(o, "alice");
  });
});

describe("a switched write past the owner's cap is refused with the ADR 0033 refusal", () => {
  for (const dim of ["objects", "objectBytes"] as const) {
    const label = dim === "objects" ? "object count" : "object bytes";
    it(`${label}: delivery, bob's call and alice's own write refuse alike, and nothing is stored`, async () => {
      const r = await world(await full(dim));
      await deployHook(r, "owner");
      await putVerbs(r);
      r.letOut();
      const viaDelivery = await quotaDetails(await deliver(r));
      const viaBob = await quotaDetails(await call(r, "/a/b:c", "bob"));
      // alice's direct write is the same account, so it meets the same refusal.
      const direct = await quotaDetails(
        await r.call("PUT", NEW, { as: "alice", body: bodyOf(30) }),
      );
      assert.ok(viaDelivery.length > 0);
      assert.deepEqual(viaBob, viaDelivery);
      assert.deepEqual(direct, viaDelivery);
      assert.equal(r.runs.length, 2, "the delivery and bob's call both ran (the intercept fired)");
      assert.equal(await r.inner.getObject(NEW), undefined, "nothing was stored");
      assert.deepEqual(r.t.of("bob"), { objects: 0, bytes: 0 });
    });
  }
  it("a verb that catches the refusal sees quota", async () => {
    const r = await world(await full("objects"));
    await putVerbs(r);
    const res = await call(r, "/a/b:c", "bob");
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(((await res.json()) as { codes?: string[] }).codes, ["quota"]);
    assert.equal(await r.inner.getObject(NEW), undefined, "nothing was stored");
    assert.equal(r.runs.length, 1, "the verb ran (the intercept fired)");
  });
});

describe("control: a verb that runs as its caller charges the caller", () => {
  it("bob's create is bob's object and bob's figure, and alice's full cap does not stop it", async () => {
    // alice holds the one object the cap allows, so a charge to her would refuse bob.
    const r = await world(await full("objects"));
    await putVerbs(r);
    const aliceBefore = r.t.of("alice");
    const res = await call(r, "/a/b:d", "bob");
    assert.equal(res.status, 200, await res.clone().text());
    const made = (await r.inner.getObject(NEW)) as Stored | undefined;
    assert.ok(made, "the write landed");
    assert.equal(made.owner, "bob");
    assert.equal(r.t.of("bob").objects, 1);
    assert.deepEqual(r.t.of("alice"), aliceBefore, "alice's figure did not move");
    assert.ok(r.t.seen.length >= 1, "usage was read (the intercept fired)");
    for (const o of r.t.seen) assert.equal(o, "bob");
  });
});
