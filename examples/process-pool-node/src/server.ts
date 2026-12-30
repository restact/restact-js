// biome-ignore lint/style/noRestrictedImports: the process pool runs on Node only, and so does this server.
import { exit } from "node:process";
import { serve } from "@hono/node-server";
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { restact } from "@restact/hono";
import { createProcessPool } from "@restact/runner/process";
import { Hono } from "hono";
import { SignJWT } from "jose";

// No option, so the pool is contained or it does not start. A refusal ends the server: falling back to another
// runner would run uploaded verbs with no sandbox around them.
const pool = await createProcessPool().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  exit(1);
});

// For local development only: a fresh key on every start, so a printed token dies with the process.
const key = crypto.getRandomValues(new Uint8Array(32));

const core = createCore({
  basePath: "/restact",
  runner: pool,
  ...memoryStore(),
  etagKey: crypto.getRandomValues(new Uint8Array(32)),
  principal: bearerProvider({ issuer: "local", audience: "restact", algorithms: ["HS256"], key }),
  // Strict object binding is the default here: a verb binds to an object that exists, and only an operator may
  // deploy at root scope (a verb on `{id}:name` or `:name`, which reaches every object).
  operator: (principal) => principal.sub === "dev-user",
});

const app = new Hono();
app.all("/restact/*", restact(core));
serve({ fetch: app.fetch, port: 8789, hostname: "127.0.0.1" });

const token = await new SignJWT()
  .setProtectedHeader({ alg: "HS256" })
  .setIssuer("local")
  .setAudience("restact")
  .setSubject("dev-user")
  .setExpirationTime("1h")
  .sign(key);
console.log(
  `listening on http://127.0.0.1:8789/restact\nCONTAINMENT=${JSON.stringify(pool.containment)}\nTOKEN=${token}`,
);
