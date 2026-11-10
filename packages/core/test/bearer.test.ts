import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { bearerProvider } from "../src/bearer.ts";
import { assertProblem, DISCOVERY, get, makeCore } from "./helpers.ts";

const ISS = "https://issuer.example";
const AUD = "restact";
const secret = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const opts = { issuer: ISS, audience: AUD, algorithms: ["HS256"], key: secret } as const;

type Claims = Record<string, unknown>;
async function mint(
  claims: Claims = {},
  o: { alg?: string; key?: Uint8Array; exp?: string | null; sub?: string | null } = {},
) {
  const jwt = new SignJWT({ ...claims })
    .setProtectedHeader({ alg: o.alg ?? "HS256" })
    .setIssuer(ISS)
    .setAudience(AUD);
  if (o.sub !== null) jwt.setSubject(o.sub ?? "alice");
  if (o.exp !== null) jwt.setExpirationTime(o.exp ?? "5m");
  return jwt.sign(o.key ?? secret);
}

// jose 6 refuses to mint alg none, so build the unsecured token by hand.
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const unsecured = () =>
  `${b64({ alg: "none" })}.${b64({ sub: "a", iss: ISS, aud: AUD, exp: Math.floor(Date.now() / 1000) + 300 })}.`;

const withAuth = (value: string) =>
  get(DISCOVERY, "localhost", { headers: { authorization: value } });
const auth =
  (p = bearerProvider(opts)) =>
  (r: Request) =>
    p.authenticate(r, {});

async function refused(r: Request, challenge: string, p = bearerProvider(opts)) {
  const out = await p.authenticate(r, {});
  assert.ok("refuse" in out, "must refuse, never anonymous and never a principal");
  assert.equal(out.refuse, "unauthorized");
  assert.equal(out.challenge, challenge);
}
const INVALID = 'Bearer error="invalid_token"';

describe("bearerProvider construction", () => {
  const missing: [string, object][] = [
    ["issuer", { ...opts, issuer: undefined }],
    ["audience", { ...opts, audience: undefined }],
    ["algorithms", { ...opts, algorithms: undefined }],
    ["an empty algorithm allowlist", { ...opts, algorithms: [] }],
    ["a key or JWKS URL", { issuer: ISS, audience: AUD, algorithms: ["HS256"] }],
    ["an empty issuer", { ...opts, issuer: "" }],
    ["an empty audience", { ...opts, audience: "" }],
  ];
  for (const [what, o] of missing) {
    it(`refuses to construct without ${what}`, () => {
      assert.throws(() => bearerProvider(o as never));
    });
  }
  it("refuses the none algorithm in the allowlist", () => {
    assert.throws(() => bearerProvider({ ...opts, algorithms: ["none"] }));
  });
  it("constructs with all four", () => {
    assert.doesNotThrow(() => bearerProvider(opts));
  });
  it("is configured, reads Authorization, and challenges with Bearer", () => {
    const p = bearerProvider(opts);
    assert.equal(p.configured, true);
    assert.deepEqual(p.identityFields, ["authorization"]);
    assert.equal(p.challenge, "Bearer");
  });
});

describe("bearerProvider credentials", () => {
  it("no Authorization field is the anonymous principal", async () => {
    const out = await auth()(get(DISCOVERY));
    assert.ok("principal" in out);
    assert.equal(out.principal.sub, null);
    assert.deepEqual(
      [out.principal.roles, out.principal.groups, out.principal.scopes],
      [[], [], []],
    );
    assert.equal(out.principal.claims.size, 0);
  });

  it("a valid token gives its principal", async () => {
    const out = await auth()(
      withAuth(`Bearer ${await mint({ roles: ["admin"], groups: ["eng"], scope: "read write" })}`),
    );
    assert.ok("principal" in out);
    const p = out.principal;
    assert.equal(p.sub, "alice");
    assert.deepEqual(p.roles, ["admin"]);
    assert.deepEqual(p.groups, ["eng"]);
    assert.deepEqual(p.scopes, ["read", "write"]);
  });

  it("claims is a ReadonlyMap carrying sub and scope as strings", async () => {
    const out = await auth()(withAuth(`Bearer ${await mint({ scope: "read write" })}`));
    assert.ok("principal" in out);
    assert.ok(out.principal.claims instanceof Map);
    assert.equal(out.principal.claims.get("sub"), "alice");
    assert.equal(out.principal.claims.get("scope"), "read write");
  });

  it("scalar claims are strings; numbers and booleans are RFC 8785 JSON text", async () => {
    const out = await auth()(
      withAuth(
        `Bearer ${await mint({ email: "a@b.example", n: 42, f: 1.5, big: 1e21, email_verified: true, off: false })}`,
      ),
    );
    assert.ok("principal" in out);
    const c = out.principal.claims;
    assert.equal(c.get("email"), "a@b.example");
    assert.equal(c.get("n"), "42");
    assert.equal(c.get("f"), "1.5");
    assert.equal(c.get("big"), "1e+21");
    assert.equal(c.get("email_verified"), "true");
    assert.equal(c.get("off"), "false");
  });

  it("null, array and object claims get no entry", async () => {
    const out = await auth()(
      withAuth(`Bearer ${await mint({ nul: null, arr: [1], obj: { a: 1 } })}`),
    );
    assert.ok("principal" in out);
    for (const k of ["nul", "arr", "obj"]) assert.equal(out.principal.claims.has(k), false, k);
  });

  it("a claim named __proto__ is just a claim of that name", async () => {
    const t = await new SignJWT(JSON.parse('{"__proto__":"x","constructor":"y"}'))
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(ISS)
      .setAudience(AUD)
      .setSubject("alice")
      .setExpirationTime("5m")
      .sign(secret);
    const out = await auth()(withAuth(`Bearer ${t}`));
    assert.ok("principal" in out);
    assert.equal(out.principal.claims.has("constructor"), true);
    assert.equal(out.principal.claims.has("toString"), false);
  });

  it("accepts an extra audience beside its own", async () => {
    const t = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(ISS)
      .setAudience([AUD, "other"])
      .setSubject("alice")
      .setExpirationTime("5m")
      .sign(secret);
    assert.ok("principal" in (await auth()(withAuth(`Bearer ${t}`))));
  });

  it("verifies with an asymmetric key in the allowlist", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const p = bearerProvider({ issuer: ISS, audience: AUD, algorithms: ["ES256"], key: publicKey });
    const t = await new SignJWT({})
      .setProtectedHeader({ alg: "ES256" })
      .setIssuer(ISS)
      .setAudience(AUD)
      .setSubject("bob")
      .setExpirationTime("5m")
      .sign(privateKey);
    const out = await p.authenticate(withAuth(`Bearer ${t}`), {});
    assert.ok("principal" in out);
    assert.equal(out.principal.sub, "bob");
  });
});

describe("bearerProvider refusals (401, never anonymous)", () => {
  it("another scheme gets the bare Bearer challenge", async () => {
    await refused(withAuth("Basic dXNlcjpwdw=="), "Bearer");
    await refused(withAuth("Digest x"), "Bearer");
    await refused(withAuth("Token abc"), "Bearer");
  });

  it("Bearer with an empty or malformed token gets invalid_token", async () => {
    for (const v of [
      "Bearer",
      "Bearer ",
      "Bearer   ",
      "Bearer not-a-jwt",
      "Bearer a.b",
      "Bearer a b",
    ]) {
      await refused(withAuth(v), INVALID);
    }
  });

  it("a repeated Authorization field (joined with ', ') is refused, even of valid tokens", async () => {
    const t = await mint();
    const headers = new Headers();
    headers.append("authorization", `Bearer ${t}`);
    headers.append("authorization", `Bearer ${t}`);
    await refused(new Request(`http://localhost${DISCOVERY}`, { headers }), INVALID);
  });

  it("an empty Authorization value is refused, not anonymous", async () => {
    await refused(withAuth(""), "Bearer");
  });

  const bad: [string, () => Promise<string>][] = [
    [
      "wrong issuer",
      async () =>
        new SignJWT({})
          .setProtectedHeader({ alg: "HS256" })
          .setIssuer("https://evil.example")
          .setAudience(AUD)
          .setSubject("a")
          .setExpirationTime("5m")
          .sign(secret),
    ],
    [
      "wrong audience",
      async () =>
        new SignJWT({})
          .setProtectedHeader({ alg: "HS256" })
          .setIssuer(ISS)
          .setAudience("other")
          .setSubject("a")
          .setExpirationTime("5m")
          .sign(secret),
    ],
    [
      "no audience",
      async () =>
        new SignJWT({})
          .setProtectedHeader({ alg: "HS256" })
          .setIssuer(ISS)
          .setSubject("a")
          .setExpirationTime("5m")
          .sign(secret),
    ],
    ["expired", async () => mint({}, { exp: "-1m" })],
    ["no exp", async () => mint({}, { exp: null })],
    ["no sub", async () => mint({}, { sub: null })],
    [
      "bad signature",
      async () => mint({}, { key: new TextEncoder().encode("ffffffffffffffffffffffffffffffff") }),
    ],
    ["algorithm outside the allowlist", async () => mint({}, { alg: "HS384" })],
    ["alg none", async () => unsecured()],
    [
      "audience including restact-delegated",
      async () =>
        new SignJWT({})
          .setProtectedHeader({ alg: "HS256" })
          .setIssuer(ISS)
          .setAudience([AUD, "restact-delegated"])
          .setSubject("a")
          .setExpirationTime("5m")
          .sign(secret),
    ],
    [
      "audience restact-delegated only",
      async () =>
        new SignJWT({})
          .setProtectedHeader({ alg: "HS256" })
          .setIssuer(ISS)
          .setAudience("restact-delegated")
          .setSubject("a")
          .setExpirationTime("5m")
          .sign(secret),
    ],
  ];
  for (const [name, make] of bad) {
    it(`${name}: invalid_token`, async () => {
      await refused(withAuth(`Bearer ${await make()}`), INVALID);
    });
  }

  it("restact-delegated is refused even when the provider's own audience is restact-delegated", async () => {
    const p = bearerProvider({ ...opts, audience: "restact-delegated" });
    const t = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(ISS)
      .setAudience("restact-delegated")
      .setSubject("a")
      .setExpirationTime("5m")
      .sign(secret);
    await refused(withAuth(`Bearer ${t}`), INVALID, p);
  });

  const shapes: [string, Claims, string | null][] = [
    ["empty sub", {}, ""],
    ["numeric sub", { sub: 7 }, null],
    ["roles a string", { roles: "admin" }, "alice"],
    ["roles with a non-string", { roles: ["a", 1] }, "alice"],
    ["roles an object", { roles: { a: 1 } }, "alice"],
    ["groups a string", { groups: "eng" }, "alice"],
    ["groups with a non-string", { groups: [null] }, "alice"],
    ["scope an array", { scope: ["read"] }, "alice"],
    ["scope a number", { scope: 1 }, "alice"],
  ];
  for (const [name, claims, sub] of shapes) {
    it(`bad shape (${name}) is 401, not a malformed principal`, async () => {
      const jwt = new SignJWT(claims)
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer(ISS)
        .setAudience(AUD)
        .setExpirationTime("5m");
      if (sub !== null) jwt.setSubject(sub);
      await refused(withAuth(`Bearer ${await jwt.sign(secret)}`), INVALID);
    });
  }
});

describe("bearerProvider through the core", () => {
  it("a verified token is served, and each failure is 401 problem+json with the challenge", async () => {
    const core = makeCore({ principal: bearerProvider(opts) });
    const ok = await core.fetch(withAuth(`Bearer ${await mint()}`), {});
    assert.equal(ok.status, 200);

    const bad = await core.fetch(withAuth("Bearer garbage"), {});
    await assertProblem(bad, 401, "unauthorized");
    assert.equal(bad.headers.get("www-authenticate"), INVALID);

    const basic = await core.fetch(withAuth("Basic x"), {});
    await assertProblem(basic, 401, "unauthorized");
    assert.equal(basic.headers.get("www-authenticate"), "Bearer");
  });

  it("no Authorization is served as anonymous", async () => {
    const core = makeCore({ principal: bearerProvider(opts) });
    assert.equal((await core.fetch(get(DISCOVERY), {})).status, 200);
  });
});
