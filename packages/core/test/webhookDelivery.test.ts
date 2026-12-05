// ADR 0032 section 5, steps 1, 2 and 4 to 6, through the verifier module (not yet wired to run verbs).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem } from "./helpers.ts";
import { listing } from "./webhook.helpers.ts";
import {
  BODY,
  bindRef,
  DETAIL_503,
  type DRig,
  deliver,
  dRig,
  isRefusal,
  KEYS,
  MAX,
  ROUTE,
  SCHEMES,
  signed,
  snapshotOf,
  T0,
  TS0,
  WRONG_KEY,
} from "./webhookDelivery.helpers.ts";

const ready = async (o: Parameters<typeof dRig>[0] = {}) => {
  const r = await dRig(o);
  await bindRef(r);
  return r;
};
const refusal = async (out: unknown, status: number, code: string) => {
  assert.ok(isRefusal(out), "a refusal Response, not a verified result");
  assert.equal(out.headers.get("www-authenticate"), null, "no WWW-Authenticate");
  return assertProblem(out, status, code);
};
const reasons = (r: DRig) => r.audits.map((a) => a.reason);

describe("a valid signature is verified, with the exact body bytes", () => {
  for (const scheme of SCHEMES) {
    it(scheme, async () => {
      const r = await ready({ scheme });
      const { out } = await deliver(r);
      assert.ok(!isRefusal(out), isRefusal(out) ? await out.text() : "");
      assert.deepEqual(new Uint8Array(out.body), BODY);
      assert.deepEqual(r.audits, [], "an accepted delivery is not audited");
    });
  }

  it("a body that is not UTF-8 or JSON passes through byte for byte, however it is chunked", async () => {
    const r = await ready();
    const body = Uint8Array.from({ length: 700 }, (_, i) => (i * 37) % 256);
    const { out } = await deliver(r, { body, chunk: 64 });
    assert.ok(!isRefusal(out));
    assert.deepEqual(new Uint8Array(out.body), body);
  });

  it("an empty body verifies", async () => {
    const r = await ready();
    const { out } = await deliver(r, { body: new Uint8Array(0) });
    assert.ok(!isRefusal(out));
    assert.equal(out.body.length, 0);
  });

  it("the clock is the injected one: a timestamp of the injected now is fresh", async () => {
    const r = await ready({ scheme: "stripe" });
    const { out } = await deliver(r, { t: TS0 });
    assert.ok(!isRefusal(out));
  });

  it("a standard-webhooks list with a wrong candidate before the right one verifies", async () => {
    const r = await ready({ scheme: "standard-webhooks" });
    const h = signed("standard-webhooks", KEYS["standard-webhooks"], BODY);
    const wrong = signed("standard-webhooks", WRONG_KEY, BODY)["webhook-signature"];
    const { out } = await deliver(r, {
      headers: { ...h, "webhook-signature": `${wrong} ${h["webhook-signature"]}` },
    });
    assert.ok(!isRefusal(out));
  });
});

describe("step 1: size", () => {
  it("a Content-Length over maxBytes is 413 payload-too-large before the stream is read", async () => {
    const r = await ready();
    const { out, pulls } = await deliver(r, { length: MAX + 1 });
    await refusal(out, 413, "payload-too-large");
    assert.equal(pulls(), 0, "the body was never pulled");
    assert.deepEqual(reasons(r), ["too-large"]);
    assert.deepEqual(r.audits[0], { route: ROUTE, scheme: "github", reason: "too-large" });
  });

  it("the control: a delivery that passes the length does pull the stream", async () => {
    const r = await ready();
    const { out, pulls } = await deliver(r);
    assert.ok(!isRefusal(out));
    assert.ok(pulls() > 0, "the intercept above is not vacuous");
  });

  it("a body of exactly maxBytes verifies", async () => {
    const r = await ready();
    const body = new Uint8Array(MAX).fill(0x61);
    const { out } = await deliver(r, { body });
    assert.ok(!isRefusal(out));
    assert.equal(out.body.length, MAX);
  });

  it("a body with no Content-Length that passes maxBytes while read is 413", async () => {
    const r = await ready();
    const { out } = await deliver(r, {
      body: new Uint8Array(4 * 512).fill(1),
      chunk: 512,
      length: null,
    });
    await refusal(out, 413, "payload-too-large");
    assert.deepEqual(reasons(r), ["too-large"]);
  });

  it("a Content-Length below the real body does not shrink the bound", async () => {
    const r = await ready();
    const { out } = await deliver(r, {
      body: new Uint8Array(MAX * 2).fill(1),
      chunk: 512,
      length: 10,
    });
    await refusal(out, 413, "payload-too-large");
  });

  it("no key is read for an oversized delivery", async () => {
    const r = await ready();
    await deliver(r, { length: MAX + 1 });
    assert.equal(r.resolves.length, 0);
  });
});

describe("step 2: route", () => {
  it("a request at another path is 403 forbidden naming the route, audit wrong-route", async () => {
    const r = await ready();
    const { out } = await deliver(r, { path: "a/other" });
    const b = await refusal(out, 403, "forbidden");
    assert.equal(b.detail, "this verb accepts only signed deliveries at its own route");
    assert.deepEqual(r.audits, [{ route: ROUTE, scheme: "github", reason: "wrong-route" }]);
    assert.equal(r.resolves.length, 0);
  });

  it("a verb reached by inheritance from a shorter pattern is refused", async () => {
    const r = await ready();
    const { out } = await deliver(r, { path: "a/b/c", record: { pattern: "a/b" } });
    await refusal(out, 403, "forbidden");
  });

  it("a one-character difference in the path is refused", async () => {
    const r = await ready();
    const { out } = await deliver(r, { path: "a/B" });
    await refusal(out, 403, "forbidden");
  });
});

describe("step 4: header fields", () => {
  const cases: [string, Parameters<typeof dRig>[0], Parameters<typeof deliver>[1], string][] = [
    ["github, no field", { scheme: "github" }, { headers: {} }, "missing-header"],
    [
      "github, uppercase hex",
      { scheme: "github" },
      { headers: { "x-hub-signature-256": `sha256=${"A".repeat(64)}` } },
      "malformed-header",
    ],
    ["stripe, stale by 301 s", { scheme: "stripe" }, { t: TS0 - 301 }, "stale-timestamp"],
    ["slack, future by 301 s", { scheme: "slack" }, { t: TS0 + 301 }, "future-timestamp"],
    [
      "standard-webhooks, no id",
      { scheme: "standard-webhooks" },
      {
        headers: (({ "webhook-id": _id, ...h }) => h)(
          signed("standard-webhooks", KEYS["standard-webhooks"], BODY),
        ),
      },
      "missing-header",
    ],
  ];
  for (const [name, rigOpts, d, reason] of cases) {
    it(`${name}: 403 signature-invalid with the reason, no WWW-Authenticate`, async () => {
      const r = await ready(rigOpts);
      const { out } = await deliver(r, d);
      const b = await refusal(out, 403, "signature-invalid");
      assert.match(String(b.detail), /^this route accepts only signed deliveries/);
      assert.ok(String(b.detail).includes(reason), String(b.detail));
      assert.deepEqual(reasons(r), [reason]);
      assert.equal(r.audits[0]?.scheme, rigOpts?.scheme);
      assert.equal(r.audits[0]?.route, ROUTE);
      assert.equal(r.resolves.length, 0, "no key work for a delivery the fields refuse");
    });
  }

  it("the window is 300 s each way on the injected clock", async () => {
    const r = await ready({ scheme: "stripe" });
    assert.ok(!isRefusal((await deliver(r, { t: TS0 - 300 })).out));
    assert.ok(!isRefusal((await deliver(r, { t: TS0 + 300 })).out));
    r.clock.t += 10_000;
    const { out } = await deliver(r, { t: TS0 - 300 });
    await refusal(out, 403, "signature-invalid");
  });

  it("a field sent twice is malformed", async () => {
    const r = await ready();
    const h = signed("github", KEYS.github, BODY);
    const { out } = await deliver(r, {
      headers: {
        "x-hub-signature-256": `${h["x-hub-signature-256"]}, ${h["x-hub-signature-256"]}`,
      },
    });
    const b = await refusal(out, 403, "signature-invalid");
    assert.ok(String(b.detail).includes("malformed-header"));
  });
});

describe("step 5: the key", () => {
  const causes: [string, string, (r: DRig) => Promise<void>, Parameters<typeof deliver>[1]][] = [
    [
      "owner-changed",
      "the verb's owner is not the principal that accepted deliveries",
      async () => {},
      { record: { acceptedBy: "bob" } },
    ],
    [
      "not-bound",
      "the reference is outside the mount",
      async (r) => {
        await bindRef(r, {
          path: "/other/db",
          verifiers: listing({ route: ROUTE, owner: "alice" }),
        });
      },
      { record: { secret: "/other/db" } },
    ],
    [
      "not-bound",
      "verifiers does not list the route",
      async (r) => bindRef(r, { verifiers: listing({ route: "a/c:v", owner: "alice" }) }),
      {},
    ],
    [
      "not-bound",
      "verifiers lists the route for another owner",
      async (r) => bindRef(r, { verifiers: listing({ route: ROUTE, owner: "bob" }) }),
      {},
    ],
    [
      "not-bound",
      "verifiers does not parse",
      async (r) => bindRef(r, { verifiers: "[not json" }),
      {},
    ],
    [
      "secret-denied",
      "the owner reads the reference only through a role",
      async (r) =>
        bindRef(r, { policy: { read: ["role:admin"], write: ["owner"], delete: ["owner"] } }),
      {},
    ],
    [
      "secret-denied",
      "the reference belongs to another subject and reads owner-only",
      async (r) => bindRef(r, { owner: "carol" }),
      {},
    ],
    [
      "secret-unavailable",
      "the backend throws",
      async (r) => {
        r.flags.failResolve = true;
      },
      {},
    ],
    [
      "secret-unavailable",
      "the backend holds nothing for the version",
      async (r) =>
        bindRef(r, {
          members: {
            version: "BBBBBBBBBBBBBBBBBBBBBB",
            verifiers: listing({ route: ROUTE, owner: "alice" }),
          },
        }),
      {},
    ],
    ["key-too-short", "the key is 15 bytes", async (r) => bindRef(r, { key: "x".repeat(15) }), {}],
    [
      "secret-unavailable",
      "the reference's version is not a string",
      async (r) =>
        bindRef(r, {
          members: {
            version: 7 as unknown as string,
            verifiers: listing({ route: ROUTE, owner: "alice" }),
          },
        }),
      {},
    ],
    [
      "secret-unavailable",
      "the reference's policy does not parse",
      async (r) => bindRef(r, { policy: { read: ["owner"], deny: ["public"] } }),
      {},
    ],
  ];

  const answers: Awaited<ReturnType<typeof snapshotOf>>[] = [];
  for (const [reason, what, arrange, d] of causes) {
    it(`${reason}: ${what} is 503 unavailable with the one detail`, async () => {
      const r = await ready();
      await arrange(r);
      const { out } = await deliver(r, d);
      assert.ok(isRefusal(out));
      const b = await assertProblem(out.clone(), 503, "unavailable");
      assert.equal(b.detail, DETAIL_503);
      assert.deepEqual(r.audits, [{ route: ROUTE, scheme: "github", reason }]);
      answers.push(await snapshotOf(out));
    });
  }

  it("a standard-webhooks key that does not decode is key-too-short", async () => {
    const r = await dRig({ scheme: "standard-webhooks" });
    await bindRef(r, { key: "whsec_not base64!!" });
    const { out } = await deliver(r);
    assert.ok(isRefusal(out));
    await assertProblem(out, 503, "unavailable");
    assert.deepEqual(reasons(r), ["key-too-short"]);
  });

  it("a 16-byte key is accepted", async () => {
    const r = await dRig();
    await bindRef(r, { key: "k".repeat(16) });
    const { out } = await deliver(r, { key: "k".repeat(16) });
    assert.ok(!isRefusal(out));
  });

  it("every cause answers byte for byte alike (status, fields and body)", () => {
    assert.equal(answers.length, causes.length, "every cause ran");
    for (const a of answers) assert.deepEqual(a, answers[0]);
  });

  it("the read is a read as the owner's subject alone: sub:alice admits, so does owner", async () => {
    for (const policy of [
      { read: ["sub:alice"] },
      { read: ["owner", "role:admin"] },
      { read: ["public"] },
    ]) {
      const r = await dRig();
      await bindRef(r, { policy });
      assert.ok(!isRefusal((await deliver(r)).out), JSON.stringify(policy));
    }
  });

  it("group, scope and claim grants never reach the owner", async () => {
    for (const read of [["group:g"], ["scope:s"], ["claim:k=v"], ["readers:x"]]) {
      const r = await dRig();
      await bindRef(r, { policy: { read } });
      const { out } = await deliver(r);
      assert.ok(isRefusal(out), read.join());
      assert.deepEqual(reasons(r), ["secret-denied"]);
    }
  });

  it("no key is resolved when an earlier condition refuses", async () => {
    for (const [arrange, d] of [
      [async (r: DRig) => bindRef(r, { verifiers: "[]" }), {}],
      [async (r: DRig) => bindRef(r, { owner: "carol" }), {}],
      [async () => {}, { record: { acceptedBy: "bob" } }],
    ] as const) {
      const r = await dRig();
      await bindRef(r);
      await arrange(r);
      await deliver(r, d);
      assert.equal(r.resolves.length, 0);
    }
  });
});

describe("a gated record whose verify member cannot be read", () => {
  it("is 503 with the one detail, audited not-bound, before any body work", async () => {
    const r = await ready();
    const unreadable = {
      get httpVerb(): never {
        throw new Error("unreadable");
      },
    };
    for (const declarations of [
      {},
      { httpVerb: {} },
      { httpVerb: { verify: "x" } },
      null,
      unreadable,
    ]) {
      r.audits.length = 0;
      const { out } = await deliver(r, { record: { declarations } });
      assert.ok(isRefusal(out));
      const b = await assertProblem(out, 503, "unavailable");
      assert.equal(b.detail, DETAIL_503);
      assert.deepEqual(reasons(r), ["not-bound"]);
    }
  });
});

describe("step 6: the signature", () => {
  for (const scheme of SCHEMES) {
    it(`${scheme}: a MAC under another key is 403 signature-invalid "does not match", audit mismatch`, async () => {
      const r = await ready({ scheme });
      const { out } = await deliver(r, { key: WRONG_KEY });
      const b = await refusal(out, 403, "signature-invalid");
      assert.equal(b.detail, "does not match");
      assert.deepEqual(r.audits, [{ route: ROUTE, scheme, reason: "mismatch" }]);
    });
  }

  it("one changed body byte does not match", async () => {
    const r = await ready();
    const h = signed("github", KEYS.github, BODY);
    const body = Uint8Array.from(BODY);
    body[3] = (body[3] ?? 0) ^ 1;
    const { out } = await deliver(r, { body, headers: h });
    await refusal(out, 403, "signature-invalid");
    assert.deepEqual(reasons(r), ["mismatch"]);
  });

  it("a timestamp the MAC was not computed over does not match", async () => {
    const r = await ready({ scheme: "stripe" });
    const h = signed("stripe", KEYS.stripe, BODY, { t: TS0 });
    const forged = h["stripe-signature"]?.replace(`t=${TS0}`, `t=${TS0 - 5}`) ?? "";
    const { out } = await deliver(r, { headers: { "stripe-signature": forged } });
    await refusal(out, 403, "signature-invalid");
  });

  it("the mismatch answer is the same whatever the forged MAC", async () => {
    const r = await ready();
    const a = await snapshotOf((await deliver(r, { key: WRONG_KEY })).out as Response);
    const b = await snapshotOf(
      (await deliver(r, { key: "another-wrong-0123456789" })).out as Response,
    );
    assert.deepEqual(a, b);
  });
});

describe("the module's clock", () => {
  it("is the injected one, not Date.now", async () => {
    const r = await ready({ scheme: "slack" });
    assert.notEqual(Math.floor(Date.now() / 1000), TS0);
    r.clock.t = T0 + 1000;
    assert.ok(!isRefusal((await deliver(r, { t: TS0 + 1 })).out));
  });
});
