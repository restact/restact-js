// Black-box check of the presentation extension (restact-js#531) through the Express adapter; the core tests own the rules.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { anchored, BASE, listen, MAJORS, rig } from "./harness.ts";

const UI = "application/vnd.restact.ui+json";
const q = (kind: string) =>
  `verb=${encodeURIComponent("library:homeView")}&kind=${kind}&produces=${encodeURIComponent(UI)}`;

for (const [name, ex] of MAJORS) {
  describe(`${name}: presentation verbs over HTTP`, () => {
    it("refuses kind=action and accepts kind=function, then tags, serves and hardens the view", async () => {
      const r = rig(ex);
      const s = await listen(r.app);
      try {
        await anchored(s.origin, "library:homeView");
        const deploy = (kind: string) =>
          fetch(`${s.origin}${BASE}/v1/modules?${q(kind)}`, {
            method: "POST",
            headers: { "content-type": "text/javascript" },
            body: "export default () => 1",
          });
        assert.equal((await deploy("action")).status, 400);
        assert.equal((await deploy("function")).status, 201);

        const doc = (await (await fetch(`${s.origin}${BASE}/.well-known/restact`)).json()) as {
          service: { features: string[] };
          verbs: { route: string; verb: { role?: string } }[];
        };
        assert.ok(doc.service.features.includes("presentation-verbs"));
        assert.equal(
          doc.verbs.find((v) => v.route.endsWith("library:homeView"))?.verb.role,
          "view",
        );

        const res = await fetch(`${s.origin}${BASE}/v1/library:homeView`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("content-type"), UI);
        assert.equal(res.headers.get("x-content-type-options"), "nosniff");
        assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'none'/);
        assert.equal(res.headers.get("content-disposition"), null);
        assert.ok(r.fetched.length > 0, "core.fetch was reached");
      } finally {
        await s.close();
      }
    });
  });
}
