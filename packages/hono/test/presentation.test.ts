// Black-box check of the presentation extension (restact-js#531) through the Hono adapter; the core tests own the rules.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { anchored, BASE, listen, rig } from "./harness.ts";

const UI = "application/vnd.restact.ui+json";
const q = (kind: string) =>
  `verb=${encodeURIComponent("library:homeView")}&kind=${kind}&produces=${encodeURIComponent(UI)}`;

describe("hono: presentation verbs over HTTP", () => {
  let srv: Awaited<ReturnType<typeof listen>>;
  let r: ReturnType<typeof rig>;
  before(async () => {
    r = rig();
    srv = await listen(r.app);
    await anchored(srv.origin, "library:homeView");
  });
  after(() => srv.close());
  const deploy = (kind: string) =>
    fetch(`${srv.origin}${BASE}/v1/modules?${q(kind)}`, {
      method: "POST",
      headers: { "content-type": "text/javascript" },
      body: "export default () => 1",
    });

  it("refuses kind=action and accepts kind=function, then tags, serves and hardens the view", async () => {
    assert.equal((await deploy("action")).status, 400);
    assert.equal((await deploy("function")).status, 201);

    const doc = (await (await fetch(`${srv.origin}${BASE}/.well-known/restact`)).json()) as {
      service: { features: string[] };
      verbs: { route: string; verb: { role?: string } }[];
    };
    assert.ok(doc.service.features.includes("presentation-verbs"));
    assert.equal(doc.verbs.find((v) => v.route.endsWith("library:homeView"))?.verb.role, "view");

    const res = await fetch(`${srv.origin}${BASE}/v1/library:homeView`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), UI);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal(res.headers.get("content-disposition"), null);
    // The adapter handed the request to the core, so the headers above are the core's.
    assert.ok(r.fetched.length > 0, "core.fetch was reached");
  });
});
