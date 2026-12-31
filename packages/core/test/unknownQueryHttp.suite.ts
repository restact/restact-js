// A query parameter on a verb's route and on an object path over a real socket, shared by the Hono and Express adapters:
// the query reaches the core as sent, and a refused request does nothing.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { type Mount, start } from "./cascadeRefuseHttp.suite.ts";
import { refused } from "./unknownQuery.helpers.ts";

const OBJ = "/act/pets/fido";
const LOOK = `${OBJ}:look`;
const FEED = `${OBJ}:feed`;
const QUERIES: [string, string][] = [
  ["x=SENT", "x"],
  ["access_token=SENT", "access_token"],
  ["_x=SENT", "_x"],
  ["%5Fx=SENT", "_x"],
  ["%78+y=SENT", "x y"],
  ["x=SENT&x=SENT", "x"],
];
// [method, path, status without a parameter, body, tag]; the DELETE is last, since it takes the object.
const REQUESTS: [string, string, number, string?, string?][] = [
  ["GET", LOOK, 200, undefined, ":look"],
  ["HEAD", LOOK, 200],
  ["POST", FEED, 200, "b", ":feed"],
  ["GET", OBJ, 200],
  ["HEAD", OBJ, 200],
  ["PUT", OBJ, 200, '{"m":2}'],
  ["PUT", "/act/pets/new", 201, '{"m":2}'],
  ["DELETE", OBJ, 204],
];

export function unknownQuerySuite(name: string, mount: Mount) {
  async function world(t: TestContext) {
    const s = await start(t, mount, "strict");
    const up = await s.ask(
      "POST",
      "/act/modules?verb=pets%2Ffido:look&kind=function",
      "export default () => 1",
      "text/javascript",
    );
    assert.equal(up.status, 201, await up.text());
    return s;
  }

  describe(`${name}: a query parameter nothing takes`, () => {
    it("is 400 naming it, and the same request without it is served", async (t) => {
      const { ask, m } = await world(t);
      const before = await m.objects.getObject("/pets/fido");
      for (const [method, path, , body, tag] of REQUESTS)
        for (const [q, param] of QUERIES) {
          const res = await ask(method, `${path}?${q}`, body);
          if (method === "HEAD") assert.equal(res.status, 400, q);
          else await refused(res, param, tag);
        }
      await refused(await ask("POST", `${FEED}?input=SENT`, "b"), "input", ":feed");
      assert.deepEqual(await m.objects.getObject("/pets/fido"), before);
      assert.equal(await m.objects.getObject("/pets/new"), undefined);
      assert.equal((await ask("GET", `${LOOK}?input=a+b`)).status, 200);
      for (const [method, path, status, body] of REQUESTS)
        assert.equal((await ask(method, path, body)).status, status, `${method} ${path}`);
    });

    it("OPTIONS reads no query, and an absent verb or object stays 404", async (t) => {
      const { ask } = await world(t);
      for (const path of [LOOK, FEED, OBJ]) {
        const plain = await ask("OPTIONS", path);
        for (const [q] of QUERIES) {
          const res = await ask("OPTIONS", `${path}?${q}`);
          assert.equal(res.status, 204);
          assert.equal(res.headers.get("allow"), plain.headers.get("allow"));
        }
      }
      for (const path of ["/act/pets/fido:none", "/act/pets/none"])
        assert.equal((await ask("GET", `${path}?x=1`)).status, 404, path);
    });
  });
}
