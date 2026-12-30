// Stands in for test/conformance/executor-server.ts: the shipped server and pool with real children, the memory proof
// and the sandbox alone canned, so no ungated test starts a real proof.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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
import { within } from "../../../../runner/test/external-server-helpers.ts";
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
};

// What a test sets before a start, and what it reads after one.
export const canned = {
  // true: the server reports what its pool really is, which is uncontained.
  uncontained: false,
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

// Only a main.ts process of the leg's rows has one (CANNED_SCENARIO): what each pass, in start order, gets wrong.
type Pass = {
  server?: Partial<Containment>; // what the server itself reports
  front?: Partial<Containment> | "absent"; // what /__leg reports as the driver's
  frontSecurity?: boolean; // an event marked security among the front's
  frontUnreadable?: boolean; // /__leg answers once, so that the events cannot be read
  breach?: string; // a child breaks the protocol once this file exists
};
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
    if (p.front === undefined && !addEvent) return res;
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
  const server = await startServerWith(
    {
      socketPath: o.socketPath,
      onEvent: (e: ExecutorEvent) => {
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
          : (Object.create(real, { containment: { value: CONTAINED } }) as ForwardingPool);
        return pool;
      },
    },
  );
  assert.ok(pool, "the server started no pool");
  canned.started.push({ server, pool, rec, socketPath: o.socketPath, dir });
  note("start", nr, { socketPath: o.socketPath, dir, children: rec.spawned.map((c) => c.pid) });
  if (!p.server) return { server, pool };
  note("server-altered", nr);
  const containment = { ...server.containment, ...p.server };
  const altered = Object.create(server, { containment: { value: containment } }) as ExecutorServer;
  return { server: altered, pool };
}
