// ADR 0028 against the real, vendored js_runner.wasm, in process and on the Node pool: the guest's `caller` object,
// the two methods that stay unsupplied, and a composed tree on the pool. Kept apart from the stub tests so those stay fast.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { VerbRunner } from "../src/index.ts";
import { calls } from "./compose.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { deploy, putPolicy } from "./deploy.helpers.ts";
import { expectedPairwise, KEY, PAIRWISE_RE, principal } from "./identity.helpers.ts";
import { put, verbProblem } from "./invoke.helpers.ts";

type Closable = VerbRunner & { close(): Promise<void> };
type Driver = { name: string; make: (onLog: (e: { line: string }) => void) => Promise<Closable> };
const drivers: Driver[] = [
  { name: "in process", make: (onLog) => makeRunner({ onLog }) as never },
  { name: "pool", make: (onLog) => makePool({ onLog }) as never },
];

const PROBE = verb(
  `return JSON.stringify({
    s: caller.subject() ?? null, k: caller.subjectKind(), a: caller.isAnonymous(),
    r: caller.roles(), sc: caller.scopes(), g: caller.groups(),
    t: caller.claim('tenant') ?? null, e: caller.claim('email') ?? null, u: caller.claim('sub') ?? null,
  });`,
);
const okText = async (res: Response) => {
  assert.equal(res.status, 200, await res.clone().text());
  return res.text();
};
const CALLER = {
  sub: "bob",
  roles: ["editor"],
  scopes: ["s1"],
  groups: ["g1"],
  claims: { tenant: "t1", email: "b@x.test", sub: "claim-sub" },
};
type Probe = {
  s: string | null;
  k: string;
  a: boolean;
  r: string[];
  sc: string[];
  g: string[];
  t: string | null;
  e: string | null;
  u: string | null;
};

for (const d of drivers) {
  describe(`caller identity in a real verb, ${d.name}`, () => {
    let runner: Closable;
    const lines: string[] = [];
    before(async () => {
      runner = await d.make((e) => lines.push(e.line));
    });
    after(() => runner.close());

    const mk = (identity: unknown) => rig({ runner, identity });
    async function deployProbe(r: ReturnType<typeof mk>, src = PROBE) {
      await put(r, "a:v", { src });
      const p = await putPolicy(r, "/a:v", { execute: ["public"] });
      assert.ok(p.status < 300, `policy: ${p.status}`);
    }
    const asBob = (r: ReturnType<typeof mk>) => r.call("POST", "/a:v", { as: CALLER, body: "x" });
    const viaInvoke = async (r: ReturnType<typeof mk>) => {
      const out = await r.core.invoke("a:v", new TextEncoder().encode("x"), {
        principal: principal("bob", {
          roles: ["editor"],
          scopes: ["s1"],
          groups: ["g1"],
          claims: new Map(Object.entries(CALLER.claims)),
        }),
      });
      assert.ok(out.ok, JSON.stringify(out));
      return new TextDecoder().decode(out.output);
    };

    it("pairwise: the verb reads P(owner, caller), kind pairwise, roles, scopes and groups, and no claims", async () => {
      const r = mk({ pairwiseKey: KEY });
      await deployProbe(r);
      for (const body of [await okText(await asBob(r)), await viaInvoke(r)]) {
        const p = JSON.parse(body) as Probe;
        assert.equal(p.s, expectedPairwise("alice", "bob"));
        assert.match(p.s ?? "", PAIRWISE_RE);
        assert.equal(p.k, "pairwise");
        assert.equal(p.a, false);
        assert.deepEqual([p.r, p.sc, p.g], [["editor"], ["s1"], ["g1"]]);
        assert.deepEqual([p.t, p.e, p.u], [null, null, null]);
      }
    });

    it("pairwise with a claims allowlist: the listed claim only", async () => {
      const r = mk({ pairwiseKey: KEY, claims: ["tenant"] });
      await deployProbe(r);
      const p = JSON.parse(await okText(await asBob(r))) as Probe;
      assert.deepEqual([p.t, p.e, p.u], ["t1", null, null]);
    });

    it("disclosure: the real subject, kind real, every claim", async () => {
      const r = mk({ discloseRealIdentity: true });
      await deployProbe(r);
      const p = JSON.parse(await okText(await asBob(r))) as Probe;
      assert.equal(p.s, "bob");
      assert.equal(p.k, "real");
      assert.equal(p.t, "t1");
      assert.equal(p.e, "b@x.test");
    });

    it("the anonymous caller: no subject, isAnonymous true", async () => {
      const r = mk({ pairwiseKey: KEY });
      await deployProbe(r);
      const p = JSON.parse(await okText(await r.call("POST", "/a:v", { body: "x" }))) as Probe;
      assert.equal(p.s, null);
      assert.equal(p.a, true);
      assert.equal(p.k, "pairwise");
    });

    // ADR 0028 section 4: invoker and actor stay unsupplied, so the stand-in ends the invocation. The log line
    // proves identity.subject ran first, so this is not the stand-in answering every identity call.
    for (const m of ["invoker", "actor"]) {
      it(`caller.${m}() ends the invocation 501 unsupported-feature after subject() answered`, async () => {
        const r = mk({ pairwiseKey: KEY });
        await deployProbe(
          r,
          verb(
            `log('seen:' + caller.subject()); try { caller.${m}() } catch (e) { return 'swallowed' } return 'ran'`,
          ),
        );
        lines.length = 0;
        await verbProblem(await asBob(r), 501, "unsupported-feature", ":v");
        assert.ok(
          lines.some((l) => l.includes(`seen:${expectedPairwise("alice", "bob")}`)),
          `subject() answered before the abort: ${JSON.stringify(lines)}`,
        );
      });
    }

    it("without identity configured, caller.subject() is the stand-in's 501 and the next call works", async () => {
      const r = mk(undefined);
      await deployProbe(r, verb("return String(caller.subject())"));
      await verbProblem(await asBob(r), 501, "unsupported-feature", ":v");
      await put(r, "b:v", { src: verb("return 'up'") });
      const ok = await r.call("POST", "/b:v", { as: "alice", body: "x" });
      assert.equal(await ok.text(), "up");
    });

    it("a verb cannot find the key or the real subject through the guest's globals", async () => {
      const r = mk({ pairwiseKey: KEY });
      await deployProbe(
        r,
        verb(
          "return JSON.stringify([caller.subject(), Object.getOwnPropertyNames(caller), typeof globalThis.identity, typeof globalThis.key])",
        ),
      );
      const out = await okText(await asBob(r));
      assert.ok(!out.includes('"bob"'), "the real subject");
      assert.ok(!out.includes("00010203"), "the key");
    });
  });
}

describe("caller identity in a composed tree, pool", () => {
  let pool: Closable;
  before(async () => {
    pool = (await makePool()) as never;
  });
  after(() => pool.close());

  it("alice's parent and bob's child each read the identifier for their own owner", async () => {
    const r = rig({ runner: pool, identity: { pairwiseKey: KEY } });
    const dep = async (route: string, as: string, src: string, edge?: string) => {
      const res = await deploy(r, route, { as, src, ...(edge ? { query: calls(edge) } : {}) });
      assert.equal(res.status, 201, `deploying ${route}: ${await res.clone().text()}`);
      assert.ok((await putPolicy(r, `/${route}`, { execute: ["public"] }, as)).status < 300);
    };
    await dep("bob/c:v", "bob", verb("return caller.subject()"));
    await dep(
      "alice/p:v",
      "alice",
      verb("return JSON.stringify([caller.subject(), compose('bob/c:v', '')])"),
      "bob/c:v",
    );
    const res = await r.call("POST", "/alice/p:v", { as: "carol", body: "x" });
    assert.equal(res.status, 200, await res.clone().text());
    const [own, child] = JSON.parse(await res.text()) as [string, string];
    assert.equal(own, expectedPairwise("alice", "carol"));
    assert.equal(child, expectedPairwise("bob", "carol"));
    assert.notEqual(own, child);
  });
});
