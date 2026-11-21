import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { restact } from "@restact/express";
import { createPool } from "@restact/runner/node";
import express from "express";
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

const app = express();
app.use("/restact", restact(core));
app.listen(8788);

const token = await new SignJWT()
  .setProtectedHeader({ alg: "HS256" })
  .setIssuer("local")
  .setAudience("restact")
  .setSubject("dev-user")
  .setExpirationTime("1h")
  .sign(key);
console.log(`listening on http://localhost:8788/restact\nTOKEN=${token}`);
