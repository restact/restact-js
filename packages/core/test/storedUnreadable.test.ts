// #293, ADR 0025 section 7: invoking a stored record, or replacing its policy, when the record cannot be read answers
// a problem and never rejects core.fetch or runs the verb. A getter that throws is a failed store read (503
// unavailable); declarations that are not an object are a malformed record (500 internal).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { anchor } from "./binding.helpers.ts";
import { composeRig } from "./compose.helpers.ts";
import { putPolicy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import {
  assertFired,
  MALFORMED,
  type Malformed,
  malformedThrough,
} from "./storedRecords.helpers.ts";

const OPEN = { read: ["public"], execute: ["public"], write: ["public"] };

async function scenario(edit: Malformed["edit"], anchored = false) {
  const hits = { n: 0 };
  const r = composeRig({ verbs: malformedThrough(["bad"], edit, hits) });
  if (anchored) await anchor(r, "/a/b", "alice");
  await putRaw(r, "a/b:bad", { src: "x", policy: OPEN });
  return { r, hits };
}

async function answer(f: () => Promise<Response>): Promise<Response> {
  let res: Response | undefined;
  await assert.doesNotReject(async () => {
    res = await f();
  });
  return res as Response;
}

// GET invoke reads `kind` before anything else and is held to the rows that break it. A GET of a record with null or
// non-object declarations, or of an action whose imports or httpVerb getter throws, is refused by the method check
// first and is not pinned. POST invoke reads every member, so every row applies.
for (const { what, edit, status, code } of MALFORMED) {
  describe(`a stored record with ${what}, reached by an anonymous caller (#293)`, () => {
    for (const method of ["GET", "POST"] as const) {
      if (
        method === "GET" &&
        (status === 500 || what.includes("imports") || what.includes("httpVerb"))
      )
        continue;
      it(`${method} invoke answers ${status} ${code}, does not reject, and never runs the verb`, async () => {
        const { r, hits } = await scenario(edit);
        const res = await answer(() =>
          r.call(method, "/a/b:bad", { body: method === "POST" ? "x" : undefined }),
        );
        assertFired(hits);
        await assertProblem(res, status, code);
        assert.equal(r.stub.calls.length, 0, "the verb did not run");
      });
    }
  });
}

describe("PUT policy over a stored record whose declarations cannot be read (#293)", () => {
  for (const { what, edit, status, code, level } of MALFORMED) {
    // A PUT policy over null or non-object declarations succeeds today (the policy is the record's own member), so only
    // the unreadable case is pinned.
    if (level !== "record" || status !== 503) continue;
    it(`${what}: ${status} ${code}, no rejected core.fetch, and the policy is unchanged`, async () => {
      const { r, hits } = await scenario(edit, true);
      const before = await r.innerVerbs.get("a/b", "bad");
      const res = await answer(() => putPolicy(r, "/a/b:bad", { execute: ["owner"] }, "alice"));
      assertFired(hits);
      await assertProblem(res, status, code);
      assert.deepEqual(await r.innerVerbs.get("a/b", "bad"), before, "nothing was written");
    });
  }
});
