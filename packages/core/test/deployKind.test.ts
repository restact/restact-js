// `kind` has no default on POST /act/modules (draft The reference upload).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deploy, JS, ROUTE, rig, SRC, SRC2, stored } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";

const upload = (r: ReturnType<typeof rig>, more = "") =>
  r.call("POST", `/modules?verb=${encodeURIComponent(ROUTE)}${more}`, {
    as: "alice",
    body: SRC2,
    headers: { "content-type": JS },
  });

async function namesKind(res: Response) {
  const body = await assertProblem(res, 400, "invalid-input");
  for (const word of ["kind", "function", "action"]) {
    assert.match(String(body.detail), new RegExp(`\\b${word}\\b`));
  }
  const [e] = body.errors as { source: { parameter: string } }[];
  assert.equal(e?.source.parameter, "kind");
}

describe("an upload states its kind", () => {
  for (const [what, more] of [
    ["omits kind", ""],
    ["sends it empty", "&kind="],
    ["sends another value", "&kind=widget"],
  ] as const) {
    it(`a new verb that ${what} is 400 naming kind and its two values, and nothing is stored`, async () => {
      const r = rig();
      await namesKind(await upload(r, more));
      assert.deepEqual(await stored(r), []);
    });

    it(`a replacement that ${what} is refused the same, and the verb is unchanged`, async () => {
      const r = rig();
      assert.equal((await deploy(r, ROUTE, { as: "alice", src: SRC })).status, 201);
      const before = await stored(r);
      await namesKind(await upload(r, more));
      assert.deepEqual(await stored(r), before);
    });
  }
});
