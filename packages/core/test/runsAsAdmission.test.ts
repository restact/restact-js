// ADR 0038 sections 5 and 9: admission charges the request's caller, so a verb that runs as its owner spends the
// caller's call share and never the owner's (P l.1759-1760). The runner holds each call until the test lets go.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adm, arig, post, refusedRoot, until } from "./admission.helpers.ts";
import { prog } from "./compose.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";

describe("the slot of a frame that runs as its owner", () => {
  it("is bob's: bob's second call is 429 while alice, the owner, still has her own", async (t) => {
    const r = arig({ admission: adm({ calls: 1 }), runsAsOwner: true });
    t.after(() => r.stub.h.release());
    const base = {
      owner: "alice",
      codeBy: "alice",
      policy: { execute: ["public"] },
      src: prog(["out", "ok"]),
    };
    await putRaw(r, "k:v", {
      ...base,
      declarations: { kind: "action", runsAs: "owner", runsAsBy: "alice" },
    });
    await putRaw(r, "k:w", { ...base, declarations: { kind: "action" } });
    r.stub.h.when = (_s, i) => new TextDecoder().decode(i) === "hold";
    const held = post(r, "k:v", "bob", "hold");
    await until(() => r.stub.h.entered === 1, "bob's call is in the runner");
    await refusedRoot(await post(r, "k:v", "bob", "go"), 429, "quota");
    const alice = await post(r, "k:w", "alice", "go");
    assert.equal(alice.status, 200, "the owner's own share was not spent by bob's call");
    r.stub.h.release();
    assert.equal((await held).status, 200);
  });
});
