// Which HTTP upgrade requests the executor server takes (ADR 0042 sections 2 and 7). A web page can reach a loopback
// port and, through DNS rebinding, name the server.
import type { Listen } from "./options.ts";

export const EXECUTOR_PATH = "/restact-executor";

export type UpgradeHead = Readonly<{
  method: string | undefined;
  url: string | undefined;
  rawHeaders: readonly string[];
}>;
export type UpgradeVerdict =
  | { k: "ok" }
  | { k: "refuse"; status: 404 }
  | { k: "refuse"; status: 403; why: "origin" | "host" };

// The order is 404, then origin, then host. It reads rawHeaders because Node's headers object keeps only the first of
// two Host headers.
export function judgeUpgrade(h: UpgradeHead, expectedHost: string): UpgradeVerdict {
  const upgrades: string[] = [];
  const hosts: string[] = [];
  let browser = false;
  for (let i = 0; i + 1 < h.rawHeaders.length; i += 2) {
    const name = (h.rawHeaders[i] as string).toLowerCase();
    const value = h.rawHeaders[i + 1] as string;
    if (name === "upgrade") upgrades.push(value);
    else if (name === "host") hosts.push(value);
    else if (name === "origin" || name.startsWith("sec-fetch-")) browser = true;
  }
  const endpoint =
    h.method === "GET" &&
    h.url === EXECUTOR_PATH &&
    upgrades.length === 1 &&
    upgrades[0]?.toLowerCase() === "websocket";
  if (!endpoint) return { k: "refuse", status: 404 };
  if (browser) return { k: "refuse", status: 403, why: "origin" };
  if (hosts.length !== 1 || hosts[0] !== expectedHost) {
    return { k: "refuse", status: 403, why: "host" };
  }
  return { k: "ok" };
}

// The Host a front sends for this listener. A loopback port is the one the listener got.
export function expectedHost(at: Listen, address: string | { host: string; port: number }): string {
  if (at.k === "unix") return "restact-executor";
  if (typeof address === "string") {
    throw new Error("restact: a loopback listener has no port");
  }
  return (at.host === "::1" ? "[::1]" : at.host) + ":" + address.port;
}

const PHRASE = { 403: "Forbidden", 404: "Not Found", 503: "Service Unavailable" } as const;

export function refusalBytes(status: 403 | 404 | 503): Uint8Array {
  return new TextEncoder().encode(
    "HTTP/1.1 " +
      status +
      " " +
      PHRASE[status] +
      "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
  );
}
