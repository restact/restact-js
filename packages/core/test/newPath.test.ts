import assert from "node:assert/strict";
import { it } from "node:test";
import { memoryStore } from "../src/index.ts";
import { rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { deploy, putCode } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putRaw } from "./invoke.helpers.ts";
import { act, nrig } from "./native.helpers.ts";
import { invalidPath, newPathCases } from "./newPath.cases.ts";
import { asyncStore, json, losing, objectRig, refusal, rewrite, run } from "./object.helpers.ts";

newPathCases("memoryStore", memoryStore);

const bad = "private\u200bname";
const alice = { as: "alice" };
const write = { ...alice, body: { n: 1 } };
const url = (s: string) => `/a/${encodeURIComponent(s)}`;

it("checks decoded segments, including default ignorables and misplaced exceptions", async () => {
  const r = rig();
  for (const s of [
    "a\nb",
    "a\u0085",
    "x\u0600",
    "a\u2028",
    "a\u2029",
    "a\u00a0",
    "a\u202e",
    "a\u034f",
    "a\u3164",
    "a\u2800",
    "a\u{e0001}",
    " a",
    "a ",
    "a /b",
    "a/ b",
    "a\u200c",
    "a\u200d🙂",
    "\u200d",
    "a\ufe0f",
    "é\u200d\u200c",
    "é\ufe0f\ufe0f",
    "é/\u200c",
    "1\ufe0f",
    "a\ufe0f\u20e3",
    "é\u200d\ufe0f",
    "a\u{e0100}",
  ]) {
    await invalidPath(await r.call("PUT", url(s), write));
  }
});

it("admits internal spaces, distinct spellings, joiners, selectors and keycaps", async () => {
  const r = rig();
  for (const s of [
    "a b",
    "é",
    "e\u0301",
    "می\u200cروم",
    "👩\u200d💻",
    "❤\ufe0f\u200d🔥",
    "字\u{e0100}\u200c",
    "ᠠ\u180b",
    "1\ufe0f\u20e3",
    "#\ufe0f\u20e3",
    "*\ufe0f\u20e3",
    "%0A",
  ]) {
    assert.equal((await r.call("PUT", url(s), write)).status, 201);
    assert.ok(await r.inner.getObject(`/a/${s}`));
  }
});

it("checks creation before mayCreate, preserving authentication and existing write-only grants", async () => {
  let asked = false;
  const r = rig({
    mayCreate: () => {
      asked = true;
      return false;
    },
  });
  const path = `/${bad}`;
  await assertProblem(await r.call("PUT", path, { body: {} }), 401, "unauthorized");
  await invalidPath(await r.call("PUT", path, { as: "alice", body: { x: null } }));
  assert.equal(asked, false);
  await seed(r.inner, path, { owner: "bob", policy: { read: ["owner"], write: ["public"] } });
  assert.equal((await r.call("PUT", path, write)).status, 200);
  await invalidPath(
    await r.call("PUT", path, { as: "alice", body: { $policy: { read: "public" } } }),
  );
});

it("checks new definitions, overrides and decoded calls without repeating their paths", async () => {
  const r = objectRig();
  await put(r, "a:v");
  const route = `a/{id}/${bad}:v`;
  for (const [param, res] of [
    ["verb", await deploy(r, route, alice)],
    ["verb", await putCode(r, `/a/${bad}:v`, alice)],
    [
      "calls",
      await deploy(r, "ok:v", {
        as: "alice",
        query: `calls=a:v,${encodeURIComponent(`${bad}:x`)}`,
      }),
    ],
  ] as const) {
    const body = await invalidPath(res);
    assert.deepEqual(body.errors, [{ detail: body.detail, source: { parameter: param } }]);
  }
  await put(r, "a/👩\u200d💻:work", { query: `calls=${encodeURIComponent("می\u200cروم:x")}` });
});

it("validates native registrations and their declared calls", () => {
  const handler = () => new Uint8Array();
  assert.throws(() => nrig([act(`${bad}:v`, handler)]), /nativeVerbs.*route.*blank character/);
  assert.throws(
    () => nrig([act("a:v", handler, { calls: [{ route: `${bad}:x`, kind: "action" }] })]),
    /nativeVerbs.*calls.*blank character/,
  );
});

it("keeps a legacy verb callable and its stored object writable by the verb", async () => {
  const r = objectRig();
  const path = `a/${bad}`;
  await putRaw(r, `${path}:v`);
  await seed(r.inner, `/${path}`);
  r.use(async (o) => {
    await o.set?.("n", json("2"));
    return o.shapeAt?.("a");
  });
  const { out } = await run(r, `${path}:v`);
  assert.deepEqual((out as { children: string[] }).children, [path]);
  assert.equal((await r.inner.getObject(`/${path}`))?.members.n, 2);
});

it("a shared property can be written without creating the addressed object", async () => {
  const r = objectRig({
    dataProperties: [{ pattern: "a/{id}", name: "n", scope: "shared", acl: { write: ["public"] } }],
  });
  await put(r, "a/{id}:v");
  r.use(async (o) => {
    await o.set?.("n", json("2"));
    return "done";
  });
  assert.equal((await run(r, `a/${bad}:v`)).out, "done");
  assert.equal(await r.inner.getObject(`/a/${bad}`), undefined);
  assert.equal((await r.inner.getObject("/@shared/a/{id}"))?.members.n, 2);
});

it("answers a hidden object like an absent one for direct and conditional sets, but never creates on removal", async () => {
  const r = objectRig({ objects: asyncStore });
  await put(r, "a:v");
  r.use(async (o) => [
    await refusal(() => o.setAt?.(bad, "n", json("1"))),
    await refusal(() => o.setAtIf?.(bad, "n", json("1"), undefined)),
    await refusal(() => o.removeAt?.(bad, "n")),
    await refusal(() => o.deleteAt?.(bad)),
  ]);
  const free = (await run(r, "a:v")).out as { code: string; message: string }[];
  assert.deepEqual(
    free.map((x) => x.code),
    ["invalid-input", "invalid-input", "not-found", "not-found"],
  );
  assert.match(String(free[0]?.message), /blank character/);
  await seed(r.inner, `/${bad}`, {
    owner: "bob",
    policy: { read: ["owner"], write: ["owner"], delete: ["owner"] },
  });
  assert.deepEqual((await run(r, "a:v")).out, free);
});

it("refuses bound creation at the call and checks again if the object disappears before commit", async () => {
  const r = objectRig();
  await put(r, "a:v");
  const path = `/a/${bad}`;
  let held = false;
  r.use(async (o) => {
    await o.set?.("n", json("2"));
    held = true;
    return "done";
  });
  await invalidPath((await run(r, `a/${bad}:v`)).res, 422);
  assert.equal(held, false);
  const version = await seed(r.inner, path);
  r.use(async (o) => {
    await o.set?.("n", json("2"));
    await r.inner.deleteObject?.(path, version);
    return "done";
  });
  await invalidPath((await run(r, `a/${bad}:v`)).res, 422);
  assert.equal(await r.inner.getObject(path), undefined);
});

it("refuses an HTTP verb's held write to another new path", async () => {
  const r = objectRig({ http: true });
  await put(r, "a:v", { query: "http=true" });
  r.use(async (o) => {
    await o.setAt?.(bad, "n", json("1"));
    return "done";
  });
  await invalidPath((await run(r, "a:v")).res, 422);
  assert.equal(await r.inner.getObject(`/${bad}`), undefined);
});

it("a free or hidden path gets the character refusal before If-Match", async () => {
  const r = rig();
  const path = `/${bad}`;
  const conditional = (as: string) =>
    r.call("PUT", path, { ...write, as, headers: { "if-match": '"stale"' } });
  const free = await conditional("bob");
  await invalidPath(free.clone());
  await seed(r.inner, path, { policy: { read: ["owner"], write: ["owner"] } });
  assert.deepEqual(await snapshot(await conditional("bob")), await snapshot(free));
  await assertProblem(await conditional("alice"), 412, "precondition-failed");
});

it("a held removal that loses access before commit still creates nothing", async () => {
  const r = objectRig();
  await put(r, "a:v");
  const path = `/a/${bad}`;
  await seed(r.inner, path, { owner: "bob", policy: { read: ["public"], write: ["public"] } });
  r.use(async (o) => {
    await o.remove?.("n");
    await rewrite(r.inner, path, { policy: { read: ["owner"], write: ["owner"] } });
    return "done";
  });
  await assertProblem((await run(r, `a/${bad}:v`)).res, 404, "not-found");
  assert.equal((await r.inner.getObject(path))?.members.n, 1);
});

for (const method of ["PUT", "setAt"]) {
  it(`${method} cannot recreate an object deleted during the conditional write`, async () => {
    const path = `/${bad}`;
    const r = objectRig({ objects: losing(1, (s) => s.deleteObject?.(path, version)) });
    const version = await seed(r.inner, path);
    if (method === "PUT") {
      await invalidPath(await r.call("PUT", path, write));
    } else {
      await put(r, "a:v");
      r.use(async (o) => {
        await o.setAt?.(bad, "n", json("2"));
        return "done";
      });
      await invalidPath((await run(r, "a:v")).res, 422);
    }
    assert.equal(await r.inner.getObject(path), undefined);
  });
}
