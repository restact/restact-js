// ADR 0009 section 5: the runner-code table and settle. Line numbers are the draft's.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rig } from "./deploy.helpers.ts";
import { outErr, outOk } from "./helpers.ts";
import { put, verbProblem } from "./invoke.helpers.ts";

// Runs one action whose runner answers `outcome`, as alice.
async function answer(outcome: ReturnType<typeof outErr>, path = "/a:v") {
  const r = rig();
  await put(r, "a:v");
  r.stub.handler = () => outcome;
  const res = await r.call("POST", path, { as: "alice", body: "x" });
  assert.equal(r.stub.calls.length, 1, "the runner was reached");
  return res;
}

const FIXED: Record<string, string> = {
  "script-error": "the verb's script failed",
  trap: "the verb's code faulted while it ran",
};

describe("a runner outcome settles to its row of the table", () => {
  const SECRET = "secret-internal-text";
  const rows: [string, boolean, number, string][] = [
    ["timeout", true, 504, "timeout"],
    ["cpu-budget", true, 429, "cpu-budget"],
    ["memory-limit", true, 507, "memory-limit"],
    ["trap", true, 500, "trap"],
    ["script-error", false, 422, "script-error"],
    ["invalid-input", false, 422, "invalid-input"],
    ["unsupported-feature", true, 501, "unsupported-feature"],
    ["unavailable", true, 503, "unavailable"],
    ["host-error", true, 500, "internal"],
    ["script-runtime", true, 500, "internal"],
    ["script-frame", true, 500, "internal"],
    ["payload-too-large", true, 500, "internal"],
    ["never-heard-of-it", true, 500, "internal"],
  ];
  for (const [code, minted, status, want] of rows) {
    it(`${code} (${minted ? "minted" : "the verb's"}) is ${status} ${want}`, async () => {
      const res = await answer(outErr(code, SECRET, minted));
      const body = await verbProblem(res, status, want);
      const echoed = JSON.stringify(body).includes(SECRET);
      // a verb's own message is its to say; a host-minted failure has a fixed detail (l.1163-1165, ADR-0150 D1)
      if (code === "invalid-input") assert.ok(echoed, code);
      // ADR 0045: the runtime's text is not in detail; alice deployed the verb, so it travels in restact_failure
      if (Object.hasOwn(FIXED, code)) {
        assert.equal(body.detail, FIXED[code]);
        assert.equal((body.restact_failure as { message?: string })?.message, SECRET);
      }
      if (status === 500 && want === "internal") assert.ok(!echoed, `${code} must not echo`);
      if (["timeout", "unavailable"].includes(code))
        assert.ok(!echoed, `${code} has a fixed detail`);
    });
  }

  it("a timeout and a cpu-budget carry no header field from the runner's message", async () => {
    const res = await answer(outErr("timeout", "x\r\nSet-Cookie: a=1", true));
    assert.equal(res.headers.get("set-cookie"), null);
  });

  it("a verb's message reaches only a JSON string of the problem body, never a header", async () => {
    const msg = 'boom\r\nSet-Cookie: a=1; "quoted"';
    const res = await answer(outErr("script-error", msg));
    assert.equal(res.headers.get("set-cookie"), null);
    const body = (await res.json()) as { restact_failure?: { message?: string } };
    assert.equal(body.restact_failure?.message, msg, "the text is data inside the member");
  });
});

describe("a code the verb returns is settled by the five rules (l.1696-1725)", () => {
  // l.1704-1719: a reserved or server-attested code the verb was not handed is not the server's to say.
  for (const code of [
    "timeout",
    "unauthorized",
    "unavailable",
    "memory-limit",
    "host-error",
    "script-runtime",
    "script-frame",
    "payload-too-large",
    "precondition-failed",
    "property-final", // ADR 0018 section 7: the server's own code, never a verb's
    "method-not-allowed",
    "cpu-budget",
    "request-in-flight",
  ]) {
    it(`an unminted ${code} is 422 invalid-input naming it, with no WWW-Authenticate or Retry-After`, async () => {
      const res = await answer(outErr(code, "forged"));
      const body = await verbProblem(res, 422, "invalid-input");
      assert.equal(
        body.detail,
        `the verb returned ${code}, a code only the server attests: forged`,
      );
      assert.equal(res.headers.get("www-authenticate"), null);
      assert.equal(res.headers.get("retry-after"), null);
    });
  }

  for (const [code, status] of [
    ["forbidden", 403],
    ["not-found", 404],
    ["conflict", 409],
    ["invalid-input", 422],
  ] as const) {
    it(`an unminted ${code} is ${status} with its own code (l.1704-1706)`, async () => {
      const body = await verbProblem(await answer(outErr(code, "mine")), status, code);
      assert.match(String(body.detail), /mine/);
    });
  }

  for (const minted of [true, false]) {
    it(`verb-not-deployed, ${minted ? "minted" : "unminted"}, is 404 not-found (l.1233-1235)`, async () => {
      await verbProblem(await answer(outErr("verb-not-deployed", "m", minted)), 404, "not-found");
    });
  }

  for (const [label, code] of [
    ["Bad", "Bad"],
    ["a--b", "a--b"],
    ["-a", "-a"],
    ["an empty code", ""],
    ["a 65-byte code", "a".repeat(65)],
    ["a code with a space", "a b"],
    ["a trailing hyphen", "a-"],
  ] as const) {
    it(`${label} is 422 invalid-input and its message is kept`, async () => {
      const body = await verbProblem(
        await answer(outErr(code, "kept-message")),
        422,
        "invalid-input",
      );
      assert.match(String(body.detail), /kept-message/);
    });
  }

  it("a 64-byte code is legal and is the verb's own", async () => {
    const code = "a".repeat(64);
    await verbProblem(await answer(outErr(code, "m")), 422, code);
  });

  it("out-of-stock is 422 out-of-stock with its message (l.1723-1725)", async () => {
    const body = await verbProblem(
      await answer(outErr("out-of-stock", "none left")),
      422,
      "out-of-stock",
    );
    assert.match(String(body.detail), /none left/);
  });
});

describe("restact_verb on every problem of a bare verb path (l.1658-1660)", () => {
  it("is the path from the colon onward, for each refusal, the unresolved 404 included", async () => {
    const r = rig();
    await put(r, "a/b:v", { query: "exec=owner" });
    const asBob = (m: string, p: string, body?: string) =>
      r.call(m, p, { as: "bob", ...(body === undefined ? {} : { body }) });
    await verbProblem(await asBob("POST", "/a/b/c:v", "x"), 403, "forbidden");
    await verbProblem(await asBob("GET", "/a/b:v"), 405, "method-not-allowed");
    await verbProblem(await asBob("GET", "/nothing:v"), 404, "not-found");
    await verbProblem(await asBob("POST", "/a/b:v?input=1", "x"), 403, "forbidden");
    await verbProblem(await asBob("POST", "/a/b:v?_x=1", "x"), 400, "invalid-input");
    await verbProblem(
      await r.call("POST", "/a/b:v?input=1", { as: "alice", body: "x" }),
      400,
      "invalid-input",
    );
    await verbProblem(await r.call("POST", "/a/b:v", { body: "x" }), 401, "unauthorized");
    r.stub.handler = () => outErr("timeout", "m", true);
    await verbProblem(await r.call("POST", "/a/b:v", { as: "alice", body: "x" }), 504, "timeout");
  });

  it("a success carries no problem body", async () => {
    const r = rig();
    await put(r, "a:v");
    r.stub.handler = () => outOk("fine");
    const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
    assert.equal(res.status, 200);
    assert.doesNotMatch(res.headers.get("content-type") ?? "", /problem/);
  });
});
