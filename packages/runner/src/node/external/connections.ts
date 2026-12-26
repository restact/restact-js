// The executor server's upgrades and open WebSockets (ADR 0042 sections 2, 7 and 9). Node and ws call these handlers,
// so none of them may throw: an exception there ends the process and every call in it.
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { PendingEvent } from "../../events.ts";
import type { CallClock } from "../../external/carrier.ts";
import type { ForwardingPool } from "../../external/pool.ts";
import { createReceived, createUnsent, UNSENT_PER_CONNECTION } from "./budget.ts";
import { openConnection, type ServerConnection } from "./connection.ts";
import { judgeUpgrade, refusalBytes } from "./upgrade.ts";
import { CLOSE_TIMEOUT_MS, WS_OPTIONS, type WsServerClass, type WsSocket } from "./ws.ts";

export type OnUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
export type Connections = Readonly<{
  onUpgrade: OnUpgrade;
  counts: Readonly<{ open: number; refused: number }>;
  open(host: string): void; // from here on an upgrade for this Host can be taken
  shut(): void; // from here on every upgrade is refused
  drained(): Promise<void>; // resolves when no WebSocket is open
}>;

export function createConnections(o: {
  WebSocketServer: WsServerClass;
  pool: ForwardingPool;
  hello: Uint8Array;
  maxConnections: number;
  maxBufferedBytes: number;
  clock: CallClock;
  emit(e: PendingEvent): void;
}): Connections {
  const wss = new o.WebSocketServer(WS_OPTIONS);
  const received = createReceived(o.maxBufferedBytes);
  const unsent = createUnsent({
    perConnection: UNSENT_PER_CONNECTION,
    total: o.pool.maxProcesses * UNSENT_PER_CONNECTION,
  });
  let open = 0;
  let refused = 0;
  let host: string | undefined;
  let shut = false;
  let waiting: (() => void)[] = [];

  // No header's value goes into an event.
  const report = (kind: PendingEvent["kind"], classification: string): void => {
    try {
      o.emit({
        kind,
        slot: null,
        correlationId: null,
        classification,
        security: kind === "protocol-breach",
      });
    } catch {
      // a sink that throws ends nothing else
    }
  };

  // Destroyed once the answer is written, so a client that keeps its half open holds no descriptor.
  const refuse = (socket: Duplex, status: 403 | 404 | 503): void => {
    if (status !== 404) refused++;
    socket.on("finish", () => socket.destroy());
    socket.end(refusalBytes(status));
  };

  const taken = (ws: WsSocket): void => {
    let connection: ServerConnection | undefined;
    let closing: unknown;
    ws.on("close", () => {
      o.clock.clearTimeout(closing);
      connection?.closed();
      if (--open > 0) return;
      for (const resolve of waiting) resolve();
      waiting = [];
    });
    open++;
    ws.on("error", (e) => connection?.failed(e.code));
    ws.on("message", (data, isBinary) => connection?.message(data, isBinary));
    connection = openConnection({
      socket: {
        send: (part, sent) => ws.send(part, () => sent()),
        // ws's closeTimeout does not start once the client has ended its half, so the server keeps its own.
        close: (code) => {
          ws.close(code);
          closing = o.clock.setTimeout(() => ws.terminate(), CLOSE_TIMEOUT_MS);
        },
        terminate: () => ws.terminate(),
      },
      pool: o.pool,
      hello: o.hello,
      received,
      unsent,
      clock: o.clock,
      emit: o.emit,
    });
  };

  const onUpgrade: OnUpgrade = (req, socket, head) => {
    try {
      // First: Node has removed its own listener, and a socket error with none ends the process.
      socket.on("error", () => socket.destroy());
      // A front sends one request on a connection. An answer behind unwritten bytes may never finish, and nothing else
      // ends an upgraded socket.
      if (socket.writableLength > 0) return void socket.destroy();
      const { method, url, rawHeaders } = req;
      const verdict = judgeUpgrade({ method, url, rawHeaders }, host ?? "");
      if (verdict.k === "refuse" && verdict.status === 404) return refuse(socket, 404);
      // Until open() the expected Host may not be known.
      if (host === undefined) return refuse(socket, 503);
      if (verdict.k === "refuse") {
        report("protocol-breach", verdict.why);
        return refuse(socket, 403);
      }
      if (shut) return refuse(socket, 503);
      // ws calls taken in this turn, so the count is current for the next upgrade.
      if (open >= o.maxConnections) {
        report("start-failed", "server-full");
        return refuse(socket, 503);
      }
      wss.handleUpgrade(req, socket, head, taken);
    } catch {
      socket.destroy();
    }
  };

  return Object.freeze({
    onUpgrade,
    counts: Object.freeze({
      get open() {
        return open;
      },
      get refused() {
        return refused;
      },
    }),
    open(expected: string) {
      host = expected;
    },
    shut() {
      shut = true;
    },
    drained: () =>
      open === 0 ? Promise.resolve() : new Promise<void>((resolve) => waiting.push(resolve)),
  });
}
