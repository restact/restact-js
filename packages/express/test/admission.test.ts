// A slow request body holds the caller's slot through the Express adapter (ADR 0036 section 9, R6): admission happens before
// the body is read, so a second request is refused 429 with Retry-After: 1 on the wire while the first still trickles.
import assert from "node:assert/strict";
import { connect, type Socket } from "node:net";
import { describe, it } from "node:test";
import { BASE, deploy, listen, MAJORS, problemCode, rig } from "./harness.ts";

const LIMITS = {
  maxBytes: 256 * 1024 * 1024,
  caller: { calls: 1, bytes: 64 * 1024 * 1024 },
  anonymous: { calls: 1, bytes: 64 * 1024 * 1024 },
};

// Opens a POST that declares a 1 MiB body and sends 16 bytes of it, then holds the socket open. Each open waits until
// the core has the held request, so no poll is in flight when it is admitted: a poll that still held the slot across
// an await would refuse it. Any bytes back on the socket mean it was refused anyway; `reopenIfRefused` retries
// (bounded) so the test never polls with no hold outstanding.
function holdBody(port: number, path: string, fetched: readonly { request: Request }[]) {
  const MAX_OPENS = 5;
  let sock: Socket;
  let refused = false;
  let opens = 0;
  const open = async () => {
    opens++;
    refused = false;
    const before = fetched.length;
    const s = connect(port, "127.0.0.1", () => {
      s.write(
        `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/octet-stream\r\nContent-Length: 1048576\r\n\r\n`,
      );
      s.write(Buffer.alloc(16));
    });
    s.on("data", () => {
      refused = true;
    });
    s.on("error", () => {});
    sock = s;
    for (let i = 0; i < 200; i++) {
      if (fetched.slice(before).some((f) => f.request.headers.get("content-length") === "1048576"))
        return;
      await new Promise((f) => setTimeout(f, 10));
    }
    throw new Error("the held request never reached the core");
  };
  return {
    opened: open(),
    drop: () => sock.destroy(),
    reopenIfRefused: async () => {
      if (!refused) return;
      if (opens >= MAX_OPENS) {
        throw new Error(
          `the held request was refused on all ${MAX_OPENS} attempts: its slot was never taken`,
        );
      }
      sock.destroy();
      await open();
    },
  };
}

for (const [name, ex] of MAJORS) {
  describe(`${name}: admission`, () => {
    it("a stalled body holds the caller's slot: the second request is 429 quota with Retry-After: 1, and the slot returns when the first ends", async () => {
      const r = rig(ex, "base", { admission: LIMITS });
      const s = await listen(r.app);
      let hold: ReturnType<typeof holdBody> | undefined;
      try {
        await deploy(s.origin, "k:v");
        hold = holdBody(s.port, `${BASE}/act/k:v`, r.fetched);
        await hold.opened;
        let res: Response | undefined;
        for (let i = 0; i < 100; i++) {
          await hold.reopenIfRefused();
          res = await fetch(`${s.origin}${BASE}/act/k:v`, { method: "POST", body: "x" });
          if (res.status === 429) break;
          await new Promise((f) => setTimeout(f, 50));
        }
        assert.equal(res?.status, 429, "the held request was never counted");
        assert.equal(res.headers.get("retry-after"), "1");
        assert.equal(problemCode(await res.text()), "quota");
        hold.drop();
        let again = 0;
        for (let i = 0; i < 100 && again !== 200; i++) {
          again = (await fetch(`${s.origin}${BASE}/act/k:v`, { method: "POST", body: "x" })).status;
          if (again !== 200) await new Promise((f) => setTimeout(f, 50));
        }
        assert.equal(again, 200, "the slot came back after the first request ended");
      } finally {
        hold?.drop();
        await s.close();
      }
    });
  });
}
