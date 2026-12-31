// ADR 0039 section 2: an HTTP verb may be an accessor. Redirects are refused on the name, and H l.450-452's status rule
// holds at every entry: no 3xx, 201 only from create, 204 only from create, update, set and delete. A1 reaches this
// through explicit invocations (POST or GET on the verb route); dispatch is A2. H is draft-byrd-restact-http-verbs-00.md.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem } from "./helpers.ts";
import { dep, type HRig, hput, httpRig, refusedDeploy, send } from "./http.helpers.ts";

const FN = ["get", "list"] as const;
const ACT = ["create", "update", "set", "delete"] as const;
const ALL = [...FN, ...ACT];
const kindOf = (n: string) => (n === "get" || n === "list" ? "function" : "action");
const rigOn = () => httpRig({ accessors: true });
// A function is invoked with GET, an action with POST.
const call = (r: HRig, n: string) =>
  send(r, kindOf(n) === "function" ? "GET" : "POST", `/obj:${n}`);

describe("an accessor name takes no redirect grant (H l.353-360)", () => {
  for (const name of ALL) {
    for (const grant of ["same-origin", "listed-origins"]) {
      it(`${name} with redirects=${grant} is 400 naming redirects and deploys nothing`, async () => {
        const r = rigOn();
        const q = `http=true&redirects=${grant}`;
        await refusedDeploy(r, await dep(r, `obj:${name}`, q, kindOf(name)), "redirects");
      });
    }
  }

  it("the same grant on an ordinary name stays accepted", async () => {
    const r = rigOn();
    const res = await dep(r, "obj:feed", "http=true&redirects=same-origin", "action");
    assert.equal(res.status, 201, await res.clone().text());
  });
});

describe("the statuses an accessor may answer (H l.450-452)", () => {
  const allowed: [string, number][] = [
    ["create", 201],
    ["create", 204],
    ["update", 204],
    ["set", 204],
    ["delete", 204],
  ];
  for (const [name, status] of allowed) {
    it(`${name} answering ${status} is passed through`, async () => {
      const r = rigOn();
      await hput(r, `obj:${name}`, [["res", "status", status]], "", kindOf(name));
      assert.equal((await call(r, name)).status, status);
    });
  }

  const refused: [string, number][] = [
    ["get", 201],
    ["get", 204],
    ["list", 201],
    ["list", 204],
    ["update", 201],
    ["set", 201],
    ["delete", 201],
  ];
  for (const [name, status] of refused) {
    it(`${name} answering ${status} is 500 invalid-verb-response`, async () => {
      const r = rigOn();
      await hput(r, `obj:${name}`, [["res", "status", status]], "", kindOf(name));
      await assertProblem(await call(r, name), 500, "invalid-verb-response");
    });
  }

  for (const name of ALL) {
    it(`${name} answering a 3xx is 500 invalid-verb-response`, async () => {
      const r = rigOn();
      const status = kindOf(name) === "function" ? 302 : 303;
      await hput(
        r,
        `obj:${name}`,
        [
          ["res", "status", status],
          ["res", "field", "Location", "/x"],
        ],
        "",
        kindOf(name),
      );
      await assertProblem(await call(r, name), 500, "invalid-verb-response");
    });
  }

  // The rule belongs to the six names: an ordinary function may still answer 204.
  it("an ordinary function answering 204 and an ordinary action answering 201 are unchanged", async () => {
    const r = rigOn();
    await hput(r, "obj:look", [["res", "status", 204]], "", "function");
    await hput(r, "obj:feed", [["res", "status", 201]], "", "action");
    assert.equal((await send(r, "GET", "/obj:look")).status, 204);
    assert.equal((await send(r, "POST", "/obj:feed")).status, 201);
  });
});
