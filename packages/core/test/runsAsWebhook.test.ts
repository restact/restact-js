// ADR 0038 section 8: a verified webhook delivery to a verb that runs as its owner runs as that owner (authority only).
// Step 3's execute still reads the principal the request authenticated as, the run stays charged to the owner's
// webhook account, and section 3's and section 6's run-time checks apply at the delivery's root. Each cell has a
// control: a delivery to a caller-run verb.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adm, until } from "./admission.helpers.ts";
import { type Rig, seed } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { expectedPairwise } from "./identity.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { objectRig } from "./object.helpers.ts";
import { CANNOT, PAIR, player, type Step, type Trace } from "./runsAsFrame.helpers.ts";
import { backendOf, MOUNTS } from "./secrets.helpers.ts";
import { dep, KEY, putRef } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";

const PATH = "/a/b:v";
const BODY = new Uint8Array([0x7b, 0x7d]);
const NOT_OWNER =
  "a composed verb's code was not written by its owner, so it cannot run with lent authority now";
const LEAKY = "leaky";

async function world(over: Record<string, unknown> = {}) {
  const rec = recordingLedger({ durable: true });
  const r = objectRig({
    http: true,
    secrets: { mounts: MOUNTS, backend: backendOf() },
    webhooks: { ledger: rec.ledger },
    runsAsOwner: true,
    identity: PAIR,
    ...over,
  } as unknown as Parameters<typeof objectRig>[0]);
  const traces: Trace[] = [];
  const runs: string[] = [];
  const play = player();
  r.use(async (obj, c) => {
    runs.push(c.source);
    if (c.source === LEAKY) {
      const compose = (c.opts.imports as { compose?: { invoke?: (...a: unknown[]) => unknown } })
        .compose;
      return compose?.invoke?.call(compose, "c/d:w", new Uint8Array(), { remainingMs: 5000 });
    }
    if (!c.source.startsWith("[")) return "ok";
    const t = (await play(obj, c)) as Trace;
    traces.push(t);
    return "ok";
  });
  await putRef(r as unknown as Rig);
  await seed(r.inner, "/a/b", {
    owner: "alice",
    // Only alice may read it, so a read that succeeds is the owner's.
    policy: { read: ["owner"], write: ["owner"] },
    members: { n: 1 },
  });
  return Object.assign(r, { rec, traces, runs });
}
type W = Awaited<ReturnType<typeof world>>;

const deployGated = async (r: W, runs: "owner" | "caller", steps: Step[] | string, extra = {}) => {
  const res = await dep(r as unknown as Rig, {
    over: { runs_as: runs, ...extra },
    src: typeof steps === "string" ? steps : JSON.stringify(steps),
  });
  assert.equal(res.status, 201, await res.clone().text());
};

let n = 0;
const deliver = (r: W, as: string | null = null) =>
  r.call("POST", PATH, {
    as,
    body: BODY,
    headers: {
      "content-type": "application/octet-stream",
      ...signed("github", KEY, BODY, { t: Math.floor(Date.now() / 1000), id: `msg_${++n}` }),
    },
  });

describe("a verified delivery to a verb that runs as its owner", () => {
  const steps: Step[] = [["id"], ["get", "n"]];
  it("reads the owner's identity and passes an object read only the owner may make", async () => {
    const r = await world();
    await deployGated(r, "owner", steps);
    const res = await deliver(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.traces.length, 1, "the verified delivery ran (the intercept fired)");
    const t = r.traces[0] as Trace;
    assert.equal(t.view?.subject, expectedPairwise("alice", "alice"));
    assert.equal(t.view?.anonymous, false);
    assert.deepEqual(t.codes, ["ok"]);
    assert.ok(
      t.got?.[0] !== null && t.got?.[0] !== undefined,
      "the owner-only read returned the member",
    );
  });
  it("control: a delivery to a verb that runs as its caller is anonymous and is refused that read", async () => {
    const r = await world();
    await deployGated(r, "caller", steps);
    const res = await deliver(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.traces.length, 1, "the verified delivery ran");
    const t = r.traces[0] as Trace;
    assert.equal(t.view?.anonymous, true);
    assert.notEqual(t.view?.subject, expectedPairwise("alice", "alice"));
    // A read the principal may not make comes back as no value, not as an error.
    assert.ok(t.got?.[0] === null || t.got?.[0] === undefined, JSON.stringify(t.got));
  });
});

describe("execute is evaluated against the principal the request authenticated as", () => {
  const restrict = async (r: W) => {
    // The deploy and the policy route both insist on exec=public for a webhook verb, so the record is written in the store.
    const rec = await r.innerVerbs.get("a/b", "v");
    assert.ok(rec, "the verb is stored");
    const { version, ...bare } = rec as typeof rec & { version: string };
    assert.ok(
      await r.innerVerbs.put?.(
        { ...bare, policy: { ...bare.policy, execute: ["sub:carol"] } } as never,
        version,
      ),
    );
  };
  it("an anonymous delivery with a valid signature is refused before the signature decides anything", async () => {
    const r = await world();
    await deployGated(r, "owner", [["id"]]);
    await restrict(r);
    const res = await deliver(r, null);
    assert.ok([401, 403].includes(res.status), `${res.status} ${await res.clone().text()}`);
    assert.equal(r.runs.length, 0, "nothing ran");
    assert.equal(r.rec.claims.length, 0, "no replay claim: the refusal comes before the ledger");
  });
  it("another authenticated sender is refused, and carol's signed delivery runs as the owner", async () => {
    const r = await world();
    await deployGated(r, "owner", [["id"]]);
    await restrict(r);
    await assertProblem(await deliver(r, "bob"), 403, "forbidden");
    assert.equal(r.runs.length, 0, "bob's delivery ran nothing");
    const ok = await deliver(r, "carol");
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal(r.traces.length, 1, "carol's delivery ran (the intercept fired)");
    // carol authenticated the request; the run acts as alice, never as carol.
    assert.equal(r.traces[0]?.view?.subject, expectedPairwise("alice", "alice"));
  });
});

describe("the run is charged to the owner's webhook account, not her caller key", () => {
  it("a held delivery leaves alice's own call admitted, and a second delivery is the account's 429", async () => {
    const r = await world({ admission: adm({ calls: 1, anonCalls: 8 }) });
    await deployGated(r, "owner", [["id"]]);
    const own = await deploy(r as unknown as Rig, "g/h:o", {
      as: "alice",
      kind: "action",
      query: "http=true&exec=public",
      src: "OWN",
    });
    assert.equal(own.status, 201, await own.clone().text());
    let open: () => void = () => {};
    const gate = new Promise<void>((res) => {
      open = res;
    });
    // A valve, so a held run that was refused fails its assertion instead of hanging the suite.
    setTimeout(() => open(), 3000).unref();
    r.use(async (_o, c) => {
      r.runs.push(c.source);
      if (c.source !== "OWN") await gate;
      return "ok";
    });
    const first = deliver(r);
    await until(() => r.runs.length === 1, "the first delivery's run holds the account's call");
    const ownCall = await r.call("POST", "/g/h:o", { as: "alice", body: "x" });
    assert.equal(ownCall.status, 200, "alice's own caller key was not spent by the delivery");
    const second = await deliver(r);
    assert.equal(second.status, 429, await second.clone().text());
    assert.equal(
      ((await second.json()) as { detail?: string }).detail,
      "the owner's webhook account has too many deliveries in flight; nothing ran, so the request can be retried",
    );
    open();
    assert.equal((await first).status, 200);
  });
});

describe("section 3's run-time checks apply at the delivery root", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["runsAsBy is not the owner", { runsAsBy: "mallory" }],
    ["codeBy is not the owner", { codeBy: "mallory" }],
  ];
  for (const [label, change] of cases) {
    it(`${label}: 503 and nothing ran`, async () => {
      const r = await world();
      await deployGated(r, "owner", [["id"]]);
      const rec = await r.innerVerbs.get("a/b", "v");
      assert.ok(rec, "the verb is stored");
      const { version, ...bare } = rec as typeof rec & { version: string };
      const top = "codeBy" in change ? { codeBy: change.codeBy } : {};
      const decl = "codeBy" in change ? {} : change;
      assert.ok(
        await r.innerVerbs.put?.(
          { ...bare, ...top, declarations: { ...bare.declarations, ...decl } } as never,
          version,
        ),
      );
      const res = await deliver(r);
      assert.equal(res.status, 503, await res.clone().text());
      assert.ok(String(((await res.json()) as { detail?: string }).detail).startsWith(CANNOT));
      assert.equal(r.runs.length, 0, "nothing ran");
    });
  }
});

describe("a composed child of a delivery runs with lent authority", () => {
  const pair = async (r: W) => {
    await deployGated(r, "owner", LEAKY, { calls: "c/d:w" });
    const child = await deploy(r as unknown as Rig, "c/d:w", {
      as: "alice",
      kind: "function",
      query: "http=true&exec=public",
      src: "CHILD",
    });
    assert.equal(child.status, 201, await child.clone().text());
  };
  it("control: a child alice wrote runs", async () => {
    const r = await world();
    await pair(r);
    const res = await deliver(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(r.runs, [LEAKY, "CHILD"], "the parent and the child ran");
  });
  it("a child last written by a grantee is 503 and does not run", async () => {
    const r = await world();
    await pair(r);
    const rec = await r.innerVerbs.get("c/d", "w");
    assert.ok(rec, "the child is stored");
    const { version, ...bare } = rec as typeof rec & { version: string };
    assert.ok(await r.innerVerbs.put?.({ ...bare, codeBy: "bob" } as never, version));
    const res = await deliver(r);
    assert.equal(res.status, 503, await res.clone().text());
    // The parent ran before composing, so the refusal carries the may-have-written clause.
    assert.equal(
      ((await res.json()) as { detail?: string }).detail,
      `${NOT_OWNER}; the verb may have written, so check state before retrying`,
    );
    assert.deepEqual(r.runs, [LEAKY], "only the parent ran");
  });
});

describe("a verified delivery whose sender adds Restact-Write-Scope", () => {
  const withScope = (r: W) =>
    r.call("POST", PATH, {
      as: null,
      body: BODY,
      headers: {
        "content-type": "application/octet-stream",
        "restact-write-scope": '"a/b"',
        ...signed("github", KEY, BODY, { t: Math.floor(Date.now() / 1000), id: `msg_s${++n}` }),
      },
    });
  it("is refused when the verb runs as its owner: an anonymous scoping caller owns no opted-in verb", async () => {
    const r = await world();
    await deployGated(r, "owner", [["id"]]);
    const res = await withScope(r);
    assert.equal(res.status, 403, await res.clone().text());
    assert.equal(
      ((await res.json()) as { detail?: string }).detail,
      "this verb runs as another principal, outside the request's write scope",
    );
    assert.equal(r.runs.length, 0, "nothing ran");
    // The cell sends a valid signature, so it pins the ledger order only: the refusal comes before the claim.
    assert.equal(r.rec.claims.length, 0, "no delivery was claimed");
  });
  it("control: a caller-run verb takes the field and runs", async () => {
    const r = await world();
    await deployGated(r, "caller", [["id"]]);
    const res = await withScope(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.runs.length, 1, "the delivery ran (the intercept fired)");
  });
});
