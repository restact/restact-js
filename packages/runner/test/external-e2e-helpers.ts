// Shared by the slice X6 tests (ADR 0042): the socket directory, an executor server whose containment proof alone is
// canned (real children run the verbs), and the front's modules for a runtime that imports no node: module.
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

export type CannedServer = Readonly<{
  server: ExecutorServer;
  socketPath: string;
  rec: Rec;
  pids(): readonly number[];
  jobs(): readonly { pid: number; kind: string; tenant?: string }[];
  end(): Promise<void>;
}>;

const CONTAINED: Containment = {
  preset: "bubblewrap",
  presetVersion: "canned",
  reach: "test",
  uncontained: false,
  notContained: [],
};

type Asked = { source: string | undefined; input: Uint8Array | undefined; tenant: string };
const same = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && Buffer.compare(a, b) === 0);

export async function startCanned(o: {
  size: number;
  maxProcesses: number;
  report?: "uncontained" | "contained";
  gate?: Promise<void>;
  onEvent?: (e: ExecutorEvent) => void;
}): Promise<CannedServer> {
  const parent = socketParent();
  assert.ok("dir" in parent, "skip" in parent ? parent.skip : "");
  const rec = newRec();
  const jobs: { pid: number; kind: string; tenant?: string }[] = [];
  // A job does not carry its tenant, so it is matched to the pool call by source and input. Two calls that are alike in
  // both are matched in the order they arrived.
  const asked: Asked[] = [];
  const canned = cannedDeps(rec, o.gate === undefined ? {} : { gate: o.gate });
  const inner = canned.createProcessFactory as NonNullable<typeof canned.createProcessFactory>;
  const deps: typeof canned = {
    ...canned,
    createProcessFactory: (input) => {
      const f: ExecutorFactory = inner(input);
      return {
        ...f,
        start(slot: number) {
          const n = rec.spawned.length;
          const e = f.start(slot);
          const pid = rec.spawned[n]?.pid as number;
          return {
            ...e,
            send(job: WorkerJob) {
              const at = asked.findIndex(
                (a) =>
                  (job.wasm !== undefined || a.source === job.source) && same(a.input, job.input),
              );
              const [found] = at < 0 ? [] : asked.splice(at, 1);
              jobs.push({ pid, kind: job.kind, ...(found && { tenant: found.tenant }) });
              e.send(job);
            },
          };
        },
      };
    },
  };
  const note = (source: string | undefined, input: Uint8Array | undefined, call: unknown): void => {
    const tenant = (call as { tree?: { tenant?: string } } | undefined)?.tree?.tenant;
    if (tenant !== undefined) asked.push({ source, input, tenant });
  };
  const watched = (p: ForwardingPool): ForwardingPool =>
    Object.create(p, {
      invoke: {
        value: (
          source: string,
          input: Uint8Array,
          call: Parameters<ForwardingPool["invoke"]>[2],
        ) => {
          note(source, input, call);
          return p.invoke(source, input, call);
        },
      },
      wasmVerbs: {
        value: {
          ...p.wasmVerbs,
          invoke: (
            a: Uint8Array,
            input: Uint8Array,
            call: Parameters<ForwardingPool["wasmVerbs"]["invoke"]>[2],
          ) => {
            note(undefined, input, call);
            return p.wasmVerbs.invoke(a, input, call);
          },
        },
      },
      ...(o.report === "contained" ? { containment: { value: CONTAINED } } : {}),
    }) as ForwardingPool;

  const dir = mkdtempSync(join(parent.dir, "restact-x6-"));
  const socketPath = join(dir, "x.sock");
  let server: ExecutorServer;
  try {
    chmodSync(dir, 0o700);
    server = await startServerWith(
      {
        socketPath,
        onEvent: o.onEvent ?? (() => {}),
        pool: {
          uncontained: true,
          memoryLimitBytes: MIN_MEMORY,
          size: o.size,
          maxProcesses: o.maxProcesses,
        },
      },
      {
        ...defaultServerDeps,
        startPool: async (options, internal) =>
          watched(await startPool(options, internal, deps, "forwarding")),
      },
    );
  } catch (e) {
    await reapAll(rec.spawned);
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  let ending: Promise<void> | undefined;
  return Object.freeze({
    server,
    socketPath,
    rec,
    pids: () => rec.spawned.map((s) => s.pid),
    jobs: () => [...jobs],
    end: () =>
      (ending ??= (async () => {
        try {
          await within("the server to close", server.close(), 12_000);
        } finally {
          await reapAll(rec.spawned);
          rmSync(dir, { recursive: true, force: true });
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
