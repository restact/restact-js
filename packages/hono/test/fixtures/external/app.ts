// The app of X6f (ADR 0042), bundled for workerd: createCore and the Hono adapter on the external executor, with a memory
// store and three wrappers for the tests. It reads no node: module. For tests only: the keys, the principal header, the
// switch for uncontained and the /__test routes have no place in an app.
import { waitUntil } from "cloudflare:workers";
import { createCore, memoryStore, type PrincipalProvider } from "@restact/core";
import { Hono } from "hono";
import type { ExternalDriverOptions } from "../../../../runner/src/external/options.ts";
import {
  createExternalHandler,
  type HandlerContext,
} from "../../../../runner/src/workerd/external.ts";
import { restact } from "../../../src/index.ts";

type Env = {
  EXECUTOR: NonNullable<ExternalDriverOptions["binding"]>;
  GATE: { fetch(url: string, init?: { signal?: AbortSignal }): Promise<Response> };
  UNCONTAINED: string;
};

const events: unknown[] = [];
let miss = false;

// Two principals, chosen by a header that only a test would trust.
const principal: PrincipalProvider<unknown> = {
  configured: true,
  identityFields: ["x-test-user"],
  challenge: 'Bearer realm="restact"',
  authenticate: async (req) => {
    const user = req.headers.get("x-test-user");
    const sub = user === "alice" || user === "bob" ? user : null;
    return { principal: { sub, roles: [], groups: [], scopes: [], claims: new Map() } };
  },
};

const handler = createExternalHandler<Env>((env) => ({
  driver: {
    binding: env.EXECUTOR,
    waitUntil,
    tenantKey: "k".repeat(32),
    uncontained: env.UNCONTAINED === "true",
    onEvent: (e) => events.push(e),
  },
  app: (runner) => {
    const m = memoryStore();
    // Not sync: a read of /park/<key> waits for the test.
    const { sync: _sync, ...held } = m.objects;
    const objects: typeof m.objects = {
      ...held,
      getObject: async (path, opts) => {
        if (path.startsWith("/park/")) {
          const init = opts?.signal ? { signal: opts.signal } : {};
          await (await env.GATE.fetch(`http://gate${path}`, init)).arrayBuffer();
        }
        return m.objects.getObject(path, opts);
      },
    };
    const core = createCore({
      basePath: "",
      runner,
      objects,
      // Strict binding wants the very store the core is given.
      verbs: { ...m.verbs, anchors: objects },
      artifacts: {
        get: async (key, opts) => (miss ? undefined : m.artifacts.get(key, opts)),
        put: (key, bytes, opts) => m.artifacts.put(key, bytes, opts),
      },
      principal,
      mcp: true,
      etagKey: "e".repeat(32),
    });
    const app = new Hono();
    app.all("*", restact(core));
    return { fetch: (req, e, ctx) => app.fetch(req, e as object, ctx) };
  },
}));

export default {
  async fetch(req: Request, env: Env, ctx: HandlerContext) {
    const url = new URL(req.url);
    // Outside the handler, so they answer when the driver was refused too.
    if (url.pathname === "/__test/events") return Response.json(events);
    if (url.pathname === "/__test/miss") {
      miss = url.searchParams.get("on") === "1";
      return new Response(null, { status: 204 });
    }
    return handler.fetch(req, env, ctx);
  },
};
