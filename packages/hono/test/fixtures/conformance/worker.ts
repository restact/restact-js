// The conformance app in workerd on the external executor (ADR 0042). For the conformance leg only: /__leg answers
// without a token. The token key and the tenant key come from workerd's environment, so neither is written to disk or
// into a log line.
import { waitUntil } from "cloudflare:workers";
import type { ExternalDriverOptions } from "../../../../runner/src/external/options.ts";
import {
  createExternalHandler,
  type HandlerContext,
} from "../../../../runner/src/workerd/external.ts";
import { conformanceApp, type PassOptions } from "../../conformance/app.ts";

type Env = {
  EXECUTOR: NonNullable<ExternalDriverOptions["binding"]>;
  SECRET: string; // the token key, in hex
  TENANT_KEY: string;
  PASS: string; // PassOptions as JSON
};

// What the leg reads of an event; the executor's own text is not kept.
const events: { kind: string; classification: string; security: boolean; dropped: number }[] = [];

const bytes = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

// No `uncontained`: the driver has to refuse an uncontained server.
const handler = createExternalHandler<Env>((env) => ({
  driver: {
    binding: env.EXECUTOR,
    waitUntil,
    tenantKey: env.TENANT_KEY,
    onEvent: ({ kind, classification, security, dropped, fix }) => {
      events.push({ kind, classification, security, dropped });
      // With a subscriber the handler prints nothing, and the leg reads a refused start from this log.
      if (kind === "start-failed" && fix !== undefined) console.log(fix);
    },
  },
  app: (runner) => {
    const { app } = conformanceApp(runner, bytes(env.SECRET), JSON.parse(env.PASS) as PassOptions);
    return {
      fetch: (req, e, ctx) =>
        new URL(req.url).pathname === "/__leg"
          ? Response.json({ containment: runner.containment, events })
          : app.fetch(req, e as object, ctx),
    };
  },
}));

export default {
  fetch: (req: Request, env: Env, ctx: HandlerContext) => handler.fetch(req, env, ctx),
};
