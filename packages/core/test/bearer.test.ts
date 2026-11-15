import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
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
  const missing: [string, object, RegExp][] = [
    ["issuer", { ...opts, issuer: undefined }, /issuer is required/],
    ["audience", { ...opts, audience: undefined }, /audience is required/],
    ["algorithms", { ...opts, algorithms: undefined }, /non-empty algorithm allowlist/],
    ["an empty algorithm allowlist", { ...opts, algorithms: [] }, /non-empty algorithm allowlist/],
    [
      "a key or JWKS URL",
      { issuer: ISS, audience: AUD, algorithms: ["HS256"] },
      /a key or a jwksUrl is required/,
    ],
    ["an empty issuer", { ...opts, issuer: "" }, /issuer is required/],
    ["an empty audience", { ...opts, audience: "" }, /audience is required/],
  ];
  for (const [what, o, msg] of missing) {
    it(`refuses to construct without ${what}`, () => {
      assert.throws(() => bearerProvider(o as never), msg);
    });
  }
  it("refuses the none algorithm in the allowlist", () => {
    assert.throws(
      () => bearerProvider({ ...opts, algorithms: ["none"] }),
      /the none algorithm is not allowed/,
    );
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
    assert.equal(out.principal.claims.get("__proto__"), "x");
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

  it("restact-delegated cannot be the provider's own audience", () => {
    assert.throws(
      () => bearerProvider({ ...opts, audience: "restact-delegated" }),
      /restact-delegated/,
    );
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
    const ok = await core.fetch(withAuth(`Bearer ${await mint()}`), {}, null);
    assert.equal(ok.status, 200);

    const bad = await core.fetch(withAuth("Bearer garbage"), {}, null);
    await assertProblem(bad, 401, "unauthorized");
    assert.equal(bad.headers.get("www-authenticate"), INVALID);

    const basic = await core.fetch(withAuth("Basic x"), {}, null);
    await assertProblem(basic, 401, "unauthorized");
    assert.equal(basic.headers.get("www-authenticate"), "Bearer");
  });

  it("no Authorization is served as anonymous", async () => {
    const core = makeCore({ principal: bearerProvider(opts) });
    assert.equal((await core.fetch(get(DISCOVERY), {}, null)).status, 200);
  });
});

// A sync throw and a rejected promise are both "a construction error"; the key import may be async.
const refusesConstruction = (o: object, message: RegExp) =>
  assert.rejects(async () => {
    await bearerProvider(o as never);
  }, message);
const base = { issuer: ISS, audience: AUD } as const;
const sign = (alg: string, key: CryptoKey | Uint8Array, kid?: string) =>
  new SignJWT({})
    .setProtectedHeader(kid ? { alg, kid } : { alg })
    .setIssuer(ISS)
    .setAudience(AUD)
    .setSubject("alice")
    .setExpirationTime("5m")
    .sign(key);

describe("bearerProvider key and algorithm fit", () => {
  it("a byte key with a non-HS algorithm in the allowlist is a construction error", async () => {
    await refusesConstruction(
      { ...base, algorithms: ["HS256", "ES256"], key: secret },
      /cannot verify/,
    );
    await refusesConstruction({ ...base, algorithms: ["ES256"], key: secret }, /cannot verify/);
  });

  it("a CryptoKey with an allowlisted algorithm other than its own is a construction error", async () => {
    const { publicKey } = await generateKeyPair("ES256");
    await refusesConstruction(
      { ...base, algorithms: ["ES256", "ES384"], key: publicKey },
      /cannot verify/,
    );
    await refusesConstruction({ ...base, algorithms: ["RS256"], key: publicKey }, /cannot verify/);
  });

  it("a JWK that cannot be imported for every allowlisted algorithm is a construction error", async () => {
    const { publicKey } = await generateKeyPair("RS256");
    await refusesConstruction(
      { ...base, algorithms: ["RS256", "ES256"], key: await exportJWK(publicKey) },
      /cannot be imported/,
    );
  });

  it("key and jwksUrl together are a construction error", async () => {
    await refusesConstruction(
      { ...base, algorithms: ["HS256"], key: secret, jwksUrl: new URL("http://127.0.0.1:1/jwks") },
      /mutually exclusive/,
    );
  });

  // A key that cannot verify an allowlisted algorithm fails at construction, never as a 503 per request.
  it("a symmetric JWK with an asymmetric algorithm in the allowlist is a construction error", async () => {
    const k = Buffer.from(secret).toString("base64url");
    await refusesConstruction(
      { ...base, algorithms: ["HS256", "RS256"], key: { kty: "oct", k } },
      /cannot (verify|be imported)/,
    );
  });

  it("a CryptoKey of the wrong family is a construction error", async () => {
    const rsaOaep = await crypto.subtle.generateKey(
      {
        name: "RSA-OAEP",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      false,
      ["encrypt", "decrypt"],
    );
    await refusesConstruction(
      { ...base, algorithms: ["EdDSA"], key: rsaOaep.publicKey },
      /cannot verify/,
    );
  });

  it("a private CryptoKey, which cannot verify, is a construction error", async () => {
    const { privateKey } = await generateKeyPair("ES256");
    await refusesConstruction({ ...base, algorithms: ["ES256"], key: privateKey }, /cannot verify/);
  });

  it("an HS key shorter than the hash output is a construction error (RFC 7518 3.2)", async () => {
    const hs = (alg: string, n: number) => ({
      ...base,
      algorithms: [alg],
      key: new Uint8Array(n).fill(7),
    });
    await refusesConstruction(hs("HS256", 1), /short|length|bytes|bits/i);
    await refusesConstruction(hs("HS256", 31), /short|length|bytes|bits/i);
    await refusesConstruction(hs("HS384", 47), /short|length|bytes|bits/i);
    await refusesConstruction(hs("HS512", 63), /short|length|bytes|bits/i);
    assert.doesNotThrow(() => bearerProvider(hs("HS256", 32)));
  });

  it("an RSA JWK with RS256 and PS256 verifies a PS256 token and an RS256 token", async () => {
    const { publicKey, privateKey } = await generateKeyPair("PS256");
    const { privateKey: rs } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const p = await bearerProvider({ ...base, algorithms: ["RS256", "PS256"], key: jwk });
    const core = makeCore({ principal: p });
    const ps = await core.fetch(withAuth(`Bearer ${await sign("PS256", privateKey)}`), {}, null);
    assert.equal(ps.status, 200, "an allowlisted alg must verify, not 503");
    // A different RSA key under RS256 is a bad signature: 401, still never 503.
    const other = await core.fetch(withAuth(`Bearer ${await sign("RS256", rs)}`), {}, null);
    await assertProblem(other, 401, "unauthorized");
  });

  it("an HS256-headed token against an RSA config is 401, not a key confusion and not 503", async () => {
    const { publicKey } = await generateKeyPair("RS256");
    const p = await bearerProvider({
      ...base,
      algorithms: ["RS256", "PS256"],
      key: await exportJWK(publicKey),
    });
    const res = await makeCore({ principal: p }).fetch(
      withAuth(`Bearer ${await mint()}`),
      {},
      null,
    );
    await assertProblem(res, 401, "unauthorized");
  });
});

describe("bearerProvider anonymous principal", () => {
  it("is fresh per call: mutating one result does not reach the next", async () => {
    const p = bearerProvider(opts);
    const first = await p.authenticate(get(DISCOVERY), {});
    assert.ok("principal" in first);
    // A frozen result may throw on mutation; that is as good as a fresh object.
    try {
      (first.principal.roles as string[]).push("admin");
      (first.principal.claims as Map<string, string>).set("sub", "root");
    } catch {}
    const second = await p.authenticate(get(DISCOVERY), {});
    assert.ok("principal" in second);
    assert.deepEqual(second.principal.roles, []);
    assert.equal(second.principal.claims.size, 0);
  });
});

describe("bearerProvider JWKS", () => {
  type Handler = (q: IncomingMessage, r: ServerResponse) => void;
  const servers: Server[] = [];
  async function serve(h: Handler) {
    const s = createServer(h);
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return new URL(`http://127.0.0.1:${(s.address() as AddressInfo).port}/jwks`);
  }
  after(() => {
    for (const s of servers) {
      s.closeAllConnections();
      s.close();
    }
  });

  async function setup(h: Handler | null, kid = "k1") {
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwk = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" };
    const jwksUrl = h
      ? await serve(h)
      : await (async () => {
          // A port nothing listens on: bind, note, release.
          const s = createServer();
          await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
          const port = (s.address() as AddressInfo).port;
          await new Promise((r) => s.close(r));
          return new URL(`http://127.0.0.1:${port}/jwks`);
        })();
    const core = makeCore({
      principal: bearerProvider({ ...base, algorithms: ["ES256"], jwksUrl }),
    });
    const token = await sign("ES256", privateKey, "k1");
    return { core, jwk, token };
  }
  const json =
    (body: unknown): Handler =>
    (_q, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    };

  it("sanity: a served key set verifies the token", async () => {
    let jwk: unknown;
    const { core, jwk: j, token } = await setup((q, r) => json({ keys: [jwk] })(q, r));
    jwk = j;
    assert.equal((await core.fetch(withAuth(`Bearer ${token}`), {}, null)).status, 200);
  });

  const broken: [string, Handler][] = [
    [
      "a non-200 response",
      (_q, r) => {
        r.statusCode = 500;
        r.end("{}");
      },
    ],
    [
      "a 404 response",
      (_q, r) => {
        r.statusCode = 404;
        r.end("{}");
      },
    ],
    ["a non-JSON body", (_q, r) => r.end("<html>not json</html>")],
    ["a body that is not a key set", json({ nope: true })],
    ["a key set whose keys is not an array", json({ keys: "x" })],
  ];
  for (const [name, h] of broken) {
    it(`${name} is 503 (our fault), never 401`, async () => {
      const { core, token } = await setup(h);
      await assertProblem(
        await core.fetch(withAuth(`Bearer ${token}`), {}, null),
        503,
        "unavailable",
      );
    });
  }

  it("connection refused is 503", async () => {
    const { core, token } = await setup(null);
    await assertProblem(
      await core.fetch(withAuth(`Bearer ${token}`), {}, null),
      503,
      "unavailable",
    );
  });

  it("an unknown kid is 401", async () => {
    let jwk: unknown;
    const { core, jwk: j, token } = await setup((q, r) => json({ keys: [jwk] })(q, r), "other");
    jwk = j;
    await assertProblem(
      await core.fetch(withAuth(`Bearer ${token}`), {}, null),
      401,
      "unauthorized",
    );
  });

  // SLOW: BearerOptions has no timeout option, so this waits out jose's default 5 s.
  it("a hang past the timeout is 503 (slow, about 5 s)", { timeout: 15_000 }, async () => {
    const { core, token } = await setup(() => {});
    await assertProblem(
      await core.fetch(withAuth(`Bearer ${token}`), {}, null),
      503,
      "unavailable",
    );
  });
});

describe("bearerProvider key strength", () => {
  it("an HMAC CryptoKey shorter than the hash output is a construction error", async () => {
    const short = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("secret"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    await refusesConstruction({ ...base, algorithms: ["HS256"], key: short }, /too short/);
  });

  it("an RSA key under 2048 bits is a construction error", async () => {
    const { publicKey } = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 1024,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    await refusesConstruction({ ...base, algorithms: ["RS256"], key: publicKey }, /too short/);
    const jwk = await crypto.subtle.exportKey("jwk", publicKey);
    await refusesConstruction({ ...base, algorithms: ["RS256"], key: jwk }, /too short/);
  });

  it("an Ed448 key is a construction error, and an Ed25519 key takes EdDSA and Ed25519", async () => {
    const ed448 = (await crypto.subtle.generateKey({ name: "Ed448" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    await refusesConstruction(
      { ...base, algorithms: ["EdDSA"], key: ed448.publicKey },
      /cannot verify/,
    );
    const ed = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const p = await bearerProvider({
      ...base,
      algorithms: ["EdDSA", "Ed25519"],
      key: ed.publicKey,
    });
    assert.equal(typeof p.authenticate, "function");
  });
});

describe("bearerProvider JWK alg and use", () => {
  it("a JWK whose alg differs from an allowlisted algorithm is a construction error", async () => {
    const { publicKey } = await generateKeyPair("RS256", { extractable: true });
    const jwk = { ...(await exportJWK(publicKey)), alg: "RS256" };
    await refusesConstruction(
      { ...base, algorithms: ["RS256", "PS256"], key: jwk },
      /cannot verify PS256/,
    );
    const p = await bearerProvider({ ...base, algorithms: ["RS256"], key: jwk });
    assert.equal(typeof p.authenticate, "function");
  });

  it("a JWK whose use is not sig is a construction error", async () => {
    const { publicKey } = await generateKeyPair("RS256", { extractable: true });
    const jwk = { ...(await exportJWK(publicKey)), use: "enc" };
    await refusesConstruction({ ...base, algorithms: ["RS256"], key: jwk }, /use is not sig/);
  });
});
