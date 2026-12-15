// The probe's Node server of XW: ws 8.23.2 behind three listeners (127.0.0.1, ::1, a Unix socket). It records every
// upgrade request, so probe.ts can read the headers the Worker's fetch sent, and it serves the control path /__ctl/*.
// Run from the scratch directory, where ws is installed.

import http from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";

interface Sock {
  send(data: unknown, opts?: { binary?: boolean }): void;
  close(code?: number, reason?: string): void;
  on(event: string, fn: (...args: never[]) => void): void;
}
interface Wss {
  handleUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    cb: (ws: Sock) => void,
  ): void;
}
const { WebSocketServer } = createRequire(import.meta.url)("ws") as {
  WebSocketServer: new (opts: {
    noServer: boolean;
    perMessageDeflate: boolean;
    maxPayload: number;
  }) => Wss;
};

const MIB = 1024 * 1024;
const socketPath = process.argv[2];
if (!socketPath) throw new Error("usage: server.ts <unix socket path>");

const events: unknown[] = [];
const wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: 100 * MIB,
});

function onConnection(ws: Sock, mode: string, via: string): void {
  events.push({ ev: "open", via, mode });
  if (mode === "recv") {
    ws.send(Buffer.alloc(31 * MIB), { binary: true });
    setTimeout(() => ws.send(Buffer.alloc(33 * MIB), { binary: true }), 1000);
  }
  ws.on("message", ((data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
    const len = Array.isArray(data)
      ? data.reduce((n, b) => n + b.length, 0)
      : Buffer.isBuffer(data)
        ? data.length
        : data.byteLength;
    events.push({ ev: "msg", via, mode, isBinary, len });
    if (mode === "echo" || mode === "many") ws.send(data, { binary: isBinary });
    if (mode === "send") ws.send(`got ${len}`);
  }) as never);
  ws.on("close", ((code: number) => events.push({ ev: "close", via, mode, code })) as never);
  ws.on("error", ((e: Error) =>
    events.push({ ev: "wserror", via, mode, message: e.message })) as never);
}

function listener(via: string): http.Server {
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/__ctl/log") {
      res.end(JSON.stringify(events));
    } else if (url.pathname === "/__ctl/reset") {
      events.length = 0;
      res.end("{}");
    } else {
      events.push({ ev: "http", via, path: url.pathname });
      res.statusCode = 404;
      res.end();
    }
  });
  srv.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://x");
    events.push({ ev: "upgrade", via, path: url.pathname, headers: req.headers });
    if (url.pathname === "/restact-executor") {
      wss.handleUpgrade(req, socket, head, (ws) =>
        onConnection(ws, url.searchParams.get("mode") ?? "echo", via),
      );
    } else if (url.pathname === "/redirect") {
      socket.end(
        "HTTP/1.1 302 Found\r\nLocation: /restact-executor\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
      );
    } else {
      socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }
  });
  return srv;
}

const listen = (srv: http.Server, ...args: unknown[]): Promise<string | number | null> =>
  new Promise((resolve) => {
    srv.once("error", () => resolve(null));
    (srv.listen as (...a: unknown[]) => void)(...args, () => {
      const a = srv.address();
      resolve(typeof a === "object" && a ? a.port : (a ?? null));
    });
  });

const v4 = await listen(listener("v4"), 0, "127.0.0.1");
const v6 = await listen(listener("v6"), 0, "::1");
const un = await listen(listener("unix"), socketPath);
process.stdout.write(`${JSON.stringify({ v4, v6, unix: un !== null })}\n`);
process.on("SIGTERM", () => process.exit(0));
