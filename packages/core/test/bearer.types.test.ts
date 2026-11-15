import { type BearerOptions, bearerProvider, type ClaimPath } from "../src/bearer.ts";

// Compile-time only (pnpm typecheck): a caller holding the wide options type must be able to call it.
export function wide(o: BearerOptions): ReturnType<typeof bearerProvider> {
  return bearerProvider(o);
}

// A readonly tuple is a valid claim path, and a mistyped key is a compile error.
export function paths(o: Omit<BearerOptions, "claims">): void {
  const p: ClaimPath = ["realm_access", "roles"] as const;
  bearerProvider({ ...o, claims: { roles: ["realm_access", "roles"] as const } });
  // @ts-expect-error `role` is not a claims key
  bearerProvider({ ...o, claims: { role: "x" } });
  void p;
}
