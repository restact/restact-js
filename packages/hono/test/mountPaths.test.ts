// Which requests a mount at <base>/* hands to the core, and that an app's middleware on the same pattern (a guard, a
// limit) has seen every one of them, whatever the spelling of the path.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Hono } from "hono";
import { BASE, listen, raw, rig } from "./harness.ts";

const PATHS: [target: string, reaches: boolean][] = [
  [`${BASE}`, true],
  [`${BASE}/`, true],
  [`${BASE}//act/a`, true],
  [`${BASE}/act/a`, true],
  [`${BASE}/act/a/`, true],
  [`${BASE}/act/a%2Fb`, true],
  [`${BASE}/act/a%20b`, true],
  [`${BASE}/act/a%ff`, true],
  [`${BASE}/act/a%zz`, true],
  [`${BASE}/act/a?x=/other`, true],
  ["/re%73tact/act/a", true],
  ["/restact%2Fact/a", false],
  ["/RESTACT/act/a", false],
  ["/restactx/act/a", false],
  ["//restact/act/a", false],
  ["/other/act/a", false],
];

describe("the mount and a middleware on the same pattern", () => {
  let seen: string[] = [];
  let r: ReturnType<typeof rig>;
  let srv: Awaited<ReturnType<typeof listen>>;
  before(async () => {
    const host = new Hono();
    host.use(`${BASE}/*`, async (c, next) => {
      seen.push(c.req.method);
      await next();
    });
    r = rig();
    host.route("/", r.app);
    srv = await listen(host);
  });
  after(() => srv.close());

  for (const method of ["GET", "HEAD", "OPTIONS", "DELETE"]) {
    for (const [target, reaches] of PATHS) {
      it(`${method} ${target} ${reaches ? "passes both" : "passes neither"}`, async () => {
        seen = [];
        const before = r.fetched.length;
        const res = await raw(srv.port, [
          `${method} ${target} HTTP/1.1`,
          `Host: 127.0.0.1:${srv.port}`,
          "Connection: close",
        ]);
        assert.ok(res.status < 500, res.head);
        assert.deepEqual(seen, reaches ? [method] : []);
        assert.equal(r.fetched.length - before, reaches ? 1 : 0);
        if (reaches) assert.equal(r.fetched.at(-1)?.request.method, method);
      });
    }
  }
});
