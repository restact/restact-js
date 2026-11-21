import { serve } from "@hono/node-server";
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { restact } from "@restact/hono";
import { createPool } from "@restact/runner/node";
import { Hono } from "hono";
import { SignJWT } from "jose";

// A fresh key on every start, so the printed token stops working when the process ends.
const key = crypto.getRandomValues(new Uint8Array(32));

const core = createCore({
  basePath: "/restact",
  runner: createPool({ size: 2 }),
  ...memoryStore(),
  etagKey: crypto.getRandomValues(new Uint8Array(32)),
  principal: bearerProvider({ issuer: "local", audience: "restact", algorithms: ["HS256"], key }),
});

const app = new Hono();
app.all("/restact/*", restact(core));
serve({ fetch: app.fetch, port: 8787 });

const token = await new SignJWT()
  .setProtectedHeader({ alg: "HS256" })
  .setIssuer("local")
  .setAudience("restact")
  .setSubject("dev-user")
  .setExpirationTime("1h")
  .sign(key);
console.log(`listening on http://localhost:8787/restact\nTOKEN=${token}`);
