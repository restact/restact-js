// Strict-binding versions of tests that run on implicit binding elsewhere, where binding changes the answer
// (verbProperties.test.ts, deploy.test.ts, pathCap.test.ts). The originals stay as they are.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { anchor, problem, putRaw, strictRig, verbState } from "./binding.helpers.ts";
import { snapshot } from "./dataPlane.helpers.ts";
import { deploy, putCode, putPolicy, ROUTE, SRC2, stored } from "./deploy.helpers.ts";

const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const ok = (r: Response) => r.status >= 200 && r.status < 300;

// verbProperties.test.ts "an authorized verb act proceeds though the caller may not read the object", under strict:
// the verb's owner owns the anchor, so a hidden anchor does not stop the owner, and a verb grantee who does not own
// the anchor is stopped by the binding instead.
describe("strict: an authorized verb act on an anchor others may not read", () => {
  const hidden = { read: ["owner"] };
  const acts: [string, (r: ReturnType<typeof strictRig>, who: string) => Promise<Response>][] = [
    ["PUT code", (r, who) => putCode(r, "/notes:sum", { as: who, src: SRC2 })],
    ["PUT policy", (r, who) => putPolicy(r, "/notes:sum", { execute: ["owner"] }, who)],
    ["DELETE code", (r, who) => r.call("DELETE", "/notes:sum/code", { as: who })],
    ["POST /modules replacing", (r, who) => deploy(r, "notes:sum", { as: who, src: SRC2 })],
  ];
  for (const [name, act] of acts) {
    it(`the verb's owner, who owns the hidden anchor, can ${name}`, async () => {
      const r = strictRig();
      await anchor(r, "/notes", "alice", hidden);
      assert.equal((await deploy(r, "notes:sum", { as: "alice" })).status, 201);
      const res = await act(r, "alice");
      assert.ok(ok(res), `${name}: ${res.status}`);
      if (name === "DELETE code") assert.deepEqual(await stored(r), []);
      else if (name !== "PUT policy")
        assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC2);
    });
  }
  for (const name of ["PUT code", "POST /modules replacing"]) {
    it(`a write-grantee of the verb who neither owns nor may read the anchor is refused on ${name}, as for a missing anchor`, async () => {
      const act = acts.find((a) => a[0] === name)?.[1] as (typeof acts)[number][1];
      const r = strictRig();
      await anchor(r, "/notes", "alice", hidden);
      await deploy(r, "notes:sum", { as: "alice" });
      await putPolicy(r, "/notes:sum", { write: ["sub:carol"] });
      const before = await verbState(r);
      const got = await snapshot(await act(r, "carol"));
      assert.equal(got.status, 409);
      assert.equal(await verbState(r), before, "the verb is unchanged");
      const absent = strictRig();
      await putRaw(absent, "notes:sum", { owner: "alice", policy: { write: ["sub:carol"] } });
      assert.deepEqual(got, await snapshot(await act(absent, "carol")));
    });
  }
});

// verbProperties.test.ts "a new verb on a hidden object's path is created as on a free path", under strict: a caller
// who does not own the hidden object is told what a caller on a free path is told: there is no anchor.
describe("strict: a new verb on a hidden object's path is refused as on a free path", () => {
  const creates: [string, (r: ReturnType<typeof strictRig>, src?: string) => Promise<Response>][] =
    [
      [
        "POST /modules",
        (r, src) => deploy(r, "notes:fresh", { as: "carol", ...(src ? { src } : {}) }),
      ],
      [
        "PUT code",
        (r, src) => putCode(r, "/notes:fresh", { as: "carol", ...(src ? { src } : {}) }),
      ],
    ];
  for (const [name, act] of creates) {
    for (const maxObjectBytes of [undefined, 64]) {
      const src = maxObjectBytes ? "x".repeat(200) : undefined;
      it(`${name}${src ? ", an oversize script" : ""}: carol gets the same 409 with and without bob's hidden /notes`, async () => {
        const opts = maxObjectBytes ? { maxObjectBytes } : {};
        const r = strictRig(opts);
        await anchor(r, "/notes", "bob", { read: ["owner"] });
        const free = strictRig(opts);
        const got = await snapshot(await act(r, src));
        assert.equal(got.status, 409, got.body);
        assert.deepEqual(got, await snapshot(await act(free, src)));
        assert.deepEqual(await stored(r), []);
      });
    }
  }
});

// deploy.test.ts "a stranger's oversize replacement is answered alike with or without an object at the path".
describe("strict: a stranger's oversize replacement is answered alike with or without an object", () => {
  it("both are 409 object-binding, not 413, and the verb stays", async () => {
    const big = "x".repeat(200);
    const mk = async (withObject: boolean) => {
      const r = strictRig({ maxObjectBytes: 64 });
      await putRaw(r, ROUTE, { owner: "alice" });
      if (withObject) await anchor(r, "/animals/dogs/fido", "bob", { read: ["owner"] });
      return r;
    };
    const want = await snapshot(await deploy(await mk(false), ROUTE, { as: "carol", src: big }));
    assert.equal(want.status, 409);
    assert.deepEqual(
      await snapshot(await deploy(await mk(true), ROUTE, { as: "carol", src: big })),
      want,
    );
  });
  it("the anchor's owner who is also the verb's owner gets the 413", async () => {
    const r = strictRig({ maxObjectBytes: 64 });
    await anchor(r, "/animals/dogs/fido", "alice");
    await problem(
      await deploy(r, ROUTE, { as: "alice", src: "x".repeat(200) }),
      413,
      "payload-too-large",
    );
  });
});

// pathCap.test.ts "object and verb at one path": under strict the verb needs its object, created first.
describe("strict: object and verb at one path of 1024 bytes", () => {
  it("the object is created, then the verb is bound to it and invoked", async () => {
    const path = "p".repeat(1024);
    const r = strictRig();
    assert.equal((await r.call("PUT", `/${path}`, { as: "alice", body: { n: 1 } })).status, 201);
    assert.equal((await deploy(r, `${path}:v`, { as: "alice" })).status, 201);
    assert.equal((await r.call("POST", `/${path}:v`, { as: "alice", body: "x" })).status, 200);
    const got = await r.call("GET", `/${path}`, { as: "alice" });
    assert.equal(got.status, 200);
    assert.equal(((await got.json()) as { n: number }).n, 1);
  });
});
