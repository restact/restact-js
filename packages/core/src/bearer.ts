import { createRemoteJWKSet, errors, importJWK, jwtVerify } from "jose";
import type { Principal, PrincipalProvider } from "./types.ts";

export type BearerOptions = {
  issuer: string;
  audience: string;
  algorithms: readonly string[];
  key?: CryptoKey | Uint8Array | JsonWebKey;
  jwksUrl?: URL;
};

const DELEGATED = "restact-delegated";
const INVALID = 'Bearer error="invalid_token"';
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

export function bearerProvider(opts: BearerOptions): PrincipalProvider {
  const { issuer, audience, algorithms, key, jwksUrl } = opts ?? {};
  // Without these jose would accept any token the key verifies, for any audience or algorithm.
  if (!issuer || typeof issuer !== "string") throw new Error("bearerProvider: issuer is required");
  if (!audience || typeof audience !== "string") {
    throw new Error("bearerProvider: audience is required");
  }
  if (!Array.isArray(algorithms) || algorithms.length === 0) {
    throw new Error("bearerProvider: a non-empty algorithm allowlist is required");
  }
  if (algorithms.some((a) => typeof a !== "string" || a.toLowerCase() === "none")) {
    throw new Error("bearerProvider: the none algorithm is not allowed");
  }
  if (!key && !jwksUrl) throw new Error("bearerProvider: a key or a jwksUrl is required");

  const remote = jwksUrl && createRemoteJWKSet(jwksUrl);
  const bad = { refuse: "unauthorized", challenge: INVALID } as const;

  return {
    configured: true,
    identityFields: ["authorization"],
    challenge: "Bearer",
    async authenticate(request) {
      const header = request.headers.get("authorization");
      if (header === null) return { principal: anonymous };
      // Another scheme, or an empty value, is not a bearer attempt: no error code (RFC 6750 3.1).
      if (!/^bearer( |$)/i.test(header)) return { refuse: "unauthorized", challenge: "Bearer" };
      const token = header.slice(7).trim();
      if (!token) return bad;
      try {
        const verifyKey =
          remote ?? (await toKey(key as NonNullable<typeof key>, algorithms[0] as string));
        const { payload } = await jwtVerify(token, verifyKey as never, {
          issuer,
          audience,
          algorithms: [...algorithms],
          requiredClaims: ["sub", "exp"],
        });
        const aud = payload.aud;
        // Without delegated-tokens, a delegated token is no credential here, even if our own audience is it.
        if ((Array.isArray(aud) ? aud : [aud]).includes(DELEGATED)) return bad;
        const p = toPrincipal(payload);
        return p ? { principal: p } : bad;
      } catch (e) {
        // A bad token is the caller's fault; a JWKS fetch timeout or a config fault is ours (503).
        if (e instanceof errors.JOSEError && e.code !== "ERR_JWKS_TIMEOUT") return bad;
        throw e;
      }
    },
  };
}

const anonymous: Principal = Object.freeze({
  sub: null,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});

async function toKey(key: CryptoKey | Uint8Array | JsonWebKey, alg: string) {
  return !(key instanceof Uint8Array) && "kty" in key ? importJWK(key, alg) : key;
}

function toPrincipal(c: Record<string, unknown>): Principal | undefined {
  const { sub, roles, groups, scope } = c;
  if (typeof sub !== "string" || sub === "") return undefined;
  if (roles !== undefined && !isStrings(roles)) return undefined;
  if (groups !== undefined && !isStrings(groups)) return undefined;
  if (scope !== undefined && typeof scope !== "string") return undefined;
  const claims = new Map<string, string>();
  for (const [k, v] of Object.entries(c)) {
    // JSON.stringify of a number is its RFC 8785 text.
    if (typeof v === "string") claims.set(k, v);
    else if (typeof v === "number" || typeof v === "boolean") claims.set(k, JSON.stringify(v));
  }
  return {
    sub,
    roles: roles ?? [],
    groups: groups ?? [],
    scopes: scope ? scope.split(" ").filter(Boolean) : [],
    claims,
  };
}
