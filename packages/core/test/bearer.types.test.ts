import { type BearerOptions, bearerProvider } from "../src/bearer.ts";

// Compile-time only (pnpm typecheck): a caller holding the wide options type must be able to call it.
export function wide(o: BearerOptions): ReturnType<typeof bearerProvider> {
  return bearerProvider(o);
}
