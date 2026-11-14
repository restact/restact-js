import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { problem } from "../src/index.ts";
import { makeCore } from "./helpers.ts";

describe("problem export", () => {
  // Adapters answer requests they cannot build with this body, so it must match the core's own refusal.
  it("matches the core's own 400 invalid-input body", async () => {
    const req = {
      url: "http://localhost/restact/.well-known/restact",
      headers: new Headers({ host: "a b" }),
      method: "GET",
    } as Request;
    const own = await makeCore().fetch(req, {}, null);
    const mine = problem(400, "invalid-input");
    assert.equal(mine.status, own.status);
    assert.equal(mine.headers.get("content-type"), own.headers.get("content-type"));
    assert.deepEqual(await mine.json(), await own.json());
  });
});
