// ADR 0039 section 6: one function gives the Allow of an object path, and OPTIONS and every 405 on the path use it, so
// what the server says it serves is what it serves (stackumi/restactd#577, stackumi/restactd#1173). It reads
// definitions and never policy, so every caller gets the same value, and a store failure is 503.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import {
  type ARig,
  acc,
  ask,
  deployAll,
  flaky,
  type Name,
  none,
  OBJ,
  world,
} from "./accessor.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { readOnly } from "./object.helpers.ts";

afterEach(() => mock.restoreAll());

const ORDER = ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"];
// The spec's table, written out: today's methods, then what each resolving accessor adds, in the fixed order.
function expected(have: Name[], writable: boolean) {
  const s = new Set(["GET", "HEAD", "OPTIONS"]);
  if (writable) {
    s.add("PUT");
    s.add("DELETE");
  }
  if (have.includes("update")) s.add("PUT");
  if (have.includes("set") || have.includes("update")) s.add("PATCH");
  if (have.includes("create")) s.add("POST");
  if (have.includes("delete")) s.add("DELETE");
  return ORDER.filter((m) => s.has(m)).join(", ");
}
const allow = (res: Response) => res.headers.get("allow");

const SETS: Name[][] = [
  [],
  ["get"],
  ["list"],
  ["update"],
  ["set"],
  ["create"],
  ["delete"],
  ["update", "delete", "create", "set"],
  ["get", "list", "set"],
];

describe("OPTIONS and 405 give the same single Allow value (O l.1030-1034)", () => {
  it("spot checks of the table, as literals", async () => {
    const rw = await world();
    assert.equal(allow(await ask(rw, "OPTIONS", OBJ)), "GET, HEAD, PUT, DELETE, OPTIONS");
    await deployAll(rw, ["set", "create"]);
    assert.equal(
      allow(await ask(rw, "OPTIONS", OBJ)),
      "GET, HEAD, PUT, PATCH, POST, DELETE, OPTIONS",
    );
    const ro = await world({ objects: readOnly });
    assert.equal(allow(await ask(ro, "OPTIONS", OBJ)), "GET, HEAD, OPTIONS");
    await deployAll(ro, ["update"]);
    assert.equal(allow(await ask(ro, "OPTIONS", OBJ)), "GET, HEAD, PUT, PATCH, OPTIONS");
  });

  for (const writable of [true, false]) {
    for (const have of SETS) {
      it(`${writable ? "a writable" : "a read-only"} store with ${have.join(", ") || "no accessors"}`, async () => {
        const r = await world(writable ? {} : { objects: readOnly });
        await deployAll(r, have);
        const want = expected(have, writable);
        const opt = await ask(r, "OPTIONS", OBJ);
        assert.equal(opt.status, 204);
        assert.equal(allow(opt), want, "OPTIONS");
        // A method the path does not serve is 405 with the very same value.
        const refused = ["PATCH", "POST"].find((m) => !want.split(", ").includes(m));
        if (refused) {
          const res = await ask(r, refused, OBJ, { body: "{}" });
          await assertProblem(res, 405, "method-not-allowed");
          assert.equal(allow(res), want, `the 405 to ${refused}`);
          none(r);
        }
      });
    }
  }

  it("a method the Allow lists is served, and one it omits is 405", async () => {
    const r = await world();
    await deployAll(r, ["create"]);
    assert.equal((await ask(r, "POST", OBJ, { body: "{}" })).status, 200);
    await assertProblem(await ask(r, "PATCH", OBJ, { body: "{}" }), 405, "method-not-allowed");
  });

  it("is the same for every caller, the owner, a stranger and the anonymous (no policy in it)", async () => {
    const r = await world();
    await acc(r, "pets/fido:update", { exec: "owner" });
    await acc(r, "pets/fido:delete", { exec: "owner" });
    const seen = new Set<string | null>();
    for (const as of ["alice", "bob", null]) {
      const res = await ask(r, "OPTIONS", OBJ, { as });
      assert.equal(res.status, 204, String(as));
      seen.add(allow(res));
      const no = await ask(r, "POST", OBJ, { as, body: "{}" });
      if (no.status === 405) seen.add(allow(no));
    }
    assert.deepEqual([...seen], ["GET, HEAD, PUT, PATCH, DELETE, OPTIONS"]);
  });
});

describe("a definition read that fails is 503, never a guess at the Allow", () => {
  const down = { on: false, name: undefined as string | undefined };
  const failing = async (name?: string) => {
    const r = await world({ verbs: flaky(down) });
    await deployAll(r, ["get", "list", "update"]);
    down.on = true;
    down.name = name;
    return r;
  };
  afterEach(() => {
    down.on = false;
  });

  for (const method of ["OPTIONS", "PATCH", "POST"]) {
    it(`${method} is 503 unavailable and nothing runs`, async () => {
      const r: ARig = await failing();
      const res = await ask(r, method, OBJ, { body: "{}" });
      await assertProblem(res, 503, "unavailable");
      none(r);
    });
  }

  it("a store failure on get is 503 for a GET: list is not tried in its place", async () => {
    const r = await failing("get");
    await assertProblem(await ask(r, "GET", OBJ), 503, "unavailable");
    none(r);
  });

  it("a store failure on update is 503 for a PUT: the stored write does not run in its place", async () => {
    const r = await failing("update");
    await assertProblem(await ask(r, "PUT", OBJ, { body: '{"n":2}' }), 503, "unavailable");
    down.on = false;
    assert.deepEqual((await r.inner.getObject(OBJ))?.members, { n: 1 });
  });
});
