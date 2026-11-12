import type { Core } from "@restact/core";
import type { Context } from "hono";

// ADR 0004: mounted at the core's basePath, e.g. app.all("/restact/*", restact(core)).
export function restact(_core: Core<Context>): (c: Context) => Promise<Response> {
  throw new Error("not implemented");
}
