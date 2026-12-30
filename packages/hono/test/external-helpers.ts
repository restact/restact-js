// What the X6f rows need beside the canned executor server (ADR 0042): the app's bundle, a gate the test holds, and
// workerd with both as bindings.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { build } from "esbuild";
import { socketParent } from "../../runner/test/external-e2e-helpers.ts";
import { ensureGen } from "../../runner/test/helpers.ts";
import { withWorkerd } from "../../runner/test/smoke/workerd-serve.ts";
import { HONO } from "./harness.ts";

let bundled: Promise<string> | undefined;
// Neutral platform and no node: shim, so a static import of node: anywhere in the app's closure fails the build.
export function bundleApp(): Promise<string> {
  bundled ??= (async () => {
    ensureGen();
    const out = await build({
      entryPoints: [join(import.meta.dirname, "fixtures/external/app.ts")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      external: ["cloudflare:*"],
      alias: {
        "@restact/core": join(import.meta.dirname, "../../core/src/index.ts"),
        hono: join(import.meta.dirname, "../node_modules", HONO),
      },
      logLevel: "silent",
    });
    return out.outputFiles[0]?.text as string;
  })();
  return bundled;
}

// Promise.withResolvers is past this repo's lib target.
export type Deferred = { promise: Promise<void>; resolve: () => void };
export function defer(): Deferred {
  let resolve = (): void => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type Parked = {
  held: Set<ServerResponse>;
  released: boolean;
  arrived: Deferred;
  ended: Deferred;
};
export type Gate = {
  path: string;
  waiting(key: string): Promise<void>; // a request for the key is held
  ended(key: string): Promise<void>; // the caller gave a held request up before its release
  release(key: string): void;
  end(): Promise<void>;
};

// GET /park/<key> is answered when the test releases the key.
export async function startGate(dir: string): Promise<Gate> {
  const keys = new Map<string, Parked>();
  const of = (key: string): Parked => {
    let p = keys.get(key);
    if (!p) {
      p = { held: new Set(), released: false, arrived: defer(), ended: defer() };
      keys.set(key, p);
    }
    return p;
  };
  const server = createServer((req, res) => {
    const p = of((req.url ?? "").replace(/^\/park\//, ""));
    if (p.released) return void res.end("go");
    p.held.add(res);
    res.on("close", () => {
      if (p.held.delete(res)) p.ended.resolve();
    });
    p.arrived.resolve();
  });
  const path = join(dir, "g.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return {
    path,
    waiting: (key) => of(key).arrived.promise,
    ended: (key) => of(key).ended.promise,
    release(key) {
      const p = of(key);
      p.released = true;
      for (const res of p.held) {
        p.held.delete(res);
        res.end("go");
      }
    },
    end: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// workerd with the app, the executor server's socket as EXECUTOR and the gate's as GATE, for as long as use() runs.
export async function withApp(
  o: { socketPath: string; gatePath: string; uncontained: boolean },
  use: (url: string) => Promise<void>,
): Promise<void> {
  const parent = socketParent();
  assert.ok("dir" in parent, "skip" in parent ? parent.skip : "");
  const root = mkdtempSync(join(parent.dir, "restact-x6-app-"));
  try {
    writeFileSync(join(root, "worker.js"), await bundleApp());
    const unix = (name: string, path: string) =>
      `(name = "${name}", external = (address = "unix:${path}", http = ()))`;
    let failure: unknown;
    const code = await withWorkerd(
      root,
      [["worker.js", "esModule"]],
      async (port) => {
        try {
          await use(`http://127.0.0.1:${port}`);
          return true;
        } catch (e) {
          failure = e;
          return false;
        }
      },
      {
        bindings: [
          '(name = "EXECUTOR", service = "restact-executor")',
          '(name = "GATE", service = "gate")',
          `(name = "UNCONTAINED", text = "${o.uncontained}")`,
        ].join(", "),
        services: [unix("restact-executor", o.socketPath), unix("gate", o.gatePath)].join(", "),
        timeoutMs: 180_000,
      },
    );
    if (failure !== undefined) throw failure;
    assert.equal(code, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
