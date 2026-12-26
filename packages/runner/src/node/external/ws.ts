// The server's ws check (ADR 0042 section 10): ws is the operator's install beside @restact/runner, and it is imported
// only after its package.json names a version that carries the GHSA-w7p6-25gg-jppr and GHSA-rx28-c24h-x234 fixes.
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { MAX_MESSAGE_BYTES } from "../../external/stream.ts";
import type { ServerRefusal } from "./refusals.ts";

export const WS_RANGE = "^8.23.2";

export function wsVersionOk(v: string): boolean {
  const m = /^8\.(\d+)\.(\d+)$/.exec(v);
  if (m === null) return false;
  const minor = Number(m[1]);
  const patch = Number(m[2]);
  return minor > 23 || (minor === 23 && patch >= 2);
}

export type WsLoad =
  | { ok: true; ws: { WebSocketServer: unknown }; version: string }
  | { ok: false; refusal: ServerRefusal };

// ws is the operator's install and untyped here, so the parts the server uses are declared.
export type WsSocket = {
  send(data: Uint8Array, sent: (e?: Error) => void): void;
  close(code: number): void;
  terminate(): void;
  on(event: "message", fn: (data: Uint8Array, isBinary: boolean) => void): unknown;
  on(event: "error", fn: (e: Error & { code?: string }) => void): unknown;
  on(event: "close", fn: () => void): unknown;
};
export type WsOptions = Readonly<{
  noServer: true;
  perMessageDeflate: false;
  maxPayload: number;
  clientTracking: false;
  handleProtocols: () => false;
  closeTimeout: number;
  maxBufferedChunks: number;
  maxFragments: number;
  maxPendingAutoPongs: number;
}>;
export type WsServer = {
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    taken: (ws: WsSocket) => void,
  ): void;
};
export type WsServerClass = new (o: WsOptions) => WsServer;

export const CLOSE_TIMEOUT_MS = 5_000;
export const MAX_BUFFERED_CHUNKS = 4_096;
export const MAX_FRAGMENTS = 1_024;
export const MAX_PENDING_AUTO_PONGS = 8;
export const WS_OPTIONS: WsOptions = Object.freeze({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: MAX_MESSAGE_BYTES,
  clientTracking: false,
  // Otherwise ws selects the client's first subprotocol, which the front refuses.
  handleProtocols: () => false,
  // Bounds how long a client that never reads keeps unsent bytes after close. It does not cover a client that has ended
  // its half; connections.ts does.
  closeTimeout: CLOSE_TIMEOUT_MS,
  // Bounds the separate reads ws holds for one message.
  maxBufferedChunks: MAX_BUFFERED_CHUNKS,
  // Each fragment and each unsent pong costs memory that neither ledger counts.
  maxFragments: MAX_FRAGMENTS,
  maxPendingAutoPongs: MAX_PENDING_AUTO_PONGS,
});

async function versionOf(pkgPath: string): Promise<string> {
  try {
    const v: unknown = (JSON.parse(await readFile(pkgPath, "utf8")) as { version?: unknown })
      .version;
    return typeof v === "string" ? v : "unreadable";
  } catch {
    return "unreadable";
  }
}

// require.resolve cannot see a package whose package.json is not valid JSON, so the search path is walked by hand: such
// a package is present but unreadable (ws-version), not missing.
function packageJsonOf(req: NodeJS.Require): string | undefined {
  try {
    return req.resolve("ws/package.json");
  } catch {
    for (const dir of req.resolve.paths("ws") ?? []) {
      const p = join(dir, "ws", "package.json");
      if (existsSync(p)) return p;
    }
    return undefined;
  }
}

export async function loadWs(base: string | URL): Promise<WsLoad> {
  const where = String(base);
  const missing = (raw?: string): WsLoad => ({
    ok: false,
    refusal: { code: "ws-missing", values: { base: where }, ...(raw === undefined ? {} : { raw }) },
  });
  const req = createRequire(base);
  const pkgPath = packageJsonOf(req);
  if (pkgPath === undefined) return missing();
  const version = await versionOf(pkgPath);
  if (!wsVersionOk(version)) {
    return { ok: false, refusal: { code: "ws-version", values: { found: version } } };
  }
  let entry: string;
  try {
    // Resolved only after the version passes: a refused package's entry is never touched.
    entry = realpathSync(req.resolve("ws"));
    // The version was read from one package.json; the code imported must lie inside that same package, or a nearer
    // ws directory or ws.js could ride on a farther, allowed install.
    const dir = realpathSync(dirname(pkgPath)) + sep;
    if (!entry.startsWith(dir)) {
      return { ok: false, refusal: { code: "ws-version", values: { found: "unreadable" } } };
    }
  } catch (e) {
    return missing(e instanceof Error ? e.message : undefined);
  }
  try {
    const mod = (await import(pathToFileURL(entry).href)) as Record<string, unknown> & {
      default?: Record<string, unknown>;
    };
    // Real ws is CommonJS: module.exports is the WebSocket class with WebSocketServer (and Server) as properties.
    const WebSocketServer =
      mod.WebSocketServer ?? mod.default?.WebSocketServer ?? mod.Server ?? mod.default?.Server;
    // A ws that exports no server class cannot be used; it is reported as not importable.
    if (typeof WebSocketServer !== "function") return missing("ws exports no WebSocketServer");
    return { ok: true, ws: { WebSocketServer }, version };
  } catch (e) {
    return missing(e instanceof Error ? e.message : undefined);
  }
}
