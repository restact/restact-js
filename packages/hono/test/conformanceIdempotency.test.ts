// ADR 0029 section 8: the conformance harness's server honors Idempotency-Key, which is what moves REC/IDEM-01 from the
// skip list to the expected passes (conformance/expected.ts). The binary is not needed to see that.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startServer } from "./conformance/harness.ts";

test("the conformance server replays a keyed repeat instead of running the verb again", async () => {
  const s = await startServer();
  try {
    const auth = { authorization: `Bearer ${s.tokens.RESTACT_TOKEN_ALICE}` };
    // Strict binding: the verb hangs from an object that exists.
    const anchor = await fetch(`${s.baseUrl}/v1/idem`, {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(anchor.status, 201, await anchor.text());
    const dep = await fetch(
      `${s.baseUrl}/v1/modules?verb=${encodeURIComponent("idem:probe")}&kind=action&produces=text/plain`,
      {
        method: "POST",
        headers: { ...auth, "content-type": "text/javascript" },
        body: 'function invoke(i) { return "r" + Math.random(); }',
      },
    );
    assert.equal(dep.status, 201, await dep.text());
    const send = () =>
      fetch(`${s.baseUrl}/v1/idem:probe`, {
        method: "POST",
        headers: { ...auth, "content-type": "text/plain", "idempotency-key": "harness-probe-1" },
        body: "x",
      });
    const first = await send();
    assert.equal(first.status, 200);
    const again = await send();
    assert.equal(again.status, 200);
    assert.equal(await again.text(), await first.text(), "the repeat was a replay");
  } finally {
    await s.close();
  }
});
