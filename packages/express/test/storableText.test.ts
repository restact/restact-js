// #162 black box: U+0000 in a path or a deploy parameter is 400 invalid-input over a real socket, through
// restact(core) on Express 4 and 5. The lone surrogate cannot arrive over HTTP; the core cases are in
// packages/core/test/storableText.test.ts.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { anchored, BASE, listen, MAJORS, problemCode, rig } from "./harness.ts";

for (const [label, ex] of MAJORS) {
  describe(`U+0000 over HTTP through ${label}`, () => {
    let srv: Awaited<ReturnType<typeof listen>>;
    let fetched: ReturnType<typeof rig>["fetched"];
    before(async () => {
      const r = rig(ex);
      fetched = r.fetched;
      srv = await listen(r.app);
    });
    after(() => srv.close());

    const url = (p: string) => `${srv.origin}${BASE}${p}`;
    const refused = async (res: Response) => {
      const text = await res.text();
      assert.equal(res.status, 400, text);
      assert.equal(problemCode(text), "invalid-input");
      // No echo of the offending path in the problem body.
      assert.ok(!text.includes("a%00b") && !text.includes("\x00"), text);
    };
    const modules = (q: string) =>
      fetch(url(`/act/modules?${q}`), {
        method: "POST",
        headers: { "content-type": "text/javascript" },
        body: "export default () => 1",
      });

    it("GET, PUT and DELETE of a path with %00 are 400 invalid-input", async () => {
      const seen = fetched.length;
      for (const method of ["GET", "PUT", "DELETE"]) {
        await refused(
          await fetch(url("/act/pets/a%00b"), {
            method,
            ...(method === "PUT"
              ? { headers: { "content-type": "application/json" }, body: "{}" }
              : {}),
          }),
        );
      }
      assert.equal(fetched.length - seen, 3, "each request reached core.fetch");
    });

    it("?verb= with %00 and a calls edge with %00 are 400 invalid-input", async () => {
      await refused(await modules("verb=a%00b%3Av&kind=action"));
      await refused(await modules("verb=p%3Av&kind=action&calls=a%00b%3Aw"));
    });

    it("a well-formed non-ASCII verb still deploys and its path is not refused", async () => {
      await anchored(srv.origin, "caf\xe9:v");
      const res = await modules("verb=caf%C3%A9%3Av&kind=action");
      assert.equal(res.status, 201, await res.clone().text());
      assert.notEqual((await fetch(url("/act/caf%C3%A9"))).status, 400);
    });
  });
}
