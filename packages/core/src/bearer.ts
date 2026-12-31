import { createRemoteJWKSet, errors, importJWK, type JWTVerifyGetKey, jwtVerify } from "jose";
import { isPlain } from "./policy.ts";
import type { Principal, PrincipalProvider } from "./types.ts";

// A string is one top-level claim name taken exactly (dots included); an array is a nested path.
export type ClaimPath = string | readonly string[];

export type BearerOptions = {
  issuer: string;
  audience: string;
  algorithms: readonly string[];
  key?: CryptoKey | Uint8Array | JsonWebKey;
  jwksUrl?: URL;
  // Maps an identity provider's claim names onto roles, groups and scopes; a mapping replaces the default name.
  claims?: { roles?: ClaimPath; groups?: ClaimPath; scopes?: ClaimPath };
};

type Mapping = { roles: ClaimPath; groups: ClaimPath; scopes?: ClaimPath };

const DELEGATED = "restact-delegated";
const INVALID = 'Bearer error="invalid_token"';
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

type Keys = ReadonlyMap<string, CryptoKey | Uint8Array>;

// A JWK key is imported once per allowlisted algorithm, so construction is async for it only.
export function bearerProvider(
  opts: Omit<BearerOptions, "key"> & { key?: CryptoKey | Uint8Array },
): PrincipalProvider;
export function bearerProvider(
  opts: Omit<BearerOptions, "key"> & { key: JsonWebKey },
): Promise<PrincipalProvider>;
export function bearerProvider(opts: BearerOptions): PrincipalProvider | Promise<PrincipalProvider>;
export function bearerProvider(
  opts: BearerOptions,
): PrincipalProvider | Promise<PrincipalProvider> {
  const { issuer, audience, algorithms, key, jwksUrl } = opts ?? {};
  // Without these jose would accept any token the key verifies, for any audience or algorithm.
  if (!issuer || typeof issuer !== "string") throw new Error("bearerProvider: issuer is required");
  if (!audience || typeof audience !== "string") {
    throw new Error("bearerProvider: audience is required");
  }
  if (audience === DELEGATED) {
    throw new Error(`bearerProvider: the audience cannot be ${DELEGATED}, which is never accepted`);
  }
  if (!Array.isArray(algorithms) || algorithms.length === 0) {
    throw new Error("bearerProvider: a non-empty algorithm allowlist is required");
  }
  if (algorithms.some((a) => typeof a !== "string" || a.toLowerCase() === "none")) {
    throw new Error("bearerProvider: the none algorithm is not allowed");
  }
  if (!key && !jwksUrl) throw new Error("bearerProvider: a key or a jwksUrl is required");
  if (key && jwksUrl) throw new Error("bearerProvider: key and jwksUrl are mutually exclusive");

  const mapping = checkClaims(opts.claims);
  const remote = jwksUrl && createRemoteJWKSet(jwksUrl);
  if (!key) return build(opts, mapping, remote as JWTVerifyGetKey, true);
  if (key instanceof Uint8Array || !("kty" in key)) {
    return build(opts, mapping, resolver(fitKey(key as CryptoKey | Uint8Array, algorithms)), false);
  }
  // The JWK's own alg and use bind it: importJWK(key, a) would override alg for each listed algorithm.
  const jwk = key as JsonWebKey & { use?: string };
  if (jwk.use !== undefined && jwk.use !== "sig") {
    throw new Error("bearerProvider: the key cannot verify: its use is not sig");
  }
  const other = jwk.alg !== undefined && algorithms.find((a) => a !== jwk.alg);
  if (other)
    throw new Error(`bearerProvider: the key cannot verify ${other}: its alg is ${jwk.alg}`);
  return Promise.all(algorithms.map((a) => importJWK(key, a))).then(
    // importJWK returns raw bytes for kty "oct" whatever alg it gets, so fit is checked on the result.
    (ks) => {
      const keys = algorithms.flatMap((a, i) => [...fitKey(ks[i] as CryptoKey | Uint8Array, [a])]);
      return build(opts, mapping, resolver(new Map(keys)), false);
    },
    (e) => {
      throw new Error(
        "bearerProvider: the JWK cannot be imported for every allowlisted algorithm",
        { cause: e },
      );
    },
  );
}

// A typo such as `role` would silently leave the default claim in force, so unknown keys are refused.
function checkClaims(claims: BearerOptions["claims"]): Mapping {
  const m: Mapping = { roles: "roles", groups: "groups" };
  if (claims === undefined) return m;
  const proto = typeof claims === "object" && claims !== null ? Object.getPrototypeOf(claims) : 0;
  if (proto !== Object.prototype && proto !== null) {
    throw new Error("bearerProvider: claims must be an object");
  }
  const ok = (s: unknown) => typeof s === "string" && s !== "";
  for (const [k, v] of Object.entries(claims)) {
    if (k !== "roles" && k !== "groups" && k !== "scopes") {
      throw new Error(`bearerProvider: unknown claims key ${k}`);
    }
    if (v === undefined) continue;
    // Checked on a copy: each element is read once, a hole becomes undefined, and a later mutation is not seen.
    const p = Array.isArray(v) ? [...v] : v;
    if (!(Array.isArray(p) ? p.length > 0 && p.every(ok) : ok(p))) {
      throw new Error(`bearerProvider: claims.${k} must be a non-empty string or array of strings`);
    }
    // §authentication: a mapping that reads act would turn the actor into roles, groups or scopes.
    if ((Array.isArray(p) ? p[0] : p) === "act") {
      throw new Error(`bearerProvider: claims.${k} cannot read the act claim`);
    }
    m[k] = p;
  }
  return m;
}

// Resolved per header.alg; jose has already checked the allowlist, so a miss is not reachable.
const resolver =
  (keys: Keys): JWTVerifyGetKey =>
  (header) =>
    keys.get(header.alg) as CryptoKey | Uint8Array;

// A key that cannot verify an allowlisted algorithm is a configuration fault, found at startup.
function fitKey(key: CryptoKey | Uint8Array, algorithms: readonly string[]): Keys {
  let ok: (a: string) => boolean;
  if (key instanceof Uint8Array) {
    // RFC 7518 3.2: an HMAC key is at least as long as the hash output.
    for (const a of algorithms) {
      if (/^HS(256|384|512)$/.test(a) && key.length * 8 < Number(a.slice(2))) {
        throw new Error(`bearerProvider: the key is too short for ${a}`);
      }
    }
    ok = (a) => /^HS(256|384|512)$/.test(a);
  } else {
    if ((key.type !== "public" && key.type !== "secret") || !key.usages.includes("verify")) {
      throw new Error("bearerProvider: the key cannot verify");
    }
    const al = key.algorithm as {
      name: string;
      namedCurve?: string;
      hash?: { name: string };
      length?: number;
      modulusLength?: number;
    };
    const bits = al.hash?.name.slice(4);
    // RFC 7518 3.2 for every HMAC key; jose refuses RSA under 2048 bits only at verify time.
    if (al.name === "HMAC" && (al.length ?? 0) < Number(bits)) {
      throw new Error(`bearerProvider: the key is too short for HS${bits}`);
    }
    if (al.modulusLength !== undefined && al.modulusLength < 2048) {
      throw new Error("bearerProvider: the key is too short: RSA keys need 2048 bits or more");
    }
    const want: string[] =
      al.name === "ECDSA"
        ? [`ES${al.namedCurve === "P-521" ? "512" : al.namedCurve?.slice(2)}`]
        : al.name === "RSASSA-PKCS1-v1_5"
          ? [`RS${bits}`]
          : al.name === "RSA-PSS"
            ? [`PS${bits}`]
            : al.name === "HMAC"
              ? [`HS${bits}`]
              : al.name === "Ed25519" // jose verifies EdDSA with Ed25519 only
                ? ["EdDSA", "Ed25519"]
                : [];
    ok = (a) => want.includes(a);
  }
  const bad = algorithms.find((a) => !ok(a));
  if (bad !== undefined) throw new Error(`bearerProvider: the key cannot verify ${bad}`);
  return new Map(algorithms.map((a) => [a, key]));
}

function build(
  { issuer, audience, algorithms }: BearerOptions,
  mapping: Mapping,
  verifyKey: JWTVerifyGetKey,
  isRemote: boolean,
): PrincipalProvider {
  const bad = { refuse: "unauthorized", challenge: INVALID } as const;

  return {
    configured: true,
    identityFields: ["authorization"],
    challenge: "Bearer",
    invalidChallenge: INVALID,
    async authenticate(request) {
      const header = request.headers.get("authorization");
      if (header === null) return { principal: anonymous() };
      // Another scheme, or an empty value, is not a bearer attempt: no error code (RFC 6750 3.1).
      if (!/^bearer( |$)/i.test(header)) return { refuse: "unauthorized", challenge: "Bearer" };
      const token = header.slice(7).trim();
      if (!token) return bad;
      try {
        const { payload } = await jwtVerify(token, verifyKey, {
          issuer,
          audience,
          algorithms: [...algorithms],
          requiredClaims: ["sub", "exp"],
        });
        const aud = payload.aud;
        // Without delegated-tokens, a delegated token is no credential here, even if our own audience is it.
        if ((Array.isArray(aud) ? aud : [aud]).includes(DELEGATED)) return bad;
        const p = toPrincipal(payload, mapping);
        return p ? { principal: p } : bad;
      } catch (e) {
        // A bad token is the caller's fault; a key-set outage (timeout, non-200, invalid set) is ours (503).
        const outage =
          isRemote &&
          e instanceof errors.JOSEError &&
          ["ERR_JOSE_GENERIC", "ERR_JWKS_INVALID", "ERR_JWKS_TIMEOUT"].includes(e.code);
        if (e instanceof errors.JOSEError && !outage) return bad;
        throw e;
      }
    },
  };
}

// Fresh per call: a shared one could be edited by one request's code and seen by the next.
const anonymous = (): Principal => ({
  sub: null,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});

// Own properties only, so a path like ["constructor", "name"] never reads the prototype.
// Returns undefined when absent; ok is false when a step is present but not an object.
function walk(c: Record<string, unknown>, path: ClaimPath): { ok: boolean; value?: unknown } {
  const steps = typeof path === "string" ? [path] : path;
  let cur: unknown = c;
  for (const [i, step] of steps.entries()) {
    if (!Object.hasOwn(cur as object, step)) return { ok: true };
    cur = (cur as Record<string, unknown>)[step];
    const inner = i < steps.length - 1;
    if (inner && !isPlain(cur)) return { ok: false };
  }
  return { ok: true, value: cur };
}

function toPrincipal(c: Record<string, unknown>, m: Mapping): Principal | undefined {
  const { sub } = c;
  if (typeof sub !== "string" || sub === "") return undefined;
  const r = walk(c, m.roles);
  const g = walk(c, m.groups);
  const s = walk(c, m.scopes ?? "scope");
  if (!r.ok || !g.ok || !s.ok) return undefined;
  const roles = r.value;
  const groups = g.value;
  const scope = s.value as string | string[] | undefined;
  if (roles !== undefined && !isStrings(roles)) return undefined;
  if (groups !== undefined && !isStrings(groups)) return undefined;
  // The default scope claim is a string; only a mapped one may be an array (an Okta scp), and each
  // element is one RFC 6749 scope-token, so whitespace in it is a malformed token.
  const tokens = (v: unknown) => isStrings(v) && !v.some((x) => /\s/.test(x));
  if (scope !== undefined && typeof scope !== "string" && !(m.scopes && tokens(scope))) {
    return undefined;
  }
  const claims = new Map<string, string>();
  for (const [k, v] of Object.entries(c)) {
    // §authentication: the actor claim confers no identity here and is never exposed.
    if (k === "act") continue;
    // JSON.stringify of a number is its RFC 8785 text.
    if (typeof v === "string") claims.set(k, v);
    else if (typeof v === "number" || typeof v === "boolean") claims.set(k, JSON.stringify(v));
  }
  return {
    sub,
    roles: roles ?? [],
    groups: groups ?? [],
    scopes: (typeof scope === "string" ? scope.split(" ") : (scope ?? [])).filter(Boolean),
    claims,
  };
}
