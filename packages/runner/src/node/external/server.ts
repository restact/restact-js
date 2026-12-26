// The executor server's start (ADR 0042 sections 7 and 10): options, then the checks, then the pool, then the connection
// limits from that pool, then listen, then the socket's mode. Every dependency is injected so the order and each refusal
// are testable without a real pool.

import { readFileSync } from "node:fs";
import { chmod, lstat, readlink, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import * as gen from "../../../gen/integrity.js";
import type { StartForwardingPool } from "../../external/pool.ts";
import type { Containment } from "../../external/wire.ts";
import { integrityDigestOf } from "../../workerd/digest.ts";
import { checkOpenFiles } from "./open-files.ts";
import { checkServerOptions, connectionLimits, type Listen } from "./options.ts";
import { refuseServer, type ServerRefusal } from "./refusals.ts";
import { checkSocketWalk, gatherSocketWalk, type LstatRecord, type WalkFs } from "./socket-path.ts";
import { loadWs, type WsLoad } from "./ws.ts";

export type ExecutorServer = {
  readonly address: string | Readonly<{ host: string; port: number }>;
  readonly containment: Containment;
  readonly connections: Readonly<{ open: number; refused: number }>;
  close(): Promise<void>;
};
export type Listener = {
  address(): string | { host: string; port: number };
  close(): Promise<void>;
};
export type ServerDeps = {
  uid(): number;
  fs: WalkFs & { unlink(p: string): Promise<void>; chmod(p: string, mode: number): Promise<void> };
  probe(path: string, timeoutMs: number): Promise<"answers" | "silent">;
  loadWs(): Promise<WsLoad>;
  ownDigest(): Promise<{ recorded: string; computed: string }>;
  // The text of /proc/self/limits; it may throw.
  limits(): string;
  startPool: StartForwardingPool;
  listen(at: Listen, acceptCap: number): Promise<Listener>;
};

export const PROBE_MS = 1_000;

async function settle(...fns: (() => Promise<unknown>)[]): Promise<void> {
  for (const f of fns) await f().catch(() => {});
}

// Runs every close once, then surfaces the first failure so a pool that fails to close is not reported as closed.
async function closeAll(...fns: (() => Promise<unknown>)[]): Promise<void> {
  let failure: { e: unknown } | undefined;
  for (const f of fns) {
    try {
      await f();
    } catch (e) {
      failure ??= { e };
    }
  }
  if (failure !== undefined) throw failure.e;
}

export async function startServerWith(options: unknown, deps: ServerDeps): Promise<ExecutorServer> {
  const o = checkServerOptions(options);
  const refusals: ServerRefusal[] = [];
  const ws = await deps.loadWs();
  const digest = await deps.ownDigest();
  if (digest.recorded !== digest.computed) {
    refusals.push({
      code: "gen-hash",
      values: { recorded: digest.recorded, computed: digest.computed },
    });
  }
  const uid = deps.uid();
  const unix = o.listen.k === "unix" ? o.listen.path : undefined;
  let walkReal: string | undefined;
  let socketAt = "";
  let dirGid = -1;
  let existing: "none" | "own-socket" = "none";
  if (unix !== undefined) {
    const walk = await gatherSocketWalk(unix, deps.fs);
    const v = checkSocketWalk(walk, uid);
    refusals.push(...v.refusals);
    existing = v.existing;
    walkReal = walk.real;
    socketAt = walk.at.path;
    dirGid = (walk.passed.findLast((r) => r.path === walk.real) ?? walk.dir).gid;
  }
  if (!ws.ok) refusals.push(ws.refusal);
  if (refusals.length > 0) throw refuseServer(refusals);

  if (unix !== undefined && existing === "own-socket") {
    // A bounded connect tells a live server from a file a killed one left; only the dead one's file is removed.
    if ((await deps.probe(socketAt, PROBE_MS)) === "answers") {
      throw refuseServer([{ code: "socket-in-use", values: { path: unix } }]);
    }
    try {
      await deps.fs.unlink(socketAt);
    } catch (e) {
      // Gone between the probe and the unlink is the state we wanted.
      if ((e as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw e;
    }
  }

  const pool = await deps.startPool(o.pool, {
    extraReachTargets: walkReal === undefined ? [] : [walkReal],
  });
  let listener: Listener;
  try {
    const { acceptCap } = connectionLimits(o.maxConnections, pool);
    // Read after the pool has started, so the need is the one of the pool that runs.
    let limits: string | undefined;
    try {
      limits = deps.limits();
    } catch {
      limits = undefined;
    }
    const tooFew = checkOpenFiles(limits, { acceptCap, maxProcesses: pool.maxProcesses });
    if (tooFew !== undefined) throw refuseServer([tooFew]);
    listener = await deps.listen(o.listen, acceptCap);
  } catch (e) {
    await settle(() => pool.close());
    throw e;
  }
  const abort = async (e: unknown): Promise<never> => {
    await settle(
      () => listener.close(),
      () => pool.close(),
    );
    throw e;
  };
  if (unix !== undefined) {
    let bad: ServerRefusal | undefined;
    try {
      await deps.fs.chmod(socketAt, 0o660);
      const st: LstatRecord = await deps.fs.lstat(socketAt);
      // The socket must be this server's own, of mode 0660: anything else means the path was swapped under us.
      if (st.kind !== "socket" || st.uid !== uid || (st.mode & 0o7777) !== 0o660) {
        const what =
          st.kind !== "socket"
            ? "it is a " + st.kind
            : "uid " + st.uid + ", mode " + (st.mode & 0o7777).toString(8).padStart(4, "0");
        bad = { code: "socket-in-use", values: { path: unix, what } };
      }
      // The front's group reaches the socket through the directory's group, which only setgid hands on.
      else if (st.gid !== dirGid) bad = { code: "socket-group", values: { gid: st.gid, dirGid } };
    } catch (e) {
      return await abort(e);
    }
    if (bad !== undefined) return await abort(refuseServer([bad]));
  }

  let closing: Promise<void> | undefined;
  return Object.freeze({
    address: listener.address(),
    containment: pool.containment,
    // The connection counters arrive with the ws accept path.
    connections: Object.freeze({ open: 0, refused: 0 }),
    close: () =>
      (closing ??= closeAll(
        () => listener.close(),
        () => pool.close(),
      )),
  });
}

function recordOf(path: string, st: import("node:fs").Stats): LstatRecord {
  const kind = st.isDirectory()
    ? "dir"
    : st.isSymbolicLink()
      ? "link"
      : st.isSocket()
        ? "socket"
        : st.isFile()
          ? "file"
          : "other";
  return { path, kind, uid: st.uid, gid: st.gid, mode: st.mode & 0o7777 };
}

const defaultFs: ServerDeps["fs"] = {
  async lstat(path) {
    try {
      return recordOf(path, await lstat(path));
    } catch (e) {
      const errno = (e as NodeJS.ErrnoException).code ?? "unknown";
      return {
        path,
        kind: errno === "ENOENT" ? "missing" : "error",
        uid: 0,
        gid: 0,
        mode: 0,
        errno,
      };
    }
  },
  readlink: (p) => readlink(p),
  unlink: (p) => unlink(p),
  chmod: (p, m) => chmod(p, m),
};

// The connect is a parameter so a test can fake one that never answers.
export function probeWith(
  connectTo: (path: string) => Socket,
  path: string,
  timeoutMs: number,
): Promise<"answers" | "silent"> {
  return new Promise((resolve) => {
    const c: Socket = connectTo(path);
    // A connect that neither succeeds nor is refused in time is treated as a live server: the file stays.
    const timer = setTimeout(() => done("answers"), timeoutMs);
    const done = (r: "answers" | "silent"): void => {
      clearTimeout(timer);
      c.destroy();
      resolve(r);
    };
    c.on("connect", () => done("answers"));
    c.on("error", (e: NodeJS.ErrnoException) =>
      done(e.code === "ECONNREFUSED" || e.code === "ENOENT" ? "silent" : "answers"),
    );
  });
}

function defaultListen(at: Listen, acceptCap: number): Promise<Listener> {
  return new Promise((resolve, reject) => {
    // Until the ws upgrade path lands every plain request is a 404.
    const server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    server.maxConnections = acceptCap;
    server.once("error", reject);
    const ready = (): void => {
      server.off("error", reject);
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

export const defaultServerDeps: ServerDeps = {
  uid: () => process.getuid?.() ?? -1,
  fs: defaultFs,
  probe: (path, ms) => probeWith(connect, path, ms),
  loadWs: () => loadWs(import.meta.url),
  ownDigest: async () => ({
    recorded: gen.integrityDigest,
    computed: await integrityDigestOf(gen),
  }),
  limits: () => readFileSync("/proc/self/limits", "utf8"),
  startPool: () =>
    Promise.reject(
      new Error("restact: the executor server needs ADR 0024 slice 7's forwarding pool"),
    ),
  listen: defaultListen,
};

export function startServer(options: unknown): Promise<ExecutorServer> {
  return startServerWith(options, defaultServerDeps);
}
