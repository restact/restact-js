// ADR 0032 section 6: the claim is accepted when the verb answered below 400 with every held write committed, and
// released on anything else, so the sender's retry runs again; Q4 (b): a commit that issued no write releases, one that
// issued a write that may have landed accepts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { assertProblem } from "./helpers.ts";
import { EMPTY, fail, seed, text } from "./object.helpers.ts";
import { type PRig, pipeRig, ready, send, stored } from "./webhookPipeline.helpers.ts";

const T = () => Math.floor(Date.now() / 1000);

// The finish is on the ledger by the time the response is out; this waits for it rather than assuming.
const settled = async (r: PRig) => {
  await r.rec.until(() => r.rec.accepts.length + r.rec.releases.length >= 1, 1500, "the finish");
  return { accepts: r.rec.accepts.length, releases: r.rec.releases.length };
};
// A 204 carries no body, so its verb returns an empty output; any other status keeps the verb's ordinary one.
const setStatus = (n: number) => (_o: unknown, c: { opts: { imports?: unknown } }) => {
  (c.opts.imports as { response: { setStatus(n: number): void } }).response.setStatus(n);
  return n === 204 ? EMPTY : undefined;
};

describe("accept: a status below 400 with every held write committed", () => {
  for (const st of [200, 201, 202, 204]) {
    it(`status ${st} is accepted, so the resend is a replay`, async () => {
      const r = pipeRig();
      await ready(r);
      r.run(setStatus(st));
      const t = T();
      assert.equal((await send(r, { t })).status, st);
      assert.deepEqual(await settled(r), { accepts: 1, releases: 0 });
      const again = await send(r, { t });
      assert.equal(again.headers.get("restact-webhook-replay"), "1");
      assert.equal(r.runs.length, 1);
    });
  }

  it("a verb that wrote its bound object and answered 200 is accepted and the write is in the store", async () => {
    const r = pipeRig({ configured: false });
    await ready(r);
    r.run((o) => o.set?.("k", text("v")));
    assert.equal((await send(r)).status, 200);
    assert.deepEqual(await settled(r), { accepts: 1, releases: 0 });
    assert.equal((await stored(r, "/a/b"))?.k, "v");
  });
});

// A verified delivery runs with the anonymous caller's authority and relaxes nothing (H§http-verify): on a host with
// authentication configured the anonymous principal may make no data-plane write, so the verb's write is a 401.
describe("a verified delivery's write on an authentication-configured host", () => {
  it("is refused 401 unauthorized with the challenge, as an anonymous caller's write is, and the claim is released", async () => {
    const r = pipeRig();
    await ready(r);
    r.run((o) => o.set?.("k", text("v")));
    const res = await send(r);
    await assertProblem(res, 401, "unauthorized");
    assert.ok(
      res.headers.get("www-authenticate"),
      "the challenge a refused anonymous write carries",
    );
    assert.equal((await stored(r, "/a/b"))?.k, undefined, "nothing was written");
    assert.deepEqual(await settled(r), { accepts: 0, releases: 1 });
  });
});

describe("release: anything that did not complete, so the retry runs again", () => {
  const cases: [string, (r: PRig) => void][] = [
    ["an error return", (r) => r.run(() => fail("boom", "m", false))],
    ["a trap", (r) => r.run(() => fail("trap", "m", true))],
    ["a limit (cpu-budget)", (r) => r.run(() => fail("cpu-budget", "m", true))],
    ["a status of 400", (r) => r.run(setStatus(400))],
    ["a status of 409", (r) => r.run(setStatus(409))],
    [
      "a lost executor",
      (r) =>
        r.run(() => {
          throw new Error("executor lost");
        }),
    ],
  ];
  for (const [name, arm] of cases) {
    it(`${name}: released, nothing accepted, and the same delivery runs again`, async () => {
      const r = pipeRig();
      await ready(r);
      arm(r);
      const t = T();
      const first = await send(r, { t });
      assert.ok(first.status >= 400, `status ${first.status}`);
      assert.deepEqual(await settled(r), { accepts: 0, releases: 1 });
      r.run();
      const retry = await send(r, { t });
      assert.equal(retry.status, 200, "not a replay: the first run completed nothing");
      assert.notEqual(retry.headers.get("restact-webhook-replay"), "1");
      assert.equal(r.runs.length, 2);
    });
  }

  it("a refusal before the run (a body over maxBytes, a bad signature) never claims, so nothing is released either", async () => {
    const r = pipeRig({ webhooks: { maxBytes: 8 } });
    await ready(r);
    // The wire code is payload-too-large; "too-large" is the audit reason.
    await assertProblem(await send(r, { body: new Uint8Array(64) }), 413, "payload-too-large");
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      ["too-large"],
    );
    assert.equal(r.rec.claims.length, 0);
    assert.equal(r.rec.releases.length, 0);
  });

  it("a verb answering 500 with a held write discards the write", async () => {
    const r = pipeRig({ configured: false });
    await ready(r);
    r.run((o, c) => {
      o.set?.("k", text("v"));
      return setStatus(500)(o, c);
    });
    assert.ok((await send(r)).status >= 400);
    assert.equal((await stored(r, "/a/b"))?.k, undefined);
    assert.deepEqual(await settled(r), { accepts: 0, releases: 1 });
  });
});

// Q4 (b): the commit says whether a store write it issued may have landed. A version conflict, or a refusal decided
// before the first write, issued none.
describe("a commit that does not complete (Q4 (b))", () => {
  const losing = (paths: string[]) => (inner: ObjectStore) => ({
    ...inner,
    putObject: (p: string, n: never, v: string | null) =>
      paths.includes(p)
        ? false
        : (inner.putObject as NonNullable<ObjectStore["putObject"]>)(p, n, v),
  });
  const throwing = (paths: string[]) => (inner: ObjectStore) => ({
    ...inner,
    putObject: (p: string, n: never, v: string | null) => {
      if (paths.includes(p)) throw new Error("store down");
      return (inner.putObject as NonNullable<ObjectStore["putObject"]>)(p, n, v);
    },
  });
  const other = async (r: PRig) => {
    await seed(r.inner, "/x/y", {
      owner: "alice",
      policy: { read: ["public"], write: ["public"] },
      members: {},
    });
  };

  it("only a write that lost on a version conflict: released, so the retry runs", async () => {
    const r = pipeRig({ objects: losing(["/x/y"]), configured: false });
    await ready(r);
    await other(r);
    r.run((o) => o.setAt?.("/x/y", "k", text("v")));
    const first = await send(r);
    assert.ok(first.status >= 400);
    assert.deepEqual(await settled(r), { accepts: 0, releases: 1 });
  });

  it("a write landed and a later one lost: the commit did not complete, yet the claim is accepted", async () => {
    const r = pipeRig({ objects: losing(["/x/y"]), configured: false });
    await ready(r);
    await other(r);
    r.run((o) => {
      o.set?.("k", text("landed"));
      o.setAt?.("/x/y", "k", text("v"));
    });
    const t = T();
    const first = await send(r, { t });
    assert.equal(first.status, 409, await first.clone().text());
    assert.equal((await stored(r, "/a/b"))?.k, "landed", "the bound write is in the store");
    assert.deepEqual(await settled(r), { accepts: 1, releases: 0 });
    const again = await send(r, { t });
    assert.equal(
      again.headers.get("restact-webhook-replay"),
      "1",
      "the resend is a replay, not a second landing",
    );
    assert.equal(r.runs.length, 1);
  });

  it("a store that throws on the first write: the write may have landed, so the claim is accepted", async () => {
    const r = pipeRig({ objects: throwing(["/a/b"]), configured: false });
    await ready(r);
    r.run((o) => o.set?.("k", text("v")));
    const first = await send(r);
    assert.ok(first.status >= 500, `status ${first.status}`);
    assert.deepEqual(await settled(r), { accepts: 1, releases: 0 });
  });
});

// ADR 0045: the sender of a delivery is anonymous, whom the PUT of the verb's code refuses.
describe("a delivery whose verb throws", () => {
  it("tells the sender nothing of the runtime's message", async () => {
    const r = pipeRig();
    await ready(r);
    r.run(() => fail("script-error", "Error: SECRET-7f3a\n    at invoke (eval_script:3:10)\n"));
    const res = await send(r);
    assert.equal(res.status, 422);
    assert.equal(r.runs.length, 1, "the verb ran (the intercept fired)");
    const raw = await res.text();
    assert.doesNotMatch(raw, /SECRET|7f3a|eval_script|restact_failure/);
    assert.equal((JSON.parse(raw) as { detail?: string }).detail, "the verb's script failed");
  });
});
