import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore } from "../src/index.ts";
import {
  assertProblem,
  BASE,
  DISCOVERY,
  fakeProvider,
  get,
  makeCore,
  spyStore,
} from "./helpers.ts";

describe("basePath grammar", () => {
  const bad = [
    "/",
    "restact",
    "/restact/",
    "/a//b",
    "/.",
    "/..",
    "/a/./b",
    "/a/../b",
    "/a b",
    "/a?b",
    "/a#b",
    "/%zz",
    "/a\\b",
    "//a",
  ];
  for (const basePath of bad) {
    it(`createCore refuses ${JSON.stringify(basePath)}`, () => {
      assert.throws(() => makeCore({ basePath }));
    });
  }
  for (const basePath of ["", "/restact", "/a/b", "/a-b_c.d~", "/%41"]) {
    it(`createCore accepts ${JSON.stringify(basePath)}`, () => {
      assert.doesNotThrow(() => makeCore({ basePath }));
    });
  }
});

describe("base-path router", () => {
  it("answers discovery at <base>/.well-known/restact", async () => {
    const res = await makeCore().fetch(get(DISCOVERY), {}, null);
    assert.equal(res.status, 200);
  });

  it("answers discovery at /.well-known/restact for the empty base", async () => {
    const res = await makeCore({ basePath: "" }).fetch(get("/.well-known/restact"), {}, null);
    assert.equal(res.status, 200);
  });

  const outside = [
    "/restactx/.well-known/restact",
    "/restactx/act/x",
    "/restact-evil/.well-known/restact",
    "/other/.well-known/restact",
    "/.well-known/restact", // not answered at the origin under a prefix
    "/",
    "/act/modules",
  ];
  for (const path of outside) {
    it(`${path} under base ${BASE} is 404 not-found and reaches no principal and no store`, async () => {
      const m = memoryStore();
      const objects = spyStore(m.objects);
      const verbs = spyStore(m.verbs);
      const principal = fakeProvider();
      const core = makeCore({ objects, verbs, principal });
      const res = await core.fetch(get(path), {}, null);
      await assertProblem(res, 404, "not-found");
      assert.deepEqual(objects.calls, []);
      assert.deepEqual(verbs.calls, []);
      assert.equal(principal.calls, 0);
    });
  }

  it("the store spy counts calls, so the 404 test above is not vacuous", async () => {
    const s = spyStore(memoryStore().objects);
    await s.getObject("/a");
    assert.deepEqual(s.calls, ["getObject"]);
  });

  it("never takes the base from a request header field", async () => {
    const core = makeCore();
    for (const h of [
      "x-forwarded-prefix",
      "x-forwarded-path",
      "x-original-uri",
      "x-forwarded-host",
    ]) {
      const spoofed = await core.fetch(
        get("/evil/.well-known/restact", "localhost", { headers: { [h]: "/evil" } }),
        {},
        null,
      );
      assert.equal(spoofed.status, 404, `${h} must not steer the base`);
      const real = await core.fetch(
        get(DISCOVERY, "localhost", { headers: { [h]: "/other" } }),
        {},
        null,
      );
      assert.equal(real.status, 200, `${h} must not move the base`);
    }
  });

  it("two cores with different bases do not answer for each other", async () => {
    const a = makeCore({ basePath: "/a" });
    assert.equal((await a.fetch(get("/b/.well-known/restact"), {}, null)).status, 404);
    assert.equal((await a.fetch(get("/a/.well-known/restact"), {}, null)).status, 200);
  });

  it("a base that is percent-encoded or in another case is not the base", async () => {
    const core = makeCore();
    for (const path of [
      "/restact%2f.well-known/restact",
      "/restact%2F.well-known/restact",
      "/RESTACT/.well-known/restact",
      "/Restact/.well-known/restact",
    ]) {
      assert.equal((await core.fetch(get(path), {}, null)).status, 404, path);
    }
  });
});

describe("the /act root", () => {
  for (const path of [`${BASE}/act`, `${BASE}/act/`]) {
    it(`${path} is 404 not-found, not a malformed object path`, async () => {
      await assertProblem(await makeCore().fetch(get(path), {}, null), 404, "not-found");
    });
  }
});

describe("HEAD answers", () => {
  it("a refused or not-found HEAD carries the status and fields but no body", async () => {
    const core = makeCore();
    for (const path of ["/elsewhere", `${BASE}/nothing`]) {
      const res = await core.fetch(get(path, "localhost", { method: "HEAD" }), undefined, null);
      assert.equal(res.status, 404);
      assert.equal(res.headers.get("content-type"), "application/problem+json");
      assert.equal(res.body, null);
    }
  });
});
