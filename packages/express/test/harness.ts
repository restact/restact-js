import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import type { Core, Principal, PrincipalProvider } from "@restact/core";
import express from "express";
import express4 from "express-4";
// Source, not the package: the adapter's own tests must not depend on the core's dist being built.
import { createCore, memoryStore } from "../../core/src/index.ts";
import { restact } from "../src/index.ts";

export const BASE = "/restact";
// Both majors, since Express 4 differs in body-parser, rejected handlers and routing (design D7).
export const MAJORS = [
  ["express 5", express],
  ["express 4", express4 as unknown as typeof express],
] as const;
export type Express = typeof express;

const ALICE: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };

// A runner that echoes its input bytes, so a body's journey through the adapter is visible in the verb's output.
const echoRunner = {
  invoke: (_src: string, input: Uint8Array) => Promise.resolve({ ok: true as const, value: input }),
};

export type Rig = ReturnType<typeof rig>;
export type Fetch = Core["fetch"];

// A real core wrapped so each test sees what the adapter handed core.fetch (callers assert through `fetched`, so a
// rename of the seam fails them loudly). `pre` mounts middleware (body parsers, CORS stand-ins) before the adapter;
// `stub` replaces the core's answer where the real core cannot produce the case.
export function rig(
  ex: Express,
  mount: "base" | "root" | "router" = "base",
  o: { pre?: (app: express.Express) => void; stub?: Fetch } = {},
) {
  const m = memoryStore();
  const hosts: unknown[] = [];
  const principal: PrincipalProvider = {
    configured: true,
    identityFields: ["authorization"],
    challenge: 'Bearer realm="restact"',
    authenticate: (_req, host) => {
      hosts.push(host);
      return Promise.resolve({ principal: ALICE });
    },
  };
  const base = mount === "router" ? `/api${BASE}` : BASE;
  const real = createCore({
    basePath: base,
    runner: echoRunner,
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal,
  });
  const fetched: { request: Request; target: string | null; bodyUsed: boolean; host: unknown }[] =
    [];
  const core: Core = {
    ...real,
    fetch(request, host, target) {
      fetched.push({ request, target, bodyUsed: request.bodyUsed, host });
      return (o.stub ?? real.fetch)(request, host, target);
    },
  };
  const app: express.Express = ex();
  o.pre?.(app);
  const errors: unknown[] = [];
  if (mount === "root") app.use(restact(core));
  else if (mount === "router") {
    const router = ex.Router();
    router.use(BASE, restact(core));
    app.use("/api", router);
  } else app.use(BASE, restact(core));
  // Collects what the adapter hands to next(err), so a rejection is observable instead of a hung request.
  app.use(
    (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      errors.push(err);
      res.status(599).type("text/plain").send("app error handler");
    },
  );
  return { app, real, fetched, hosts, errors, base };
}

export async function listen(app: express.Express) {
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

// Bytes on the wire exactly as written, so no client normalizes the target or fixes the Host lines.
export function raw(
  port: number,
  lines: string[],
  tail = "",
): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = connect(port, "127.0.0.1", () =>
      sock.write(`${lines.join("\r\n")}\r\n\r\n${tail}`),
    );
    sock.on("data", (d) => chunks.push(d));
    sock.on("error", reject);
    // A server that never closes fails the test instead of hanging it.
    sock.setTimeout(5000, () => sock.destroy(new Error("no response within 5 s")));
    sock.on("close", () => {
      const text = Buffer.concat(chunks).toString("latin1");
      const [head = "", ...rest] = text.split("\r\n\r\n");
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1]);
      if (!(status > 0)) return reject(new Error(`no HTTP status line in: ${text}`));
      resolve({ status, head, body: rest.join("\r\n\r\n") });
    });
  });
}

export const problemCode = (body: string) =>
  (JSON.parse(body) as { restact_code?: string }).restact_code;

// Deploys a verb as alice over HTTP, insisting on 201.
export async function deploy(
  origin: string,
  route: string,
  kind: "action" | "function" = "action",
  base = BASE,
) {
  const res = await fetch(
    `${origin}${base}/v1/modules?verb=${encodeURIComponent(route)}&kind=${kind}&produces=application%2Foctet-stream`,
    {
      method: "POST",
      headers: { "content-type": "text/javascript" },
      body: "export default () => 1",
    },
  );
  assert.equal(res.status, 201, await res.clone().text());
}

// Polls for something that happens after the response (the rest of a body drained), failing loudly on timeout.
export async function until(cond: () => boolean, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
