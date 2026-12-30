// The one app every leg serves (ADR 0008, "The harness"). No `node:` import, here or in anything it imports: a Worker
// loads it too.
import { Hono } from "hono";
import { bearerProvider } from "../../../core/src/bearer.ts";
import {
  type CoreOptions,
  createCore,
  memoryLedger,
  memorySecrets,
  memoryStore,
  type ObjectStore,
} from "../../../core/src/index.ts";
import { restact } from "../../src/index.ts";

export const ISSUER = "restact-conformance";
export const AUDIENCE = "restact-js";
// The one subject the core's `operator` predicate admits: root-scope verbs (ADR 0027 section 2) need it, and nothing
// else in the run holds it.
export const OPERATOR_SUBJECT = "restact-operator";
export const BASE = "/restact";
export const WEBHOOK_MOUNT = "ws/{id}/secrets/{id}";

// What differs between the passes; JSON values only.
export type PassOptions = {
  httpVerbs?: NonNullable<CoreOptions["httpVerbs"]>;
  accessors?: NonNullable<CoreOptions["accessors"]>;
  webhooks?: boolean;
};

export function conformanceApp(
  runner: CoreOptions["runner"],
  secret: Uint8Array,
  opts: PassOptions,
): { app: Hono; objects: ObjectStore } {
  const { objects, verbs, artifacts } = memoryStore();
  const core = createCore({
    basePath: BASE,
    runner,
    etagKey: "k".repeat(32),
    // The MCP checks run only with verb-http-handler (ADR 0017), so the second pass turns `httpVerbs` on.
    mcp: true,
    ...(opts.httpVerbs ? { httpVerbs: opts.httpVerbs } : {}),
    // The third pass (ADR 0039).
    ...(opts.accessors ? { accessors: opts.accessors } : {}),
    // ADR 0032: the webhook checks need a secrets mount and a durable ledger. The mount's shape is what the harness's
    // WEBHOOK_SECRET_PATH names. The ledger is in memory and one run is one process, so the durability the core asks
    // for (a restart keeps it) is claimed, not kept.
    ...(opts.webhooks
      ? {
          secrets: { mounts: [WEBHOOK_MOUNT], backend: memorySecrets() },
          webhooks: { ledger: { ...memoryLedger(), durable: true } },
        }
      : {}),
    objects,
    verbs,
    artifacts,
    // Strict, the default under authentication (ADR 0027): the checks that deploy create their own anchors. The
    // root-scope gate applies in both modes, so only the operator subject may deploy at root scope.
    objectBinding: "strict",
    // ADR 0038: advertise runs-as-owner in every pass so discovery and the owner-run checks see it.
    runsAsOwner: true,
    // ADR 0029 section 8: the core honors Idempotency-Key and advertises `idempotency-key`, so REC/IDEM-01 runs.
    idempotency: { ledger: memoryLedger() },
    // ADR 0028: pairwise subjects, so the IDENT/* checks run instead of skipping on a missing feature. The key is fresh
    // per run; nothing in the run compares identifiers across runs.
    identity: { pairwiseKey: crypto.getRandomValues(new Uint8Array(32)) },
    operator: (p) => p.sub === OPERATOR_SUBJECT,
    principal: bearerProvider({
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["HS256"],
      key: secret,
    }),
  });
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return { app, objects };
}
