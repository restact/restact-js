import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bearerProvider } from "../src/bearer.ts";
import type { PrincipalProvider } from "../src/index.ts";
import { assertProblem, DISCOVERY, fakeProvider, get, makeCore } from "./helpers.ts";

const HOST = "localhost:3000";
const send = (core: ReturnType<typeof makeCore>, method: string, headers: Record<string, string>) =>
  core.fetch(get(DISCOVERY, HOST, { method, headers }), {}, null);

// The check must hold whatever the provider, so every case runs against each of these.
const providers: [string, () => PrincipalProvider][] = [
  [
    "ambient (cookie-style, configured)",
    () => fakeProvider(undefined, { identityFields: ["cookie"] }),
  ],
  ["unconfigured (anonymous only)", () => fakeProvider(undefined, { configured: false })],
  [
    "bearer",
    () =>
      bearerProvider({
        issuer: "https://issuer.example",
        audience: "restact",
        algorithms: ["HS256"],
        key: new Uint8Array(32),
      }),
  ],
];

for (const [pname, mk] of providers) {
  describe(`cross-site check, provider: ${pname}`, () => {
    const core = () => makeCore({ principal: mk() });

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      it(`refuses a cross-origin ${method} by Origin: 403 forbidden`, async () => {
        const res = await send(core(), method, { origin: "https://evil.example" });
        await assertProblem(res, 403, "forbidden");
      });
    }

    for (const sfs of ["cross-site", "same-site"]) {
      it(`refuses an unsafe request with Sec-Fetch-Site: ${sfs}`, async () => {
        const res = await send(core(), "POST", { "sec-fetch-site": sfs });
        await assertProblem(res, 403, "forbidden");
      });
    }

    it("Sec-Fetch-Site wins over Origin when both are present", async () => {
      const res = await send(core(), "POST", {
        "sec-fetch-site": "cross-site",
        origin: `http://${HOST}`,
      });
      assert.equal(res.status, 403);
    });

    it("the origin null is always cross-origin", async () => {
      assert.equal((await send(core(), "POST", { origin: "null" })).status, 403);
    });

    it("a different port is a different origin", async () => {
      assert.equal((await send(core(), "POST", { origin: "http://localhost:4000" })).status, 403);
    });

    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      it(`does not refuse a cross-origin ${method} (safe method)`, async () => {
        const res = await send(core(), method, {
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        });
        assert.notEqual(res.status, 403);
      });
    }

    it("does not refuse a same-origin POST, by either signal", async () => {
      assert.notEqual((await send(core(), "POST", { origin: `http://${HOST}` })).status, 403);
      assert.notEqual(
        (await send(core(), "POST", { "sec-fetch-site": "same-origin" })).status,
        403,
      );
      assert.notEqual((await send(core(), "POST", { "sec-fetch-site": "none" })).status, 403);
    });

    it("a request with neither header did not come from a page and is unaffected", async () => {
      assert.notEqual((await send(core(), "POST", {})).status, 403);
    });

    it("an Authorization header is no evidence of same-origin", async () => {
      const res = await send(core(), "POST", {
        authorization: "Bearer anything",
        origin: "https://evil.example",
      });
      assert.equal(res.status, 403);
    });
  });
}

describe("cross-site check ordering", () => {
  it("refuses before authenticating, so a bad credential is 403 and the provider is not asked", async () => {
    const principal = fakeProvider(() => ({ refuse: "unauthorized" }));
    const res = await makeCore({ principal }).fetch(
      get(DISCOVERY, "localhost", {
        method: "POST",
        headers: { origin: "https://evil.example", authorization: "Bearer bad" },
      }),
      {},
      null,
    );
    await assertProblem(res, 403, "forbidden");
    assert.equal(principal.calls, 0);
  });
});

describe("origins option", () => {
  const listed = "https://app.example";
  const core = () => makeCore({ origins: [listed] });

  it("a listed origin passes even with Sec-Fetch-Site: cross-site", async () => {
    const res = await send(core(), "POST", { origin: listed, "sec-fetch-site": "cross-site" });
    // 405 is discovery's answer to POST: the request got past the cross-site check.
    assert.equal(res.status, 405);
  });

  it("an unlisted origin is refused when the list is non-empty", async () => {
    const res = await send(core(), "POST", {
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
    });
    await assertProblem(res, 403, "forbidden");
  });

  for (const bad of ["https://app.example/", "https://APP.example", "", "null"]) {
    it(`an entry ${JSON.stringify(bad)} is a construction error`, () => {
      assert.throws(() => makeCore({ origins: [bad] }));
    });
  }
});
