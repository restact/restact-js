// Choice 5 of ADR 0022 (#240): a slow request body answers 408, not 504. Drop this file whole if Nathan rules
// otherwise; nothing depends on it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BASE, listen, MAJORS, rig, stalled } from "./harness.ts";

for (const [label, ex] of MAJORS) {
  describe(`choice 5: a slow body through the Express adapter is 408, ${label}`, () => {
    it("answers 408 timeout", async () => {
      const r = rig(ex, "base", { requestTimeoutMs: 100 });
      const s = await listen(r.app);
      try {
        assert.equal((await stalled(s.port, "PUT", `${BASE}/v1/pets/fido`)).status, 408);
      } finally {
        await s.close();
      }
    });
  });
}
