import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import type { Core, Principal, PrincipalProvider } from "@restact/core";
import express from "express";
import express4 from "express-4";
// Source, so the rig's core is the code under test.
import { createCore, memoryStore } from "../../core/src/index.ts";
import { ensureAnchor } from "../../core/test/helpers.ts";
import { restact } from "../src/index.ts";

export const BASE = "/restact";
// Both majors, since Express 4 differs in body-parser, rejected handlers and routing (ADR 0004).
export const MAJORS = [
  ["express 5", express],
  ["express 4", express4 as unknown as typeof express],
] as const;
export type Express = typeof express;

const ALICE: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };

// A runner that echoes its input bytes, so a body's journey through the adapter is visible in the verb's output.
const echoRunner = {
  preempts: true,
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
  o: {
    pre?: (app: express.Express) => void;
    stub?: Fetch;
    mcp?: boolean;
    // #240: the request deadline, for the cells that stall a body.
    requestTimeoutMs?: number;
    // ADR 0036: the admission option, passed through untyped until CoreOptions names it.
    admission?: unknown;
  } = {},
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
    etagKey: "k".repeat(32),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal,
    ...(o.mcp ? { mcp: true } : {}),
    ...(o.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: o.requestTimeoutMs }),
    ...(o.admission === undefined ? {} : ({ admission: o.admission } as object)),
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
  // Creates an anchor object as alice straight in the store, for the setups where a body parser makes the
  // data-plane PUT of ensureAnchor impossible.
  const seedAnchor = async (path: string) => {
    await m.objects.putObject?.(path, { owner: ALICE.sub, members: {} } as never, null);
  };
  return { app, real, fetched, hosts, errors, base, seedAnchor };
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

// Decodes a chunked body; `end` is the index just past the terminating chunk, or -1 while it is incomplete. A body
// cut short (a stream that errored) yields what arrived, so callers can still assert on it.
function dechunk(text: string): { body: string; end: number } {
  let body = "";
  let i = 0;
  for (;;) {
    const eol = text.indexOf("\r\n", i);
    const size = eol < 0 ? Number.NaN : Number.parseInt(text.slice(i, eol), 16);
    if (Number.isNaN(size)) return { body, end: -1 };
    if (size === 0) return { body, end: text.indexOf("\r\n", eol + 2) < 0 ? -1 : eol + 4 };
    body += text.slice(eol + 2, eol + 2 + size);
    if (text.length < eol + 4 + size) return { body, end: -1 };
    i = eol + 4 + size;
  }
}
const isChunked = (head: string) => /^transfer-encoding:\s*chunked/im.test(head);

// Bytes on the wire exactly as written, so no client normalizes the target or fixes the Host lines. `body` is
// de-chunked; `wire` is the undecoded bytes for tests that assert on chunk framing.
export function raw(
  port: number,
  lines: string[],
  tail = "",
  ms = 5000,
): Promise<{ status: number; head: string; body: string; wire: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = connect(port, "127.0.0.1", () =>
      sock.write(`${lines.join("\r\n")}\r\n\r\n${tail}`),
    );
    sock.on("data", (d) => chunks.push(d));
    sock.on("error", reject);
    // A server that never closes fails the test instead of hanging it.
    sock.setTimeout(ms, () => sock.destroy(new Error(`no response within ${ms} ms`)));
    sock.on("close", () => {
      const text = Buffer.concat(chunks).toString("latin1");
      const [head = "", ...rest] = text.split("\r\n\r\n");
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1]);
      if (!(status > 0)) return reject(new Error(`no HTTP status line in: ${text}`));
      const wire = rest.join("\r\n\r\n");
      resolve({ status, head, body: isChunked(head) ? dechunk(wire).body : wire, wire });
    });
  });
}

// Sends each request on ONE keep-alive socket, reading a whole response before the next goes out, so a leftover
// byte of an earlier body would corrupt a later response.
export function exchange(
  port: number,
  requests: (string | Buffer)[],
  ms = 5000,
): Promise<{ status: number; head: string; body: string }[]> {
  return new Promise((resolve, reject) => {
    const out: { status: number; head: string; body: string }[] = [];
    let buf = "";
    const sock = connect(port, "127.0.0.1", () => sock.write(requests[0] as string));
    sock.setTimeout(ms, () => sock.destroy(new Error(`no response within ${ms} ms`)));
    sock.on("error", reject);
    sock.on(
      "close",
      () => out.length < requests.length && reject(new Error(`closed after ${out.length}`)),
    );
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      const hend = buf.indexOf("\r\n\r\n");
      if (hend < 0) return;
      const head = buf.slice(0, hend);
      const rest = buf.slice(hend + 4);
      let body: string;
      let used: number;
      if (isChunked(head)) {
        const d = dechunk(rest);
        if (d.end < 0) return;
        ({ body } = d);
        used = d.end;
      } else {
        const len = Number(/^content-length:\s*(\d+)/im.exec(head)?.[1] ?? 0);
        if (rest.length < len) return;
        body = rest.slice(0, len);
        used = len;
      }
      out.push({ status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1]), head, body });
      buf = rest.slice(used);
      const next = requests[out.length];
      if (next === undefined) {
        sock.destroy();
        resolve(out);
      } else sock.write(next);
    });
  });
}

export const problemCode = (body: string) =>
  (JSON.parse(body) as { restact_code?: string }).restact_code;

// With Content-Length the server must refuse before the upload starts. Writing the whole
// body at once can race the close and give the client EPIPE before it reads the 413.
// Also exceed the limit by one byte without declaring it, so the server must read the body.
export async function checkOversize(
  port: number,
  path: string,
  headers: string[],
  declared: number,
  streamed: Buffer,
) {
  const head = [`POST ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, ...headers].join("\r\n");
  const [early] = await exchange(port, [`${head}\r\nContent-Length: ${declared}\r\n\r\n`]);
  assert.equal(early?.status, 413);
  assert.equal(problemCode(early?.body ?? ""), "payload-too-large");
  assert.match(early?.head ?? "", /^connection: close/im);

  const [late] = await exchange(port, [
    Buffer.concat([
      Buffer.from(
        `${head}\r\nTransfer-Encoding: chunked\r\n\r\n${streamed.length.toString(16)}\r\n`,
      ),
      streamed,
      Buffer.from("\r\n0\r\n\r\n"),
    ]),
  ]);
  assert.equal(late?.status, 413);
  assert.equal(problemCode(late?.body ?? ""), "payload-too-large");
}

// Creates the anchor object a deploy of `route` needs under strict binding (ADR 0027), as alice.
export const anchored = (origin: string, route: string, base = BASE) =>
  ensureAnchor((path, init) => fetch(`${origin}${base}${path}`, init), route);

// Deploys a verb as alice over HTTP, insisting on 201.
export async function deploy(
  origin: string,
  route: string,
  kind: "action" | "function" = "action",
  base = BASE,
  anchor = true,
) {
  if (anchor) await anchored(origin, route, base);
  const res = await fetch(
    `${origin}${base}/act/modules?verb=${encodeURIComponent(route)}&kind=${kind}&produces=application%2Foctet-stream`,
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

// Writes a request head that declares a 1 MiB body, sends 16 bytes of it and stops, and answers the status of the
// first response line plus when the server closed the socket (-1: it did not within `ms`). Status 0 means no response
// arrived within `ms`, a backstop that fails a missing deadline and is never what ends the request.
export function stalled(
  port: number,
  method: string,
  path: string,
  ms = 5000,
): Promise<{ status: number; closeAt: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const out = { status: 0, closeAt: -1 };
    let got = "";
    const sock = connect(port, "127.0.0.1", () => {
      sock.write(
        `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 1048576\r\n\r\n`,
      );
      sock.write(Buffer.alloc(16));
    });
    let timer: NodeJS.Timeout | undefined;
    let finished = false;
    const finish = () => {
      finished = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(out);
    };
    sock.on("error", () => {});
    sock.on("data", (d) => {
      got += d.toString("latin1");
      const m = /^HTTP\/1\.1 (\d{3})/.exec(got);
      // A response has arrived; give the server up to 1.5 s more to close, which discard's 500 ms bound must beat.
      if (m && out.status === 0) {
        out.status = Number(m[1]);
        timer = setTimeout(finish, 1500);
      }
    });
    sock.on("close", () => {
      // The close this helper causes itself is not the server's.
      if (finished) return;
      out.closeAt = Date.now() - t0;
      finish();
    });
    timer = setTimeout(finish, ms);
  });
}
