// A slow request body holds the caller's slot through the Express adapter (ADR 0036 section 9, R6): admission happens before
// the body is read, so a second request is refused 429 with Retry-After: 1 on the wire while the first still trickles.
import assert from "node:assert/strict";
import { connect } from "node:net";
import { describe, it } from "node:test";
import { BASE, deploy, listen, MAJORS, problemCode, rig } from "./harness.ts";

const LIMITS = {
  maxBytes: 256 * 1024 * 1024,
  caller: { calls: 1, bytes: 64 * 1024 * 1024 },
  anonymous: { calls: 1, bytes: 64 * 1024 * 1024 },
};

// Opens a POST that declares a 1 MiB body and sends 16 bytes of it, then holds the socket open.
function holdBody(port: number, path: string) {
  const sock = connect(port, "127.0.0.1", () => {
    sock.write(
      `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/octet-stream\r\nContent-Length: 1048576\r\n\r\n`,
    );
    sock.write(Buffer.alloc(16));
  });
  sock.on("error", () => {});
  return () => sock.destroy();
}

for (const [name, ex] of MAJORS) {
  describe(`${name}: admission`, () => {
    it("a stalled body holds the caller's slot: the second request is 429 quota with Retry-After: 1, and the slot returns when the first ends", async () => {
      const r = rig(ex, "base", { admission: LIMITS });
      const s = await listen(r.app);
      let drop = () => {};
      try {
        await deploy(s.origin, "k:v");
        drop = holdBody(s.port, `${BASE}/v1/k:v`);
        let res: Response | undefined;
        for (let i = 0; i < 100; i++) {
          res = await fetch(`${s.origin}${BASE}/v1/k:v`, { method: "POST", body: "x" });
          if (res.status === 429) break;
          await new Promise((f) => setTimeout(f, 50));
        }
        assert.equal(res?.status, 429, "the held request was never counted");
        assert.equal(res.headers.get("retry-after"), "1");
        assert.equal(problemCode(await res.text()), "quota");
        drop();
        let again = 0;
        for (let i = 0; i < 100 && again !== 200; i++) {
          again = (await fetch(`${s.origin}${BASE}/v1/k:v`, { method: "POST", body: "x" })).status;
          if (again !== 200) await new Promise((f) => setTimeout(f, 50));
        }
        assert.equal(again, 200, "the slot came back after the first request ended");
      } finally {
        drop();
        await s.close();
      }
    });
  });
}
