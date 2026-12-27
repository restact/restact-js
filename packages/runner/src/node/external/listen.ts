// The executor server's HTTP listener (ADR 0042 sections 2 and 9): it answers 404 to every plain request and hands an
// upgrade on.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { OnUpgrade } from "./connections.ts";
import type { Listen } from "./options.ts";

// They bound a connection that has not upgraded.
export const LISTENER = {
  headersTimeout: 5_000,
  requestTimeout: 5_000,
  connectionsCheckingInterval: 1_000,
  maxHeaderSize: 16_384,
} as const;

export type Listener = {
  address(): string | { host: string; port: number };
  close(): Promise<void>;
};

export function listenAt(at: Listen, acceptCap: number, onUpgrade: OnUpgrade): Promise<Listener> {
  return new Promise((resolve, reject) => {
    const notFound = (_req: IncomingMessage, res: ServerResponse): void => {
      res.statusCode = 404;
      res.setHeader("Connection", "close");
      res.end();
    };
    const server = createServer(LISTENER, notFound);
    // Otherwise Node answers an unknown Expect itself and keeps the connection open.
    server.on("checkExpectation", notFound);
    server.maxConnections = acceptCap;
    server.on("connection", (socket) => socket.on("error", () => socket.destroy()));
    server.on("upgrade", (req, socket, head) => {
      try {
        onUpgrade(req, socket, head);
      } catch {
        socket.destroy();
      }
    });
    server.once("error", reject);
    const ready = (): void => {
      server.off("error", reject);
      // A later error, such as a failed accept, must not end the process.
      server.on("error", () => {});
      resolve({
        address() {
          const a = server.address();
          if (a === null) return "";
          if (typeof a === "string") return a;
          return { host: a.address, port: a.port };
        },
        close: () =>
          new Promise<void>((res) => {
            server.close(() => res());
            server.closeAllConnections();
          }),
      });
    };
    if (at.k === "unix") server.listen(at.path, ready);
    else server.listen(at.port, at.host, ready);
  });
}
