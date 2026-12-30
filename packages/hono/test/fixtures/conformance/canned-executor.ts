// Stands in for test/conformance/executor-server.ts: the shipped server and pool with real children, the memory proof
// and the sandbox alone canned, so no ungated test starts a real proof.
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { connect } from "node:net";
import { dirname } from "node:path";
import type { ExecutorEvent } from "../../../../runner/src/events.ts";
import type { ForwardingPool } from "../../../../runner/src/external/pool.ts";
import type { Containment } from "../../../../runner/src/external/wire.ts";
import {
  defaultServerDeps,
  type ExecutorServer,
  startServerWith,
} from "../../../../runner/src/node/external/server.ts";
import { startPool } from "../../../../runner/src/node/process/pool.ts";
import { upgradeText, within } from "../../../../runner/test/external-server-helpers.ts";
import {
  cannedDeps,
  type Fault,
  MIN_MEMORY,
  newRec,
  type Rec,
} from "../../../../runner/test/process-contract-helpers.ts";
import { reapAll } from "../../../../runner/test/process-proof-helpers.ts";

export const CONTAINED: Containment = {
  preset: "bubblewrap",
  presetVersion: "canned",
  reach: "test",
  uncontained: false,
  notContained: [],
};

export type Started = {
  server: ExecutorServer;
  pool: ForwardingPool;
  rec: Rec;
  socketPath: string;
  // The socket's directory as the leg handed it over.
  dir: { path: string; mode: number; entries: string[] };
  // The server's events as they were emitted.
  events: { kind: string; dropped: number }[];
};

// What a test sets before a start, and what it reads after one.
export const canned = {
  // true: the server reports what its pool really is, which is uncontained.
  uncontained: false,
  // Set, the two tell the front's report from the server's own: the pool's version goes over the wire.
  poolVersion: undefined as string | undefined,
  serverVersion: undefined as string | undefined,
  started: [] as Started[],
  async end(): Promise<void> {
    for (const s of canned.started.splice(0)) {
      try {
        // Rejects or does nothing when the leg closed it already.
        await within("the server to close", s.server.close(), 12_000).catch(() => {});
      } finally {
        await reapAll(s.rec.spawned);
      }
    }
  },
};

// A protocol breach of the server, made and emitted by the time this resolves: an upgrade it has to refuse.
export const refusedUpgrade = (socketPath: string): Promise<void> =>
  within(
    "the server to refuse an upgrade",
    new Promise<void>((resolve, reject) => {
      const socket = connect(socketPath);
      socket.on("error", reject);
      socket.on("close", () => resolve());
      socket.resume();
      socket.end(upgradeText({ Host: "elsewhere" }));
    }),
    5_000,
  );

// Only a main.ts process of the leg's rows has one (CANNED_SCENARIO): what each pass, in start order, gets wrong.
type Pass = {
  server?: Partial<Containment>; // what the server itself reports
  front?: Partial<Containment> | "absent"; // what /__leg reports as the driver's
  frontSecurity?: boolean; // an event marked security among the front's
  frontUnreadable?: boolean; // /__leg answers once, so that the events cannot be read
  breach?: string; // a child breaks the protocol once this file exists
  // Once this file exists, the leg's next look at the pool's spares finds one short and the server breaks the protocol.
  lateBreach?: string;
  // Events that are neither a breach nor marked security, of the server's pool and among the front's.
  serverEvents?: Injected[];
  frontEvents?: Injected[];
  shortSpares?: string; // once this file exists, a spare stays short
  // The server's close() sends this signal to the leg again and goes on once the leg has had it.
  repeatOnClose?: NodeJS.Signals;
  hangClose?: boolean; // close() closes the server and then never returns
  removeBinary?: boolean; // the binary is gone before the pass comes to start it, so an error ends the pass
};
type Injected = { kind: string; classification: string; dropped: number };
type Scenario = { log: string; passes?: Pass[] };

const scenario: Scenario | undefined = process.env.CANNED_SCENARIO
  ? (JSON.parse(readFileSync(process.env.CANNED_SCENARIO, "utf8")) as Scenario)
  : undefined;
const passOf = (nr: number): Pass => scenario?.passes?.[nr] ?? {};
const note = (event: string, pass: number, more = {}) => {
  if (scenario) appendFileSync(scenario.log, `${JSON.stringify({ event, pass, ...more })}\n`);
};

// The front's report and events exist only in workerd, so they are changed where the leg reads them.
if (scenario) {
  const real = globalThis.fetch;
  const reads: number[] = [];
  globalThis.fetch = async (input, init) => {
    const res = await real(input, init);
    if (new URL(String(input)).pathname !== "/__leg") return res;
    const nr = canned.started.length - 1;
    const p = passOf(nr);
    reads[nr] = (reads[nr] ?? 0) + 1;
    const later = reads[nr] > 1;
    if (later && p.frontUnreadable) {
      note("unreadable", nr);
      return new Response("canned", { status: 500 });
    }
    const addEvent = later && p.frontSecurity;
    const more = later ? p.frontEvents : undefined;
    if (p.front === undefined && !addEvent && !more) return res;
    const leg = (await res.json()) as { containment?: object; events: object[] };
    if (p.front === "absent") {
      delete leg.containment;
      note("front-altered", nr);
    } else if (p.front) {
      leg.containment = { ...leg.containment, ...p.front };
      note("front-altered", nr);
    }
    if (addEvent) {
      leg.events.push({ kind: "canned-security", classification: "canned", security: true });
      note("front-security", nr);
    }
    if (more) {
      leg.events.push(...more.map((e) => ({ ...e, security: false })));
      note("front-injected", nr);
    }
    return Response.json(leg, { status: res.status });
  };
}

export async function startExecutor(o: {
  socketPath: string;
  onEvent: (e: ExecutorEvent) => void;
}) {
  const rec = newRec();
  const path = dirname(o.socketPath);
  const dir = { path, mode: statSync(path).mode & 0o777, entries: readdirSync(path) };
  let pool: ForwardingPool | undefined;
  const nr = canned.started.length;
  const p = passOf(nr);
  const armed = p.breach;
  // Read at each bridge message, so the breach waits for the file.
  const fault = armed
    ? ({
        get kind() {
          return existsSync(armed) ? "breach" : undefined;
        },
      } as Fault)
    : undefined;
  const events: Started["events"] = [];
  const server = await startServerWith(
    {
      socketPath: o.socketPath,
      onEvent: (e: ExecutorEvent) => {
        events.push({ kind: e.kind, dropped: e.dropped });
        note("server-event", nr, { kind: e.kind });
        o.onEvent(e);
      },
      // The size and the process limit are the leg's, so that it can wait for all of its spare children.
      pool: { uncontained: true, memoryLimitBytes: MIN_MEMORY, size: 8, maxProcesses: 9 },
    },
    {
      ...defaultServerDeps,
      startPool: async (options, internal) => {
        const real = await startPool(
          options,
          internal,
          cannedDeps(rec, fault ? { fault } : {}),
          "forwarding",
        );
        pool = canned.uncontained
          ? real
          : (Object.create(real, {
              containment: {
                value: {
                  ...CONTAINED,
                  presetVersion: canned.poolVersion ?? CONTAINED.presetVersion,
                },
              },
            }) as ForwardingPool);
        return pool;
      },
    },
  );
  assert.ok(pool, "the server started no pool");
  canned.started.push({ server, pool, rec, socketPath: o.socketPath, dir, events });
  note("start", nr, { socketPath: o.socketPath, dir, children: rec.spawned.map((c) => c.pid) });
  if (p.removeBinary) {
    // Where main.ts finds the stand-in (conformance-standin.ts).
    unlinkSync(`${process.env.RESTACTD_DIR}/target/debug/restact-conformance`);
    note("binary-removed", nr);
  }
  for (const e of p.serverEvents ?? []) {
    o.onEvent({ ...e, security: false } as ExecutorEvent);
    note("server-injected", nr);
  }
  const says = {
    ...p.server,
    ...(canned.serverVersion ? { presetVersion: canned.serverVersion } : {}),
  };
  let seen = pool;
  if (p.lateBreach) seen = lateBreachPool(pool, o.socketPath, p.lateBreach, nr);
  if (p.shortSpares) seen = shortSparesPool(pool, p.shortSpares, nr);
  const closing = p.repeatOnClose ? repeatingClose(server, p.repeatOnClose, p, nr) : server;
  if (Object.keys(says).length === 0) return { server: closing, pool: seen };
  note("server-altered", nr);
  const containment = { ...server.containment, ...says };
  const altered = Object.create(closing, {
    containment: { value: containment },
  }) as ExecutorServer;
  return { server: altered, pool: seen };
}

// The pool as the leg counts it: a spare is short from the arm file until the server's breach is out.
function lateBreachPool(pool: ForwardingPool, socketPath: string, arm: string, nr: number) {
  let breach: "no" | "making" | "made" = "no";
  return Object.create(pool, {
    executors: {
      get: () => {
        const real = (pool as ForwardingPool & { executors: { spare: number } }).executors;
        if (breach === "made" || !existsSync(arm)) return real;
        if (breach === "no") {
          breach = "making";
          void refusedUpgrade(socketPath).then(() => {
            breach = "made";
            note("late-breach", nr);
          });
        }
        return { ...real, spare: real.spare - 1 };
      },
    },
  }) as ForwardingPool;
}

// A spare that never comes back. The clock jumps past the leg's bound for the code that looked, so the row does not sit
// out the bound and the leg needs no option that shortens it. The clock is right again before anything else runs.
function shortSparesPool(pool: ForwardingPool, arm: string, nr: number) {
  const now = Date.now;
  let looked = false;
  let jumped = false;
  return Object.create(pool, {
    executors: {
      get: () => {
        const real = (pool as ForwardingPool & { executors: { spare: number } }).executors;
        if (!existsSync(arm)) return real;
        if (!looked) note("short", nr);
        looked = true;
        Date.now = () => {
          if (!jumped) note("clock-jumped", nr);
          jumped = true;
          return now() + 3_600_000;
        };
        setImmediate(() => {
          Date.now = now;
        });
        return { ...real, spare: real.spare - 1 };
      },
    },
  }) as ForwardingPool;
}

// The second signal of one stop, sent when the first one's close has begun, so that it always finds the close under way.
function repeatingClose(server: ExecutorServer, signal: NodeJS.Signals, p: Pass, nr: number) {
  return Object.create(server, {
    close: {
      value: async () => {
        // Without a handler of the leg's own the signal ends the process, as it would; a listener here would hide that.
        const handled = process.listenerCount(signal) > 0;
        const had = handled ? new Promise((r) => process.once(signal, r)) : undefined;
        note("repeat", nr);
        process.kill(process.pid, signal);
        await had;
        await server.close();
        if (!p.hangClose) return;
        note("hung-close", nr);
        await new Promise(() => {});
      },
    },
  }) as ExecutorServer;
}
