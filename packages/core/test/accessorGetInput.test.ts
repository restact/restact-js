// The conformance cells OPT/ACCESSOR-GET and -LIST are red against restactd#1976 because the binary sends GET content, so
// they never reach the function; this covers what they would check: ?input= on a bare-path GET reaches a get or list
// accessor, by exact name and by {id} pattern, and the answer is 200 with the function's output (P l.794-805).
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { acc, ask, OBJ, routes, world } from "./accessor.helpers.ts";

afterEach(() => mock.restoreAll());

const INPUT = "alpha beta gamma";
const QUERY = `?input=${encodeURIComponent(INPUT)}`;

for (const name of ["get", "list"] as const) {
  for (const at of ["pets/fido", "pets/{id}"]) {
    describe(`GET ${OBJ}?input= on ${at}:${name}`, () => {
      it("answers 200 with the function's output, which received the input", async () => {
        const r = await world();
        await acc(r, `${at}:${name}`);
        const res = await ask(r, "GET", `${OBJ}${QUERY}`);
        assert.deepEqual(routes(r), [`${at}:${name}`], "the accessor ran");
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(await res.text(), JSON.stringify(`out:${at}:${name}`));
        assert.equal(r.ran[0]?.input, INPUT);
      });
    });
  }
}
