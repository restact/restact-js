// Express passes the core's verb-output headers through unchanged for a view's produces (restact-js#531). The rules
// themselves are owned and tested in packages/core/test/presentation.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { anchored, BASE, listen, MAJORS, rig } from "./harness.ts";

const UI = "application/vnd.restact.ui+json";

for (const [name, ex] of MAJORS) {
  describe(`${name}: view response headers`, () => {
    it("passes Content-Type, nosniff and the CSP through, with no attachment", async () => {
      const r = rig(ex);
      const s = await listen(r.app);
      try {
        await anchored(s.origin, "library:homeView");
        const dep = await fetch(
          `${s.origin}${BASE}/act/modules?verb=${encodeURIComponent("library:homeView")}&kind=function&produces=${encodeURIComponent(UI)}`,
          {
            method: "POST",
            headers: { "content-type": "text/javascript" },
            body: "export default () => 1",
          },
        );
        assert.equal(dep.status, 201, await dep.clone().text());
        const res = await fetch(`${s.origin}${BASE}/act/library:homeView`);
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
