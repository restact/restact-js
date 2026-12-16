// The server's ws check (ADR 0042 section 10): ws is the operator's install beside @restact/runner, and it is imported
// only after its package.json names a version that carries the GHSA-w7p6-25gg-jppr and GHSA-rx28-c24h-x234 fixes.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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
  try {
    // Resolved only after the version passes: a refused package's entry is never touched.
    const entry = req.resolve("ws");
    const mod = (await import(pathToFileURL(entry).href)) as {
      WebSocketServer?: unknown;
      default?: { WebSocketServer?: unknown };
    };
    const WebSocketServer = mod.WebSocketServer ?? mod.default?.WebSocketServer;
    return { ok: true, ws: { WebSocketServer }, version };
  } catch (e) {
    return missing(e instanceof Error ? e.message : undefined);
  }
}
