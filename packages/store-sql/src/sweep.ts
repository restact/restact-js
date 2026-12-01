import type { MaybePromise } from "@restact/core";
import type { Dialect } from "./dialect.ts";
import type { Driver } from "./store.ts";
import { namespaceOf, prefixOf } from "./text.ts";

// Rows one sweep statement may delete: a statement stays short, and a call stays inside a D1 invocation's query limit.
// The statements bind at most four parameters, far under D1's cap of 100.
const SWEEP_ROWS = 100;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
export const ORPHAN_AFTER_MS = HOUR_MS;
export const EXPIRE_AFTER_MS = 30 * DAY_MS;
export const SWEEP_INTERVAL_MS = HOUR_MS;

export type ArtifactSweepOptions = {
  intervalMs?: number; // least time between automatic runs in one process (default 1 hour)
  orphanAfterMs?: number; // age of chunk rows no head names before they go (default 1 hour)
  expireAfterMs?: number; // age of a head before the artifact goes (default 30 days)
};

export function positive(name: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
    throw new TypeError(`@restact/store-sql: ${name} must be a positive safe integer`);
  }
  return v;
}

export type SweepKind = "heads" | "chunks";

// One statement per kind. A head is deleted by its age, and the outer WHERE repeats the test so that a head rewritten
// after the subselect read it survives a recheck under Postgres READ COMMITTED. A chunk row is an orphan when no head
// names its generation: the inner NOT EXISTS filters first, so the age test never reads a blob that a head names, and
// a put in progress is spared by its age.
function sweepStatement(dialect: Dialect, prefix: string, kind: SweepKind): string {
  const [arts, chunks] = [`${prefix}artifacts`, `${prefix}artifact_chunks`];
  const sql =
    kind === "heads"
      ? `DELETE FROM ${arts} WHERE ns = ? AND put_at < ? AND (ns, key) IN ` +
        `(SELECT ns, key FROM ${arts} WHERE ns = ? AND put_at < ? LIMIT ${SWEEP_ROWS})`
      : `DELETE FROM ${chunks} WHERE (ns, key, gen, i) IN ` +
        `(SELECT ns, key, gen, i FROM ${chunks} WHERE (ns, key, gen, i) IN ` +
        `(SELECT c.ns, c.key, c.gen, c.i FROM ${chunks} c WHERE c.ns = ? AND NOT EXISTS ` +
        `(SELECT 1 FROM ${arts} a WHERE a.ns = c.ns AND a.key = c.key AND a.gen = c.gen)) ` +
        `AND put_at < ? LIMIT ${SWEEP_ROWS})`;
  let i = 0;
  return sql.replace(/\?/g, () => dialect.param(++i));
}

export const sweepRun = (
  driver: Driver,
  dialect: Dialect,
  prefix: string,
  ns: string,
  kind: SweepKind,
  cutoff: number,
): MaybePromise<number> =>
  driver.run(
    sweepStatement(dialect, prefix, kind),
    kind === "heads" ? [ns, cutoff, ns, cutoff] : [ns, cutoff],
  );

// The sweep a store runs on its own tables: the store's driver, dialect, prefix, namespace and clock.
export type BoundSweepOptions = Omit<SweepArtifactsOptions, "prefix" | "namespace" | "now">;

export type SweepArtifactsOptions = {
  prefix?: string | undefined;
  namespace?: string | undefined;
  now?: (() => number) | undefined;
  orphanAfterMs?: number | undefined;
  expireAfterMs?: number | undefined;
  maxStatements?: number | undefined; // default 16
  signal?: AbortSignal | undefined;
};
export type SweepArtifactsResult = { artifacts: number; chunks: number; done: boolean };

// Deletes expired artifacts and orphan chunk rows of one namespace, at most 100 rows per statement, heads first and
// then alternating. A kind that deleted fewer than 100 rows is finished; done is false when maxStatements ran out
// first, and the host calls again.
export async function sweepArtifacts(
  driver: Driver,
  dialect: Dialect,
  opts: SweepArtifactsOptions = {},
): Promise<SweepArtifactsResult> {
  const prefix = prefixOf(opts.prefix);
  const ns = namespaceOf(opts.namespace);
  const orphanAfter = positive("orphanAfterMs", opts.orphanAfterMs ?? ORPHAN_AFTER_MS);
  const expireAfter = positive("expireAfterMs", opts.expireAfterMs ?? EXPIRE_AFTER_MS);
  const max = positive("maxStatements", opts.maxStatements ?? 16);
  const signal = opts.signal;
  signal?.throwIfAborted();
  const t = (opts.now ?? Date.now)();
  const cutoff = { heads: t - expireAfter, chunks: t - orphanAfter };
  const out = { artifacts: 0, chunks: 0, done: false };
  const open: SweepKind[] = ["heads", "chunks"];
  for (let n = 0; n < max && open.length > 0; n++) {
    signal?.throwIfAborted();
    const kind = open[n % open.length] as SweepKind;
    const rows = Number(await sweepRun(driver, dialect, prefix, ns, kind, cutoff[kind]));
    if (kind === "heads") out.artifacts += rows;
    else out.chunks += rows;
    if (rows < SWEEP_ROWS) open.splice(open.indexOf(kind), 1);
  }
  out.done = open.length === 0;
  return out;
}
