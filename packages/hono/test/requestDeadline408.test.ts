// Choice 5 (#240, the request deadline record): a slow request body answers 408, not 504. It lives in its own file so
// a different ruling can drop it whole; nothing depends on it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BASE, listen, rig, stalled } from "./harness.ts";

describe("choice 5: a slow body through the Hono adapter is 408", () => {
  it("through app.request()", async () => {
    const r = rig("base", false, { requestTimeoutMs: 100 });
    const body = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
    let backstop: NodeJS.Timeout | undefined;
    const res = await Promise.race([
      r.app.request(`http://localhost${BASE}/v1/pets/fido`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body,
        duplex: "half",
      } as RequestInit),
      new Promise<Response>((resolve) => {
        backstop = setTimeout(() => resolve(new Response(null, { status: 599 })), 5000);
      }),
    ]);
    clearTimeout(backstop); // a pending timer would keep the process alive after the answer
    assert.equal(res.status, 408);
  });

  it("through a Node server", async () => {
    const r = rig("base", false, { requestTimeoutMs: 100 });
    const s = await listen(r.app);
    try {
      assert.equal(await stalled(s.port, "PUT", `${BASE}/v1/pets/fido`), 408);
    } finally {
      await s.close();
    }
  });
});
