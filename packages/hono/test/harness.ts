import assert from "node:assert/strict";
import { createServer as createHttpServer, type Server } from "node:http";
import type { createServer as createHttp2Server, Http2Server } from "node:http2";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { getRequestListener, RequestError, serve } from "@hono/node-server";
import type { Core, Principal, PrincipalProvider } from "@restact/core";
import { Hono } from "hono";
// Source, not the package: the core is unbuilt when tests run, and the adapter itself imports only its types.
import { createCore, memoryStore } from "../../core/src/index.ts";
import { ensureAnchor } from "../../core/test/helpers.ts";
import { restact } from "../src/index.ts";

export const BASE = "/restact";
// The installed directory of the Hono under test (scripts/hono5.ts), for the tests that bundle or link it by path.
export const HONO = process.env.RESTACT_TEST_HONO ?? "hono";
const ALICE: Principal = {
  sub: "alice",
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
};

// A runner that echoes its input bytes, so a body's journey through the adapter is visible in the verb's output.
const echoRunner = {
  preempts: true,
  invoke: (_src: string, input: Uint8Array) => Promise.resolve({ ok: true as const, value: input }),
};

export type Rig = ReturnType<typeof rig>;

// A real core wrapped so each test sees what the adapter handed core.fetch (the intercept is asserted by the
// callers through `fetched`, so a rename of the seam fails them loudly).
export function rig(
  mount: "base" | "all" = "base",
  mcp = false,
  // Core options the rig does not set itself, such as `requestTimeoutMs` (#240).
  extra: { requestTimeoutMs?: number; admission?: unknown } = {},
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
  const real = createCore({
    basePath: BASE,
    runner: echoRunner,
    etagKey: "k".repeat(32),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal,
    ...(mcp ? { mcp: true } : {}),
    ...(extra as object),
  });
  const fetched: { request: Request; target: string | null; bodyUsed: boolean }[] = [];
  const core: Core = {
    ...real,
    fetch(request, host, target) {
      fetched.push({ request, target, bodyUsed: request.bodyUsed });
      return real.fetch(request, host, target);
    },
  };
  const app = new Hono();
  app.all(mount === "base" ? `${BASE}/*` : "*", restact(core));
  return { app, real, fetched, hosts };
}

// The error handler the README shows; node.test.ts compares the two texts.
const errorHandler = (error: unknown) => {
  if (error instanceof RequestError) {
    return Response.json(
      { type: "about:blank", title: "Invalid input", status: 400, restact_code: "invalid-input" },
      { status: 400, headers: { "content-type": "application/problem+json" } },
    );
  }
  console.error(error);
  return new Response(null, { status: 500 });
};

// `problems` builds the server the README shows in place of serve(), so the server's own refusals carry the core's code.
export async function listen(
  app: Pick<Hono, "fetch">,
  { createServer, problems }: { createServer?: typeof createHttp2Server; problems?: boolean } = {},
) {
  const server = await new Promise<Server | Http2Server>((resolve) => {
    const s = problems
      ? createHttpServer(
          getRequestListener(app.fetch, { errorHandler, hostname: "127.0.0.1" }),
        ).listen(0, "127.0.0.1", () => resolve(s as Server))
      : serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1", createServer }, () =>
          resolve(s as Server | Http2Server),
        );
  });
  const { port } = server.address() as AddressInfo;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

// Bytes on the wire exactly as written, so no client normalizes the target or fixes the Host lines.
export function raw(
  port: number,
  lines: string[],
): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = connect(port, "127.0.0.1", () => sock.write(`${lines.join("\r\n")}\r\n\r\n`));
    sock.on("data", (d) => chunks.push(d));
    sock.on("error", reject);
    // A server that never closes fails the test instead of hanging it.
    sock.setTimeout(5000, () => sock.destroy(new Error("no response within 5 s")));
    sock.on("close", () => {
      const text = Buffer.concat(chunks).toString("latin1");
      const [head = "", ...rest] = text.split("\r\n\r\n");
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]);
      if (!(status > 0)) return reject(new Error(`no HTTP status line in: ${text}`));
      resolve({ status, head, body: rest.join("\r\n\r\n") });
    });
  });
}

export const problemCode = (body: string) =>
  (JSON.parse(body) as { restact_code?: string }).restact_code;

// Creates the anchor object a deploy of `route` needs under strict binding (ADR 0027), as alice.
export const anchored = (origin: string, route: string) =>
  ensureAnchor((path, init) => fetch(`${origin}${BASE}${path}`, init), route);

// Deploys a verb as alice over the Hono app, insisting on 201.
export async function deploy(origin: string, route: string, produces = "application/octet-stream") {
  await anchored(origin, route);
  const res = await fetch(
    `${origin}${BASE}/act/modules?verb=${encodeURIComponent(route)}&kind=action&produces=${encodeURIComponent(produces)}`,
    {
      method: "POST",
      headers: { "content-type": "text/javascript" },
      body: "export default () => 1",
    },
  );
  assert.equal(res.status, 201, await res.clone().text());
}

// Writes a request head that declares a 1 MiB body and never sends it, and answers the status of the first response
// line, or 0 if none arrives within `ms` (a backstop that fails a missing deadline; it is never what ends the request).
export function stalled(port: number, method: string, path: string, ms = 5000): Promise<number> {
  return new Promise((resolve) => {
    let got = "";
    const sock = connect(port, "127.0.0.1", () =>
      sock.write(
        `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 1048576\r\n\r\n`,
      ),
    );
    const done = (n: number) => {
      sock.destroy();
      resolve(n);
    };
    sock.on("error", () => done(0));
    sock.on("data", (d) => {
      got += d.toString("latin1");
      const m = /^HTTP\/1\.1 (\d{3})/.exec(got);
      if (m) done(Number(m[1]));
    });
    sock.setTimeout(ms, () => done(0));
  });
}

// The head of the first response on a fresh connection, after writing `head` and then `body` in full.
export function firstHead(
  port: number,
  head: string[],
  body: string | Uint8Array,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = "";
    const sock = connect(port, "127.0.0.1", () => {
      sock.write(`${head.join("\r\n")}\r\n\r\n`);
      if (body.length) sock.write(body);
    });
    sock.setEncoding("latin1");
    sock.on("data", (s: string) => {
      got += s;
      const end = got.indexOf("\r\n\r\n");
      if (end >= 0) {
        sock.destroy();
        resolve(got.slice(0, end));
      }
    });
    // The server may reset a connection whose body it left unread; the head has arrived by then or the test fails.
    sock.on("error", () => {});
    sock.on("close", () =>
      reject(new Error(`closed before a response head: ${JSON.stringify(got)}`)),
    );
    sock.setTimeout(5000, () => sock.destroy());
  });
}
