// Shared by the slice X6 tests (ADR 0042): the socket directory, an executor server whose containment proof alone is
// canned unless a gated row asks for a live one (real children run the verbs), and the front's modules for a runtime that
// imports no node: module.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExecutorEvent } from "../src/events.ts";
import type { ForwardingPool } from "../src/external/pool.ts";
import type { Containment } from "../src/external/wire.ts";
import {
  defaultServerDeps,
  type ExecutorServer,
  startServerWith,
} from "../src/node/external/server.ts";
import {
  CLOSE_TIMEOUT_MS,
  type WsOptions,
  type WsServer,
  type WsServerClass,
} from "../src/node/external/ws.ts";
import { startPool } from "../src/node/process/pool.ts";
import type { ExecutorFactory, WorkerJob } from "../src/scheduler.ts";
import { within } from "./external-server-helpers.ts";
import { ensureGen, PKG } from "./helpers.ts";
import { cannedDeps, MIN_MEMORY, newRec, type Rec } from "./process-contract-helpers.ts";
import { reapAll } from "./process-proof-helpers.ts";

const own = (dir: string): boolean => {
  try {
    const st = statSync(dir);
    return st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
};

// The first directory for a socket that this uid owns and nobody else may write. $HOME counts only on GitHub's runners,
// where a CI line passes HOME and no XDG_RUNTIME_DIR.
export function socketParent(): { dir: string } | { skip: string } {
  const ci = process.env.GITHUB_ACTIONS === "true";
  const dir = [
    process.env.XDG_RUNTIME_DIR,
    `/run/user/${process.getuid?.()}`,
    ci ? process.env.HOME : undefined,
  ].find((d): d is string => d !== undefined && d !== "" && own(d));
  if (dir !== undefined) return { dir };
  const why = "no directory of this uid's own for the socket (XDG_RUNTIME_DIR, /run/user, HOME)";
  // A skip in CI would leave the row untested without anyone seeing it.
  if (ci) throw new Error(why);
  return { skip: why };
}

// op marks a component's job: its compile has the kind of a validate and its run the kind of a run.
type CannedJob = { pid: number; kind: string; op?: "compile" | "run"; tenant?: string };

export type CannedServer = Readonly<{
  server: ExecutorServer;
  socketPath: string;
  rec: Rec;
  pids(): readonly number[];
  jobs(): readonly CannedJob[];
  waiting(): number; // the invokes with a tenant in the server's pool that have reached no child
  end(): Promise<void>;
}>;

const CONTAINED: Containment = {
  preset: "bubblewrap",
  presetVersion: "canned",
  reach: "test",
  uncontained: false,
  notContained: [],
};

// The live mode runs the growing proof, so both gate variables must be set. They are read by name from a list: 8.C01
// takes a helper that reads env.<gate> for a gated one, and these helpers serve ungated files too.
const LIVE_GATES = ["RESTACT_PROOF_LIVE", "RESTACT_BWRAP"] as const;
export function liveGates(): Record<string, string> {
  const missing = LIVE_GATES.filter((name) => process.env[name] !== "1");
  if (missing.length > 0) {
    throw new Error(
      `a live server runs the growing proof: set ${missing.join(" and ")} to 1 (CI only)`,
    );
  }
  return Object.fromEntries(LIVE_GATES.map((name) => [name, "1"]));
}

type Asked = { source: string | undefined; input: Uint8Array | undefined; tenant: string };
const same = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && Buffer.compare(a, b) === 0);

// ws without its own close timer and without the one end that the server's timer causes CLOSE_TIMEOUT_MS after a close,
// for a front that reads a large answer late. Every other end stays, if the server closes first: ws also calls close when
// the client does, and the server's next end is then the one skipped.
async function wsWithoutCloseLimit(): ReturnType<typeof defaultServerDeps.loadWs> {
  const loaded = await defaultServerDeps.loadWs();
  if (!loaded.ok) return loaded;
  const Server = loaded.ws.WebSocketServer as WsServerClass;
  class NoCloseLimit extends Server {
    constructor(options: WsOptions) {
      super({ ...options, closeTimeout: 2 ** 31 - 1 });
    }
    override handleUpgrade(...[req, socket, head, taken]: Parameters<WsServer["handleUpgrade"]>) {
      super.handleUpgrade(req, socket, head, (ws) => {
        const close = ws.close.bind(ws);
        const terminate = ws.terminate.bind(ws);
        let closedAt = Number.POSITIVE_INFINITY;
        let skipped = false;
        ws.close = (code) => {
          closedAt = performance.now();
          close(code);
        };
        ws.terminate = () => {
          // A timer may fire up to 1 ms early.
          if (skipped || performance.now() - closedAt < CLOSE_TIMEOUT_MS - 1) return terminate();
          skipped = true;
        };
        taken(ws);
      });
    }
  }
  return { ...loaded, ws: { WebSocketServer: NoCloseLimit } };
}

export async function startCanned(o: {
  size: number;
  maxProcesses: number;
  report?: "uncontained" | "contained";
  // For a gated row only, since it starts a real proof: the shipped server's dependencies but for a factory that records
  // the children and their jobs. "uncontained" adds the pool option of that name; report does not apply.
  live?: "contained" | "uncontained";
  memoryLimitBytes?: number; // absent: the smallest the pool takes
  gate?: Promise<void>;
  onEvent?: (e: ExecutorEvent) => void;
  // A server in a process of its own: it names its socket, so a later one can take the same path, and it reports its
  // children and jobs, since the test cannot call jobs() across processes.
  socketPath?: string;
  // Instead of a socket: a free port of 127.0.0.1, with trustedLocalUsers: true. socketPath is then "".
  loopback?: boolean;
  noCloseLimit?: boolean; // see wsWithoutCloseLimit
  onChild?: (pid: number) => void;
  onJob?: (pid: number) => void;
}): Promise<CannedServer> {
  if (o.live !== undefined) liveGates();
  const parent = socketParent();
  assert.ok("dir" in parent, "skip" in parent ? parent.skip : "");
  const rec = newRec();
  const jobs: CannedJob[] = [];
  // A job does not carry its tenant, so it is matched to the pool call by source and input. Two calls that are alike in
  // both are matched in the order they arrived.
  const asked: Asked[] = [];
  const canned = cannedDeps(rec, o.gate === undefined ? {} : { gate: o.gate });
  const inner = canned.createProcessFactory as NonNullable<typeof canned.createProcessFactory>;
  const deps: typeof canned = {
    ...(o.live === undefined ? canned : {}),
    createProcessFactory: (input) => {
      const f: ExecutorFactory = inner(input);
      return {
        ...f,
        start(slot: number) {
          const n = rec.spawned.length;
          const e = f.start(slot);
          const pid = rec.spawned[n]?.pid as number;
          o.onChild?.(pid);
          return {
            ...e,
            send(job: WorkerJob) {
              // A component's call has no source, so it never takes a JS call's tenant.
              const source = job.wasm === undefined ? job.source : undefined;
              const at = asked.findIndex((a) => a.source === source && same(a.input, job.input));
              const [found] = at < 0 ? [] : asked.splice(at, 1);
              jobs.push({
                pid,
                kind: job.kind,
                ...(job.wasm && { op: job.wasm.op }),
                ...(found && { tenant: found.tenant }),
              });
              o.onJob?.(pid);
              e.send(job);
            },
          };
        },
      };
    },
  };
  // A call that is refused or never reaches a child is dropped when it settles, so a later one like it cannot take its
  // tenant.
  const noting = <T>(
    source: string | undefined,
    input: Uint8Array,
    call: unknown,
    run: () => Promise<T>,
  ): Promise<T> => {
    const tenant = (call as { tree?: { tenant?: string } } | undefined)?.tree?.tenant;
    if (tenant === undefined) return run();
    const entry = { source, input, tenant };
    asked.push(entry);
    return run().finally(() => {
      const at = asked.indexOf(entry);
      if (at >= 0) asked.splice(at, 1);
    });
  };
  const watched = (p: ForwardingPool): ForwardingPool =>
    Object.create(p, {
      invoke: {
        value: (source: string, input: Uint8Array, call: Parameters<ForwardingPool["invoke"]>[2]) =>
          noting(source, input, call, () => p.invoke(source, input, call)),
      },
      wasmVerbs: {
        value: {
          ...p.wasmVerbs,
          invoke: (
            a: Uint8Array,
            input: Uint8Array,
            call: Parameters<ForwardingPool["wasmVerbs"]["invoke"]>[2],
          ) => noting(undefined, input, call, () => p.wasmVerbs.invoke(a, input, call)),
        },
      },
      ...(o.live === undefined && o.report === "contained"
        ? { containment: { value: CONTAINED } }
        : {}),
    }) as ForwardingPool;

  const dir =
    o.socketPath === undefined && !o.loopback
      ? mkdtempSync(join(parent.dir, "restact-x6-"))
      : undefined;
  const socketPath = o.socketPath ?? (dir === undefined ? "" : join(dir, "x.sock"));
  const listen = o.loopback
    ? { loopback: { host: "127.0.0.1", port: 0 }, trustedLocalUsers: true }
    : { socketPath };
  const removeDir = () => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  };
  let server: ExecutorServer;
  try {
    if (dir !== undefined) chmodSync(dir, 0o700);
    server = await startServerWith(
      {
        ...listen,
        onEvent: o.onEvent ?? (() => {}),
        pool: {
          ...(o.live === "contained" ? {} : { uncontained: true }),
          memoryLimitBytes: o.memoryLimitBytes ?? MIN_MEMORY,
          size: o.size,
          maxProcesses: o.maxProcesses,
        },
      },
      {
        ...defaultServerDeps,
        ...(o.noCloseLimit && { loadWs: wsWithoutCloseLimit }),
        startPool: async (options, internal) =>
          watched(await startPool(options, internal, deps, "forwarding")),
      },
    );
  } catch (e) {
    await reapAll(rec.spawned);
    removeDir();
    throw e;
  }
  let ending: Promise<void> | undefined;
  return Object.freeze({
    server,
    socketPath,
    rec,
    pids: () => rec.spawned.map((s) => s.pid),
    jobs: () => [...jobs],
    waiting: () => asked.length,
    end: () =>
      (ending ??= (async () => {
        try {
          await within("the server to close", server.close(), 12_000);
        } finally {
          await reapAll(rec.spawned);
          removeDir();
        }
      })()),
  });
}

// Every module of the front and of src/contract as name to source text. Nothing below src/node: a runtime without node:
// must be able to load all of them.
export function frontModules(): Record<string, string> {
  ensureGen();
  const walk = (dir: string): string[] =>
    readdirSync(join(PKG, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`],
    );
  const names = [
    ...walk("src").filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !f.startsWith("src/node/"),
    ),
    ...walk("gen").filter((f) => f.endsWith(".js")),
  ];
  return Object.fromEntries(names.map((n) => [n, readFileSync(join(PKG, n), "utf8")]));
}
