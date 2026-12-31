// The executor server's start and close (ADR 0042 sections 7 and 10): options, then the checks, then the pool, then the
// connection limits from that pool, then listen, then the socket's mode, then upgrades are taken. Every dependency is
// injected so the order and each refusal are testable without a real pool.

import { readFileSync } from "node:fs";
import { chmod, lstat, readlink, unlink } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import * as gen from "../../../gen/integrity.js";
import { runnerVersion } from "../../../gen/version.js";
import { createEmitter } from "../../events.ts";
import type { ForwardingPool, StartForwardingPool } from "../../external/pool.ts";
import { type Containment, encodeServerHello, WIRE } from "../../external/wire.ts";
import type { Encoded } from "../../process/frames.ts";
import { integrityDigestOf } from "../../workerd/digest.ts";
import { startForwardingPool } from "../process/pool.ts";
import { type Connections, createConnections, type OnUpgrade } from "./connections.ts";
import { type Listener, listenAt } from "./listen.ts";
import { checkOpenFiles } from "./open-files.ts";
import { checkServerOptions, connectionLimits, type Listen } from "./options.ts";
import { refuseServer, type ServerRefusal } from "./refusals.ts";
import { checkSandbox, readSandboxSources, type SandboxSource } from "./sandbox.ts";
import { checkSocketWalk, gatherSocketWalk, type LstatRecord, type WalkFs } from "./socket-path.ts";
import { expectedHost } from "./upgrade.ts";
import { loadWs, type WsLoad, type WsServerClass } from "./ws.ts";

export type { Listener } from "./listen.ts";

export type ExecutorServer = {
  readonly address: string | Readonly<{ host: string; port: number }>;
  readonly containment: Containment;
  readonly connections: Readonly<{ open: number; refused: number }>;
  close(): Promise<void>;
};
export type ServerDeps = {
  uid(): number;
  euid(): number;
  fs: WalkFs & { unlink(p: string): Promise<void>; chmod(p: string, mode: number): Promise<void> };
  probe(path: string, timeoutMs: number): Promise<"answers" | "silent">;
  loadWs(): Promise<WsLoad>;
  ownDigest(): Promise<{ recorded: string; computed: string }>;
  // The text of /proc/self/limits; it may throw.
  limits(): string;
  // What bubblewrap binds into a child, read for the Unix form only.
  sandboxSources(): readonly SandboxSource[];
  startPool: StartForwardingPool;
  listen(at: Listen, acceptCap: number, onUpgrade: OnUpgrade): Promise<Listener>;
};

export const PROBE_MS = 1_000;

export function serverHello(pool: ForwardingPool, transport: "unix" | "loopback"): Encoded {
  return encodeServerHello({
    wire: WIRE,
    runnerVersion,
    auth: "none",
    transport,
    pin: gen.pin,
    integrityDigest: gen.integrityDigest,
    memoryLimitBytes: pool.memoryLimitBytes,
    maxMemoryBytes: pool.wasmVerbs.maxMemoryBytes,
    maxComponentBytes: pool.wasmVerbs.maxComponentBytes,
    maxOutputBytes: pool.maxOutputBytes,
    containment: pool.containment,
  });
}

async function failureOf(f: () => Promise<unknown>): Promise<{ e: unknown } | undefined> {
  try {
    await f();
    return undefined;
  } catch (e) {
    return { e };
  }
}

// Every step runs although an earlier one fails; the listener's failure is reported before the pool's.
async function closeServer(
  listener: Listener,
  pool: ForwardingPool,
  connections: Connections,
  emitter: { close(): void },
): Promise<void> {
  connections.shut();
  // Started now and awaited last: http.Server.close calls back only when the upgraded sockets are gone.
  const listening = new Promise<void>((resolve) => resolve(listener.close()));
  listening.catch(() => {});
  const pooled = await failureOf(() => pool.close());
  await connections.drained();
  const listened = await failureOf(() => listening);
  emitter.close();
  const failure = listened ?? pooled;
  if (failure !== undefined) throw failure.e;
}

// Root is for the uid preset alone. The launcher is read once, as the pool reads it (an own property), and the pool is
// given a copy that holds what was read, so a getter cannot pass this check and then start another preset. A read
// that fails is not "uid".
function uidPresetPool(pool: object): object | undefined {
  try {
    if (!Object.hasOwn(pool, "launcher")) return undefined;
    if ((pool as { launcher?: unknown }).launcher !== "uid") return undefined;
    // Descriptors, so that only own properties stay own: an inherited opt-out must not become one.
    return Object.create(null, {
      ...Object.getOwnPropertyDescriptors(pool),
      launcher: { value: "uid", enumerable: true },
    }) as object;
  } catch {
    return undefined;
  }
}

export async function startServerWith(options: unknown, deps: ServerDeps): Promise<ExecutorServer> {
  const o = checkServerOptions(options);
  const uid = deps.uid();
  // Either one being 0 is root.
  const euid = deps.euid();
  const root = uid === 0 || euid === 0;
  const rootPool = root ? uidPresetPool(o.pool) : undefined;
  const refusals: ServerRefusal[] = [];
  const ws = await deps.loadWs();
  const digest = await deps.ownDigest();
  if (digest.recorded !== digest.computed) {
    refusals.push({
      code: "gen-hash",
      values: { recorded: digest.recorded, computed: digest.computed },
    });
  }
  if (root && rootPool === undefined) refusals.push({ code: "server-uid", values: {} });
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
    const reached = walk.passed.findLast((r) => r.path === walk.real);
    dirGid = (reached ?? walk.dir).gid;
    // A walk that stopped short has no directory to compare.
    if (reached?.kind === "dir") {
      refusals.push(...checkSandbox(walk.real, deps.sandboxSources()));
    }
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

  // checkServerOptions has no refusal left here, so a ws that did not load has already been thrown.
  const { WebSocketServer } = (ws as Extract<WsLoad, { ok: true }>).ws;
  const pool = await deps.startPool(rootPool ?? o.pool, {
    extraReachTargets: walkReal === undefined ? [] : [walkReal],
    ...(o.onEvent === undefined ? {} : { onEvent: o.onEvent }),
  });
  let listener: Listener | undefined;
  try {
    const { maxConnections, acceptCap } = connectionLimits(o.maxConnections, pool);
    // A limit that cannot be read stays undefined, which refuses.
    let limits: string | undefined;
    try {
      limits = deps.limits();
    } catch {
      limits = undefined;
    }
    const tooFew = checkOpenFiles(limits, { acceptCap, maxProcesses: pool.maxProcesses });
    if (tooFew !== undefined) throw refuseServer([tooFew]);
    const hello = serverHello(pool, o.listen.k);
    if (!hello.ok) {
      throw new Error(
        "restact: the pool's containment report does not fit the executor server's hello",
      );
    }
    const emitter = createEmitter({
      onEvent: o.onEvent,
      now: () => performance.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    });
    const connections = createConnections({
      WebSocketServer: WebSocketServer as WsServerClass,
      pool,
      hello: hello.bytes,
      maxConnections,
      maxBufferedBytes: o.maxBufferedBytes,
      clock: {
        now: () => performance.now(),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      },
      emit: (e) => emitter.emit(e),
    });
    const listening = await deps.listen(o.listen, acceptCap, connections.onUpgrade);
    listener = listening;
    if (unix !== undefined) {
      await deps.fs.chmod(socketAt, 0o660);
      const st: LstatRecord = await deps.fs.lstat(socketAt);
      // The socket must be this server's own, of mode 0660: anything else means the path was swapped under us.
      if (st.kind !== "socket" || st.uid !== uid || (st.mode & 0o7777) !== 0o660) {
        const what =
          st.kind !== "socket"
            ? "it is a " + st.kind
            : "uid " + st.uid + ", mode " + (st.mode & 0o7777).toString(8).padStart(4, "0");
        throw refuseServer([{ code: "socket-in-use", values: { path: unix, what } }]);
      }
      // The front's group reaches the socket through the directory's group, which only setgid hands on.
      if (st.gid !== dirGid) {
        throw refuseServer([{ code: "socket-group", values: { gid: st.gid, dirGid } }]);
      }
    }

    let closing: Promise<void> | undefined;
    const server: ExecutorServer = Object.freeze({
      address: listening.address(),
      containment: pool.containment,
      connections: connections.counts,
      close: () => (closing ??= closeServer(listening, pool, connections, emitter)),
    });
    // Last: no job can run before every start check has passed.
    connections.open(expectedHost(o.listen, server.address));
    return server;
  } catch (e) {
    await failureOf(async () => listener?.close());
    await failureOf(() => pool.close());
    throw e;
  }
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

export const defaultServerDeps: ServerDeps = {
  uid: () => process.getuid?.() ?? -1,
  euid: () => process.geteuid?.() ?? -1,
  fs: defaultFs,
  probe: (path, ms) => probeWith(connect, path, ms),
  loadWs: () => loadWs(import.meta.url),
  ownDigest: async () => ({
    recorded: gen.integrityDigest,
    computed: await integrityDigestOf(gen),
  }),
  limits: () => readFileSync("/proc/self/limits", "utf8"),
  sandboxSources: readSandboxSources,
  startPool: startForwardingPool,
  listen: listenAt,
};

export function startServer(options: unknown): Promise<ExecutorServer> {
  return startServerWith(options, defaultServerDeps);
}
