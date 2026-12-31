// The Mount rule of packages/hono/README.md: secureHeaders scoped to the host's own paths, or passed `overwrite: false`
// (hono 4.13.19 and later), leaves the core's CSP alone.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { BASE, deploy, listen, rig } from "./harness.ts";

// The core's policy (packages/core/src/invoke.ts, CSP): the host's own differs, so the two cannot be confused.
const CORE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src http: https:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const HOST_CSP = "default-src 'self'";

describe("hono secureHeaders scoped to /app/*", () => {
  let srv: Awaited<ReturnType<typeof listen>>;
  before(async () => {
    // Registered before the mount, as the README shows: a middleware added after it never runs on the mount.
    const host = new Hono();
    host.use("/app/*", secureHeaders({ contentSecurityPolicy: { defaultSrc: ["'self'"] } }));
    host.get("/app/page", (c) => c.text("hi"));
    host.route("/", rig().app);
    srv = await listen(host);
    await deploy(srv.origin, "pages/p:html", "text/html");
  });
  after(() => srv.close());

  it("the host's own route gets the host's policy (the middleware is in effect)", async () => {
    const res = await fetch(`${srv.origin}/app/page`);
    assert.equal(res.headers.get("content-security-policy"), HOST_CSP);
  });

  it("POST of a text/html verb carries the core's CSP and nosniff", async () => {
    const res = await fetch(`${srv.origin}${BASE}/act/pages/p:html`, {
      method: "POST",
      body: "<b>x</b>",
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(res.headers.get("content-security-policy"), CORE_CSP);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  });

  it("GET …:verb/code carries the core's CSP and nosniff", async () => {
    const res = await fetch(`${srv.origin}${BASE}/act/pages/p:html/code`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-security-policy"), CORE_CSP);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  });
});

describe("hono secureHeaders({ overwrite: false }) registered for every path", () => {
  let srv: Awaited<ReturnType<typeof listen>>;
  before(async () => {
    const host = new Hono();
    host.use(
      "*",
      secureHeaders({ overwrite: false, contentSecurityPolicy: { defaultSrc: ["'self'"] } }),
    );
    host.get("/app/page", (c) => c.text("hi"));
    host.route("/", rig().app);
    srv = await listen(host);
    await deploy(srv.origin, "pages/p:html", "text/html");
  });
  after(() => srv.close());

  it("the host's own route still gets the host's policy", async () => {
    const res = await fetch(`${srv.origin}/app/page`);
    assert.equal(res.headers.get("content-security-policy"), HOST_CSP);
  });

  it("POST of a text/html verb keeps the core's CSP", async () => {
    const res = await fetch(`${srv.origin}${BASE}/act/pages/p:html`, {
      method: "POST",
      body: "<b>x</b>",
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-security-policy"), CORE_CSP);
  });

  it("GET …:verb/code keeps the core's CSP", async () => {
    const res = await fetch(`${srv.origin}${BASE}/act/pages/p:html/code`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-security-policy"), CORE_CSP);
  });
});
