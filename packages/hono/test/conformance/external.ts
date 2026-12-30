// The executor server and, in workerd, the conformance app on it (ADR 0042), for one pass. It returns what each side
// reports about containment; the caller judges it.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutorCounts, ExecutorEvent } from "../../../runner/src/events.ts";
import type { Containment } from "../../../runner/src/external/wire.ts";
import { socketParent } from "../../../runner/test/external-e2e-helpers.ts";
import { bundleWorker, startWorkerd } from "../workerd.ts";
import { BASE, type PassOptions } from "./app.ts";
import { startExecutor } from "./executor-server.ts";
import { mintTokens, newSecret, type Server } from "./harness.ts";

const LEG_MS = 30_000;
const LOG_LINES = 40;

export type ExternalServer = Omit<Server, "objects"> & {
  pool: { readonly executors: ExecutorCounts };
  containment: { server: Containment; front: Containment };
  report(): Promise<string[]>; // the lines of the leg's failure output
  breaches(): Promise<string[]>; // protocol-breach and security events of either side
  // The same read's breaches, and a line for each side and kind of all the other events, which fail nothing.
  events(): Promise<{ breaches: string[]; others: string[] }>;
};

type Seen = Pick<ExecutorEvent, "kind" | "classification" | "security"> & { dropped?: number };
type Leg = { containment: Containment; events: Seen[] };
type Workerd = Awaited<ReturnType<typeof startWorkerd>>;

// An event stands for itself and for those of its kind held back inside the same second.
const tally = (all: readonly [string, Seen][], name: (side: string, e: Seen) => string) => {
  const counts = new Map<string, number>();
  for (const [side, e] of all) {
    const key = name(side, e);
    counts.set(key, (counts.get(key) ?? 0) + 1 + (e.dropped ?? 0));
  }
  return [...counts].map(([key, n]) => `${key}: ${n}`);
};

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const tail = (log: string) => log.trimEnd().split("\n").slice(-LOG_LINES).join("\n");

const config = (socketPath: string) => `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      compatibilityDate = "2026-10-01",
      modules = [(name = "worker.js", esModule = embed "worker.js")],
      bindings = [
        (name = "EXECUTOR", service = "restact-executor"),
        (name = "SECRET", fromEnvironment = "RESTACT_TOKEN_KEY"),
        (name = "TENANT_KEY", fromEnvironment = "RESTACT_TENANT_KEY"),
        (name = "PASS", fromEnvironment = "RESTACT_PASS"),
      ],
    )),
    (name = "restact-executor", external = (address = ${JSON.stringify(`unix:${socketPath}`)}, http = ())),
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);
`;

// Rejects when /__leg does not answer 200 with a report, which is so when the driver refused the server.
const readLeg = async (url: string): Promise<Leg> => {
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${url}/__leg`, { signal: AbortSignal.timeout(LEG_MS) });
    text = await res.text();
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Error(`no answer from the front's /__leg (limit ${LEG_MS / 1000} s): ${why}`, {
      cause: e,
    });
  }
  if (!res.ok) throw new Error(`the front's /__leg gave no report, it answered ${res.status}`);
  return JSON.parse(text) as Leg;
};

let bundled: Promise<string> | undefined;

// `stop` rejects a start that is still on its way, after ending what it had started.
export async function startExternalServer(
  opts: PassOptions,
  stop?: AbortSignal,
): Promise<ExternalServer> {
  bundled ??= bundleWorker(join(import.meta.dirname, "../fixtures/conformance/worker.ts"));
  const worker = await bundled;
  const parent = socketParent();
  if (!("dir" in parent)) throw new Error(parent.skip);
  const secret = newSecret();
  const tokens = await mintTokens(secret);
  const events: Seen[] = [];

  // What has started, undone in reverse order. Every step runs although an earlier one fails.
  const started: (() => unknown)[] = [];
  const undoAll = async (): Promise<void> => {
    const failures: unknown[] = [];
    for (const undo of started.splice(0).reverse()) {
      try {
        await undo();
      } catch (e) {
        failures.push(e);
      }
    }
    if (failures.length) throw failures[0];
  };
  // Shared, so that a second close() waits for the first instead of finding nothing to do.
  let ending: Promise<void> | undefined;
  const end = (): Promise<void> => {
    ending ??= undoAll();
    return ending;
  };
  const newDir = (prefix: string) => {
    const dir = mkdtempSync(prefix);
    started.push(() => rmSync(dir, { recursive: true, force: true }));
    chmodSync(dir, 0o700);
    return dir;
  };

  try {
    // Each step registers its undo before the next look, so that a stop leaves nothing behind.
    stop?.throwIfAborted();
    const socketPath = join(newDir(join(parent.dir, "restact-x6b-")), "e.sock");
    const { server, pool } = await startExecutor({
      socketPath,
      onEvent: ({ kind, classification, security, dropped }) => {
        events.push({ kind, classification, security, dropped });
      },
    });
    started.push(() => server.close());
    stop?.throwIfAborted();

    const front = newDir(join(tmpdir(), "restact-x6b-front-"));
    writeFileSync(join(front, "worker.js"), worker);
    writeFileSync(join(front, "config.capnp"), config(socketPath));
    const workerd: Workerd = await startWorkerd(
      front,
      {
        RESTACT_TOKEN_KEY: hex(secret),
        RESTACT_TENANT_KEY: hex(newSecret()),
        RESTACT_PASS: JSON.stringify(opts),
      },
      undefined,
      stop,
    );
    started.push(workerd.end);

    let leg: Leg;
    try {
      leg = await readLeg(workerd.url);
    } catch (e) {
      // Ended first, so that everything it wrote has been read.
      await workerd.end();
      const why = e instanceof Error ? e.message : String(e);
      throw new Error(`${why}; workerd's log:\n${tail(workerd.log())}`, { cause: e });
    }

    // Both sides' events, the front's read anew. Failing to read them is itself a line, never an empty list.
    const sides = async (): Promise<{ all: [string, Seen][]; unread: string[] }> => {
      let front: [string, Seen][] = [];
      const unread: string[] = [];
      try {
        front = (await readLeg(workerd.url)).events.map((e) => ["front", e]);
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        unread.push(`front: its events could not be read: ${why}`);
      }
      // The server's are copied after the read, so that one that comes during it is not lost.
      return { all: [...events.map((e): [string, Seen] => ["server", e]), ...front], unread };
    };

    const judged = async () => {
      const { all, unread } = await sides();
      const fails = ([, e]: [string, Seen]) => e.kind === "protocol-breach" || e.security;
      return {
        breaches: [
          ...tally(all.filter(fails), (side, e) => `${side} ${e.kind} ${e.classification}`),
          ...unread,
        ],
        others: tally(
          all.filter((s) => !fails(s)),
          (side, e) => `${side} ${e.kind}`,
        ),
      };
    };

    stop?.throwIfAborted();
    return {
      baseUrl: `${workerd.url}${BASE}`,
      secret,
      tokens,
      pool,
      containment: { server: server.containment, front: leg.containment },
      events: judged,
      async breaches() {
        return (await judged()).breaches;
      },
      async report() {
        const { all, unread } = await sides();
        const { open, refused } = server.connections;
        const { code, signal } = workerd.exit();
        return [
          ...tally(all, (side, e) => `${side} event ${e.kind} ${e.classification}`),
          ...unread,
          `server connections: open ${open}, refused ${refused}`,
          code === null && signal === null
            ? "workerd: running"
            : `workerd: exited, code ${code}, signal ${signal}`,
          `workerd's last ${LOG_LINES} lines:`,
          ...tail(workerd.log()).split("\n"),
        ];
      },
      close: end,
    };
  } catch (e) {
    // The first error is the one to report.
    await end().catch(() => {});
    throw e;
  }
}
