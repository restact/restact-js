import type { PrincipalProvider } from "./types.ts";

export type BearerOptions = {
  issuer: string;
  audience: string;
  algorithms: readonly string[];
  key?: CryptoKey | Uint8Array | JsonWebKey;
  jwksUrl?: URL;
};

// Stub: refuses everything, never validates options.
export function bearerProvider(_opts: BearerOptions): PrincipalProvider {
  return {
    configured: true,
    identityFields: [],
    challenge: "",
    authenticate: async () => ({ refuse: "unauthorized" }),
  };
}
