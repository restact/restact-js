// ADR 0028 section 7 against the real drivers: a committed component that reads identity, on the Node pool and in
// process. The fake-driver tests in identityWasm.test.ts stop at the options handed to the driver.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { deploy, putPolicy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { expectedPairwise, KEY } from "./identity.helpers.ts";
import { fixture, WASM } from "./wasm.helpers.ts";

type Closable = { close(): Promise<void> };
type Runner = NonNullable<Parameters<typeof rig>[0]>["runner"] & Closable;
type Rig = ReturnType<typeof rig>;
const ROUTE = "a:v";

async function deployReader(r: Rig) {
  const res = await deploy(r, ROUTE, { as: "alice", ct: WASM, src: fixture("identity") });
  assert.equal(res.status, 201, `deploy: ${await res.clone().text()}`);
  const p = await putPolicy(r, `/${ROUTE}`, { execute: ["public"] });
  assert.ok(p.status < 300, `policy: ${p.status}`);
}
const post = (r: Rig, as?: string) =>
  r.call("POST", `/${ROUTE}`, { ...(as === undefined ? {} : { as }), body: "x" });

describe("a component that reads identity, on the real drivers", { timeout: 120_000 }, () => {
  let pool: Runner;
  let inProcess: Runner;
  before(async () => {
    pool = (await makePool()) as never;
    inProcess = (await makeRunner()) as never;
  });
  after(async () => {
    await pool.close();
    await inProcess.close();
  });

  for (const kind of ["pool", "in-process"] as const) {
    const runner = () => (kind === "pool" ? pool : inProcess);

    it(`on the ${kind}: a signed-in caller reads P(owner, caller) from the component`, async () => {
      const r = rig({ runner: runner(), httpVerbs: {}, identity: { pairwiseKey: KEY } });
      await deployReader(r);
      const res = await post(r, "bob");
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), expectedPairwise("alice", "bob"));
    });

    it(`on the ${kind}: an anonymous caller reads no subject, an empty payload`, async () => {
      const r = rig({ runner: runner(), httpVerbs: {}, identity: { pairwiseKey: KEY } });
      await deployReader(r);
      const res = await post(r);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), "");
    });

    it(`on the ${kind}: disclosure hands the component the real subject`, async () => {
      const r = rig({ runner: runner(), httpVerbs: {}, identity: { discloseRealIdentity: true } });
      await deployReader(r);
      assert.equal(await (await post(r, "bob")).text(), "bob");
    });

    // The stored import list outlives the option: with identity gone the import is unsupplied, so the call reaches
    // the runner's stand-in (ADR 0028 section 7, last bullet) and the pairwise value is never produced.
    it(`on the ${kind}: a component stored with identity, run after it is removed, gets the stand-in's 501`, async () => {
      const r1 = rig({ runner: runner(), httpVerbs: {}, identity: { pairwiseKey: KEY } });
      await deployReader(r1);
      const r2 = rig({
        runner: runner(),
        httpVerbs: {},
        objects: () => r1.inner,
        verbs: () => r1.innerVerbs,
        artifacts: () => r1.innerArtifacts,
      });
      const res = await post(r2, "bob");
      const text = await res.clone().text();
      assert.ok(!text.includes(expectedPairwise("alice", "bob")), "no identifier without identity");
      await assertProblem(res, 501, "unsupported-feature");
    });
  }
});
