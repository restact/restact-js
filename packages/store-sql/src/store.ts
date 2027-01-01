import type {
  Access,
  ArtifactStore,
  LedgerAnswer,
  LedgerKind,
  LedgerReplay,
  MaybePromise,
  ObjectStore,
  Page,
  RequestLedger,
  Stored,
  VerbHeader,
  VerbRecord,
  VerbStore,
} from "@restact/core";
import { type Dialect, HEADER_COLS } from "./dialect.ts";

import {
  type ArtifactSweepOptions,
  type BoundSweepOptions,
  EXPIRE_AFTER_MS,
  ORPHAN_AFTER_MS,
  positive,
  SWEEP_INTERVAL_MS,
  type SweepArtifactsResult,
  sweepArtifacts,
  sweepRun,
} from "./sweep.ts";
import { key, namespaceOf, pageSizeOf, prefixOf } from "./text.ts";

const enc = new TextEncoder();

export type Driver = {
  readonly sync?: true; // every call returns a value, never a promise
  all(sql: string, params: readonly unknown[]): MaybePromise<Record<string, unknown>[]>;
  run(sql: string, params: readonly unknown[]): MaybePromise<number>; // rows changed
  // Runs the statements in order as one transaction, atomic and isolated, and returns the rows each changed. A driver
  // that cannot promise that must not provide batch; without it a store on a two-statement dialect has no putBound or
  // deleteBound.
  batch?(stmts: readonly { sql: string; params: readonly unknown[] }[]): MaybePromise<number[]>;
  lostRace?(error: unknown): boolean; // true: this error from a conditional write means it lost the race
  // `get` reads this many chunk rows per query (through miniflare, 32 MiB in one query fails)
  chunksPerRead?: number;
  // The backend refuses a row larger than this many bytes; the ledger then bounds the results it stores.
  maxRowBytes?: number;
};
export type StoreOptions = {
  prefix?: string;
  namespace?: string;
  pageSize?: number;
  now?: () => number; // integer milliseconds; tests inject it
  // The sweep a put runs now and then (ADR 0016); false leaves it to a host that calls sweepArtifacts.
  artifactSweep?: false | ArtifactSweepOptions;
};

// When the automatic sweep last ran, per table prefix and namespace and per process. The key holds nothing of the
// database, so stores over different databases that share both share one interval.
const sweepState = new Map<string, number>();
const CHUNK = 1_048_576;
// Room in a ledger row beside the result (body plus headers as JSON): scope, holder, fingerprint, fixed columns, and an
// owner of up to 120 KiB (ADR 0029, amendment 2026-12-04).
const LEDGER_ROW_MARGIN = 131_072;
type Row = Record<string, unknown>;

// The one sync-or-async helper: the same definition runs over a sync driver and an async one.
const then = <T, U>(v: MaybePromise<T>, f: (t: T) => MaybePromise<U>): MaybePromise<U> =>
  typeof (v as { then?: unknown } | null)?.then === "function"
    ? (v as Promise<T>).then(f)
    : f(v as T);

// Always a fresh plain Uint8Array of exactly the bytes: a Buffer from a driver may be a slice of a shared pool.
const bytes = (v: unknown): Uint8Array => {
  if (v instanceof Uint8Array) return new Uint8Array(v);
  // By tag, so an ArrayBuffer from another realm is accepted and a SharedArrayBuffer is not.
  if (Object.prototype.toString.call(v) === "[object ArrayBuffer]") {
    return new Uint8Array(new Uint8Array(v as ArrayBuffer));
  }
  if (Array.isArray(v) && v.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return new Uint8Array(v as number[]);
  }
  throw new TypeError("@restact/store-sql: a stored value is not bytes");
};
// The walk reads at most the first WALK segments of a path: at most 2^(WALK+1) - 1 nodes, two index probes each,
// whatever is stored. A small catalog can cost a bounded constant more than reading the name.
const WALK = 8;
// A path of at most SHORT segments is not walked: its patterns, at most 15 point probes, are fewer than the walk's.
// Past it a prepared Postgres lookup on a small table gets slower.
const SHORT = 3;
// Every pattern that can match a path: each prefix, each segment as itself or {id}.
function patternsOf(segs: readonly string[]): string[] {
  const out = [""];
  let level = [""];
  segs.forEach((s, d) => {
    level = level.flatMap((p) => [s, "{id}"].map((t) => (d === 0 ? t : `${p}/${t}`)));
    out.push(...level);
  });
  // A segment that is {id} lists a pattern twice, and an empty first one repeats the root.
  return [...new Set(out)];
}
// Whether a pattern matches the segments of a path: no more segments than the path, each equal or {id}. It reads
// the pattern once and stops at the first mismatch. The root pattern "" matches every path.
function matches(pattern: string, segs: readonly string[]): boolean {
  if (pattern === "") return true;
  let start = 0;
  for (let k = 0; ; k++) {
    if (k >= segs.length) return false;
    let end = pattern.indexOf("/", start);
    if (end < 0) end = pattern.length;
    const s = pattern.slice(start, end);
    if (s !== "{id}" && s !== segs[k]) return false;
    if (end === pattern.length) return true;
    start = end + 1;
  }
}
// What `key` refuses, as a test for one segment.
const UNSTORABLE = /[\0\p{Surrogate}]/u;
const json = (v: unknown): unknown => JSON.parse(v as string);
const optJson = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(v));
const owner = (v: unknown): string | null => (v == null ? null : (v as string));

export function sqlStore(
  driver: Driver,
  dialect: Dialect,
  opts: StoreOptions = {},
): {
  objects: ObjectStore;
  verbs: VerbStore;
  artifacts: ArtifactStore;
  ledger: RequestLedger;
  sweepArtifacts(opts?: BoundSweepOptions): Promise<SweepArtifactsResult>;
} {
  const prefix = prefixOf(opts.prefix);
  const ns = namespaceOf(opts.namespace);
  const pageSize = pageSizeOf(opts.pageSize);
  const per = driver.chunksPerRead;
  if (per !== undefined && !(Number.isSafeInteger(per) && per > 0)) {
    throw new TypeError("@restact/store-sql: chunksPerRead must be a positive safe integer");
  }
  const rowMax = driver.maxRowBytes;
  if (rowMax !== undefined && !(Number.isSafeInteger(rowMax) && rowMax > LEDGER_ROW_MARGIN)) {
    throw new TypeError(
      `@restact/store-sql: maxRowBytes must be a safe integer above ${LEDGER_ROW_MARGIN}`,
    );
  }
  const now = opts.now ?? Date.now;
  const sweepOpts =
    opts.artifactSweep === false
      ? undefined
      : {
          intervalMs: positive("intervalMs", opts.artifactSweep?.intervalMs ?? SWEEP_INTERVAL_MS),
          orphanAfterMs: positive(
            "orphanAfterMs",
            opts.artifactSweep?.orphanAfterMs ?? ORPHAN_AFTER_MS,
          ),
          expireAfterMs: positive(
            "expireAfterMs",
            opts.artifactSweep?.expireAfterMs ?? EXPIRE_AFTER_MS,
          ),
        };
  const [meta, objs, verbs, arts, chunks] = [
    "meta",
    "objects",
    "verbs",
    "artifacts",
    "artifact_chunks",
  ].map((t) => `${prefix}${t}`) as [string, string, string, string, string];

  // Statements are written with "?" and numbered for the dialect here; no value is ever part of the text.
  const fix = (sql: string) => {
    let i = 0;
    return sql.replace(/\?/g, () => dialect.param(++i));
  };
  const all = (sql: string, params: unknown[]) => driver.all(fix(sql), params);
  // A conditional write wins only when exactly one row changed. It is the one place the driver's `lostRace` is asked:
  // an error the driver calls a lost race is 0 rows changed, any other error propagates.
  const wrote = (sql: string, params: unknown[]) => {
    const lost = (e: unknown): number => {
      if (driver.lostRace?.(e) === true) return 0;
      throw e;
    };
    let r: MaybePromise<number>;
    try {
      r = driver.run(fix(sql), params);
    } catch (e) {
      r = lost(e);
    }
    if (typeof (r as { then?: unknown } | null)?.then === "function") {
      r = (r as Promise<number>).then(undefined, lost);
    }
    return then(r, (n) => Number(n) === 1);
  };

  // The tables are this build's schema 3 (ADR 0033: the owner indexes). The object and verb stores need all of it, the
  // artifact store schema 1 and the ledger schema 2, so a table set that predates a later table is refused only by the
  // store that uses it.
  const SCHEMA = 3;
  const schemaError = (min: number, cause?: unknown) =>
    new Error(
      `@restact/store-sql: schema ${min} is not installed under prefix ${prefix}; run the exported schema`,
      cause === undefined ? undefined : { cause },
    );
  // A meta value is a whole number, however the driver types it; anything else fails the check, never reads as 0.
  const whole = (v: unknown): number => {
    const n =
      typeof v === "number" || typeof v === "bigint"
        ? Number(v)
        : typeof v === "string" && /^\d+$/.test(v)
          ? Number(v)
          : Number.NaN;
    return Number.isSafeInteger(n) ? n : Number.NaN;
  };
  // Any failure to read `meta` (a missing table included) is the schema error, so a table set that was never
  // created is never read as an absent object.
  const check = (min: number): MaybePromise<void> => {
    const verify = (rows: Row[]) => {
      const m = Object.fromEntries(rows.map((r) => [r.key, whole(r.value)]));
      if (
        !(m.compat !== undefined && m.schema !== undefined && m.compat <= SCHEMA && min <= m.schema)
      ) {
        if (Number.isInteger(m.compat) && m.compat > SCHEMA && Number.isInteger(m.schema)) {
          throw new Error(
            `@restact/store-sql: the tables under prefix ${prefix} need schema ${m.compat} or newer ` +
              `and this build is schema ${SCHEMA}; upgrade @restact/store-sql`,
          );
        }
        throw schemaError(min);
      }
    };
    let r: MaybePromise<Row[]>;
    try {
      r = driver.all(fix(`SELECT key, value FROM ${meta} WHERE key IN ('schema', 'compat')`), []);
    } catch (e) {
      throw schemaError(min, e);
    }
    return typeof (r as { then?: unknown }).then === "function"
      ? (r as Promise<Row[]>).then(verify, (e) => {
          throw schemaError(min, e);
        })
      : verify(r as Row[]);
  };
  // The highest schema a check has passed for; a lower need is met by it.
  let okAt = 0;
  if (driver.sync) {
    check(SCHEMA);
    okAt = SCHEMA;
  }
  // #240: the request's signal is checked before each statement; the Driver itself gets none.
  const stop = (signal: AbortSignal | undefined) => {
    if (signal?.aborted) throw signal.reason;
  };
  // Only a pass is kept, so a host that fixes `meta` under a running store recovers.
  const ready = <T>(
    f: () => MaybePromise<T>,
    signal?: AbortSignal,
    min = SCHEMA,
  ): MaybePromise<T> => {
    if (signal?.aborted) {
      if (driver.sync) throw signal.reason;
      return Promise.reject(signal.reason);
    }
    return okAt >= min
      ? f()
      : then(check(min), () => {
          okAt = Math.max(okAt, min);
          stop(signal);
          return f();
        });
  };

  // An object path is checked like any key, and must also start with "/", which the core always sends.
  const objPath = (p: string) => {
    key(p, "path");
    if (!p.startsWith("/")) throw new TypeError('@restact/store-sql: path must start with "/"');
    return p;
  };
  // The access fields every object and verb row shares.
  const access = (r: Row): Access => ({
    owner: owner(r.owner),
    ...(r.policy == null ? {} : { policy: json(r.policy) as Access["policy"] }),
    version: r.version as string,
  });

  const syncFlag = driver.sync ? { sync: true as const } : {};
  const page = <T>(rows: Row[], item: (r: Row) => T, cursor: (r: Row) => string): Page<T> => {
    const items = rows.slice(0, pageSize);
    const last = items[items.length - 1];
    return rows.length > pageSize && last
      ? { items: items.map(item), next: cursor(last) }
      : { items: items.map(item) };
  };

  // A count or sum as the driver types it (a bigint, a string on Postgres); anything else is not a figure.
  const figure = (v: unknown): number => {
    const n = whole(v);
    if (Number.isNaN(n))
      throw new TypeError("@restact/store-sql: a usage figure is not a whole number");
    return n;
  };

  const objects: ObjectStore = {
    ...syncFlag,
    consistency: "conditional",
    atomicConditional: true,
    getObject: (path, o) => {
      objPath(path);
      return ready(
        () =>
          then(
            all(`SELECT owner, policy, members, version FROM ${objs} WHERE ns = ? AND path = ?`, [
              ns,
              path,
            ]),
            ([r]): Stored | undefined =>
              r && { ...access(r), members: json(r.members) as Stored["members"] },
          ),
        o?.signal,
      );
    },
    getAccess: (path, o) => {
      objPath(path);
      return ready(
        () =>
          then(
            all(`SELECT owner, policy, version FROM ${objs} WHERE ns = ? AND path = ?`, [ns, path]),
            ([r]): Access | undefined => r && access(r),
          ),
        o?.signal,
      );
    },
    putObject: (path, next, ifVersion, o) => {
      objPath(path);
      if (next.owner !== null) key(next.owner, "owner");
      const version = crypto.randomUUID();
      const t = now();
      const slash = path.lastIndexOf("/");
      const body = [next.owner, optJson(next.policy), JSON.stringify(next.members), version];
      return ready(
        () =>
          then(
            ifVersion === null
              ? wrote(
                  `INSERT INTO ${objs} (ns, path, parent, leaf, owner, policy, members, version, created_at, ` +
                    "updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
                  [ns, path, path.slice(0, slash), path.slice(slash + 1), ...body, t, t],
                )
              : wrote(
                  `UPDATE ${objs} SET owner = ?, policy = ?, members = ?, version = ?, updated_at = ? ` +
                    "WHERE ns = ? AND path = ? AND version = ?",
                  [...body, t, ns, path, ifVersion],
                ),
            (won) => (won ? version : false),
          ),
        o?.signal,
      );
    },
    deleteObject: (path, ifVersion, o) => {
      objPath(path);
      return ready(
        () =>
          wrote(`DELETE FROM ${objs} WHERE ns = ? AND path = ? AND version = ?`, [
            ns,
            path,
            ifVersion,
          ]),
        o?.signal,
      );
    },
    // The cursor is the last leaf returned: a keyset position, never an offset.
    children: (path, cursor, o) => {
      objPath(path);
      if (cursor !== undefined) key(cursor, "cursor");
      const after = cursor === undefined ? "" : "AND leaf > ? ";
      return ready(
        () =>
          then(
            all(
              `SELECT path, leaf FROM ${objs} WHERE ns = ? AND parent = ? ${after}ORDER BY leaf LIMIT ?`,
              [ns, path, ...(cursor === undefined ? [] : [cursor]), pageSize + 1],
            ),
            (rows) =>
              page(
                rows,
                (r) => r.path as string,
                (r) => r.leaf as string,
              ),
          ),
        o?.signal,
      );
    },
    // One keyset range over the primary key (ADR 0031 section 2), walked either way: after is exclusive in the walk's
    // direction. prefix ends in "/", so replacing that with "0" is the exact upper bound under byte order; limit + 1
    // rows say whether more remain.
    scanDescending: true,
    scan: (prefix, after, limit, o) => {
      const down = o?.descending === true;
      key(prefix, "scan prefix");
      if (!prefix.startsWith("/") || !prefix.endsWith("/"))
        throw new TypeError('@restact/store-sql: scan prefix must start and end with "/"');
      if (after !== undefined) key(after, "scan after");
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new TypeError("@restact/store-sql: limit must be a positive safe integer");
      }
      const upper = `${prefix.slice(0, -1)}0`;
      return ready(
        () =>
          then(
            all(
              `SELECT path, owner, policy, members, version FROM ${objs} WHERE ns = ? AND path >= ? AND path < ? ` +
                `${after === undefined ? "" : `AND path ${down ? "<" : ">"} ? `}ORDER BY path${down ? " DESC" : ""} LIMIT ?`,
              [ns, prefix, upper, ...(after === undefined ? [] : [after]), limit + 1],
            ),
            (rows) => ({
              items: rows.slice(0, limit).map((r) => ({
                path: r.path as string,
                object: { ...access(r), members: json(r.members) as Stored["members"] },
              })),
              more: rows.length > limit,
            }),
          ),
        o?.signal,
      );
    },
    // Strictly below the path: the primary-key range from path/ to path0, so _ and % are literal and a sibling such
    // as /ab for /a is outside. The owner is compared here, over at most limit + 1 rows.
    foreignBelow: (path, who, limit, o) => {
      objPath(path);
      key(who, "owner");
      if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new TypeError("@restact/store-sql: limit must be a non-negative safe integer");
      }
      return ready(
        () =>
          then(
            all(
              `SELECT owner FROM ${objs} WHERE ns = ? AND path >= ? AND path < ? ORDER BY path LIMIT ?`,
              [ns, `${path}/`, `${path}0`, limit + 1],
            ),
            (rows) =>
              rows.some((r) => r.owner !== who) ? "found" : rows.length > limit ? "bound" : "none",
          ),
        o?.signal,
      );
    },
    // ADR 0033 section 1: an aggregate over the owner's rows through the (ns, owner) index, so nothing is kept that
    // could drift. octet_length reads a value's size without reading the value. Only the null owner leaves out the
    // core's shared records (exact prefix, so no LIKE case folding); a principal's object counts wherever it sits.
    usage: (who, o) => {
      if (who !== null) key(who, "owner");
      return ready(
        () =>
          then(
            all(
              `SELECT COUNT(*) AS n, COALESCE(SUM(octet_length(members)), 0) AS b FROM ${objs} WHERE ns = ? AND ` +
                (who === null
                  ? "owner IS NULL AND path <> '/@shared' AND substr(path, 1, 9) <> '/@shared/'"
                  : "owner = ?"),
              who === null ? [ns] : [ns, who],
            ),
            ([r]) => ({ objects: figure(r?.n), bytes: figure(r?.b) }),
          ),
        o?.signal,
      );
    },
  };

  type Writers = { codeBy?: string; declBy?: string; codeFullAuthority?: true };
  // The writers sit in `extra`; a string is kept for codeBy and declBy, and exactly true for codeFullAuthority.
  const writersIn = (extra: unknown): Writers => {
    const x = extra as { codeBy?: unknown; declBy?: unknown; codeFullAuthority?: unknown } | null;
    return {
      ...(typeof x?.codeBy === "string" ? { codeBy: x.codeBy } : {}),
      ...(typeof x?.declBy === "string" ? { declBy: x.declBy } : {}),
      ...(x?.codeFullAuthority === true ? { codeFullAuthority: true as const } : {}),
    };
  };
  // An extra that is missing or unparseable reads as no writers (not owned) rather than failing the listing.
  const writers = (r: Row): Writers => {
    if (r.extra == null) return {};
    let x: unknown;
    try {
      x = json(r.extra);
    } catch {
      return {};
    }
    return writersIn(x);
  };

  // A stored member of the wrong type must not reach a record; writersIn() adds the valid ones back.
  const withoutWriters = (x: unknown): object => {
    const {
      codeBy: _c,
      declBy: _d,
      codeFullAuthority: _f,
      ...rest
    } = (x ?? {}) as Record<string, unknown>;
    return rest;
  };

  // What a header holds beside its writers.
  const columns = (r: Row) => ({
    pattern: r.pattern as string,
    name: r.name as string,
    declarations: json(r.declarations) as VerbHeader["declarations"],
    ...access(r),
  });
  const header = (r: Row): VerbHeader => ({ ...columns(r), ...writers(r) });

  const verbBody = (rec: Omit<VerbRecord, "version">) => {
    const { pattern, name, declarations, owner: who, policy, lang, code, ...extra } = rec;
    const version = crypto.randomUUID();
    return {
      pattern,
      name,
      version,
      t: now(),
      body: [
        who,
        optJson(policy),
        JSON.stringify(declarations),
        lang,
        new Uint8Array(code),
        JSON.stringify(extra),
        version,
      ],
    };
  };
  const VERB_COLS =
    "ns, name, pattern, owner, policy, declarations, lang, code, extra, version, created_at, updated_at";
  const VERB_SET =
    "owner = ?, policy = ?, declarations = ?, lang = ?, code = ?, extra = ?, version = ?, updated_at = ?";
  const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");

  // The tied write of ADR 0027 section 6: the anchor's new version and the verb row change together or not at all.
  const putBound: VerbStore["putBound"] | undefined =
    dialect.boundWrite === "with" || driver.batch
      ? (rec, ifVersion, anchor, o) => {
          key(rec.pattern, "pattern");
          key(rec.name, "name");
          if (rec.owner !== null) key(rec.owner, "owner");
          objPath(anchor.path);
          const { pattern, name, body, version, t } = verbBody(rec);
          const anchorVersion = crypto.randomUUID();
          const at = [ns, anchor.path];
          const there = [ns, name, pattern];
          const insert = `INSERT INTO ${verbs} (${VERB_COLS}) SELECT ${marks(12)}`;
          const update = `UPDATE ${verbs} SET ${VERB_SET} WHERE ns = ? AND name = ? AND pattern = ? AND version = ?`;
          const row = [ns, name, pattern, ...body, t, t];
          const seen = `SELECT 1 FROM ${verbs} WHERE ns = ? AND name = ? AND pattern = ?`;
          const bump = `UPDATE ${objs} SET version = ?, updated_at = ? WHERE ns = ? AND path = ? AND version = ?`;
          return ready(() => {
            if (dialect.boundWrite === "with") {
              // One statement. a locks the anchor row at the decided version, so putBound calls on one anchor
              // queue. w is the verb write, made only where a returned a row and the verb precondition holds. The
              // final UPDATE bumps the anchor only where w wrote, and its row count is the result: a verb write
              // that lost to a concurrent put or delete leaves the anchor's version unchanged.
              const lock = `WITH a AS (SELECT 1 FROM ${objs} WHERE ns = ? AND path = ? AND version = ? FOR UPDATE), `;
              const have = "EXISTS (SELECT 1 FROM a)";
              const tail = ` UPDATE ${objs} SET version = ?, updated_at = ? WHERE ns = ? AND path = ? AND version = ? AND EXISTS (SELECT 1 FROM w)`;
              const bumpArgs = [anchorVersion, t, ...at, anchor.version];
              const head = [...at, anchor.version];
              return then(
                ifVersion === null
                  ? wrote(
                      `${lock}w AS (${insert} WHERE ${have} ON CONFLICT DO NOTHING RETURNING 1)${tail}`,
                      [...head, ...row, ...bumpArgs],
                    )
                  : wrote(`${lock}w AS (${update} AND ${have} RETURNING 1)${tail}`, [
                      ...head,
                      ...body,
                      t,
                      ...there,
                      ifVersion,
                      ...bumpArgs,
                    ]),
                (won) => (won ? version : false),
              );
            }
            // Two statements in one transaction: the verb write only where the anchor still has the decided version,
            // then the anchor's new version only where the verb row now has the new verb version.
            const anchorOk = `EXISTS (SELECT 1 FROM ${objs} WHERE ns = ? AND path = ? AND version = ?)`;
            const write =
              ifVersion === null
                ? {
                    sql: `${insert} WHERE ${anchorOk} ON CONFLICT DO NOTHING`,
                    params: [...row, ...at, anchor.version],
                  }
                : {
                    sql: `${update} AND ${anchorOk}`,
                    params: [...body, t, ...there, ifVersion, ...at, anchor.version],
                  };
            const tie = {
              sql: `${bump} AND EXISTS (${seen} AND version = ?)`,
              params: [anchorVersion, t, ...at, anchor.version, ...there, version],
            };
            return then(
              (driver.batch as NonNullable<Driver["batch"]>)(
                [write, tie].map((s) => ({ sql: fix(s.sql), params: s.params })),
              ),
              (n) => (n.length === 2 && Number(n[0]) === 1 && Number(n[1]) === 1 ? version : false),
            );
          }, o?.signal);
        }
      : undefined;

  // The patterns P and P/{id}..., the ones anchored at P: a range scan of verbs_pattern, never a LIKE, so _ and % in a
  // path stay literal. The stored patterns treat {id} as a wildcard, so none is anchored at a path that spells it.
  const ANCHORED = "(pattern = ? OR pattern = ? OR (pattern >= ? AND pattern < ?))";
  const anchoredArgs = (path: string): string[] | undefined => {
    if (path.split("/").includes("{id}")) return undefined;
    const idp = path === "" ? "{id}" : `${path}/{id}`;
    return [path, idp, `${idp}/`, `${idp}0`];
  };

  // The tied delete of ADR 0027 section 7: the object and every verb anchored there go together or not at all.
  const deleteBound: VerbStore["deleteBound"] | undefined =
    dialect.boundWrite === "with" || driver.batch
      ? (anchor, o) => {
          objPath(anchor.path);
          const at = [ns, anchor.path, anchor.version];
          const here = "ns = ? AND path = ? AND version = ?";
          const dropObject = `DELETE FROM ${objs} WHERE ${here}`;
          const bound = anchoredArgs(anchor.path.slice(1));
          return ready(() => {
            if (!bound) return wrote(dropObject, at);
            const dropVerbs = `DELETE FROM ${verbs} WHERE ns = ? AND ${ANCHORED}`;
            if (dialect.boundWrite === "with") {
              // One statement. a locks the object's row at the decided version before any verb row is touched, the
              // order putBound locks in, so the two queue and never deadlock. The final DELETE's row count is the result.
              const have = "EXISTS (SELECT 1 FROM a)";
              return wrote(
                `WITH a AS (SELECT 1 FROM ${objs} WHERE ${here} FOR UPDATE), v AS (${dropVerbs} AND ${have}) ` +
                  `${dropObject} AND ${have}`,
                [...at, ns, ...bound, ...at],
              );
            }
            // Two statements in one transaction: the verbs only where the object still has the decided version, then it.
            const stmts = [
              {
                sql: `${dropVerbs} AND EXISTS (SELECT 1 FROM ${objs} WHERE ${here})`,
                params: [ns, ...bound, ...at],
              },
              { sql: dropObject, params: at },
            ];
            return then(
              (driver.batch as NonNullable<Driver["batch"]>)(
                stmts.map((s) => ({ sql: fix(s.sql), params: s.params })),
              ),
              (n) => n.length === 2 && Number(n[1]) === 1,
            );
          }, o?.signal);
        }
      : undefined;

  // A list cursor is the last (name, pattern) returned, as JSON.
  const cursorPos = (cursor: string | undefined): unknown[] => {
    if (cursor === undefined) return [];
    let pos: unknown;
    try {
      pos = JSON.parse(cursor);
    } catch {
      pos = [];
    }
    if (!Array.isArray(pos) || pos.length !== 2 || pos.some((p) => typeof p !== "string")) {
      throw new TypeError("@restact/store-sql: malformed cursor");
    }
    for (const p of pos) key(p as string, "cursor");
    return pos;
  };

  // The candidates statement depends only on whether a name is given and on the path's length, so each text is
  // built and numbered once.
  const candidatesTexts = new Map<string, string>();
  const candidatesText = (named: boolean, shape: "short" | "walk" | "deep"): string => {
    const at = `${shape} ${named}`;
    let text = candidatesTexts.get(at);
    if (text === undefined) {
      text = fix(candidatesSql(named, shape));
      candidatesTexts.set(at, text);
    }
    return text;
  };
  const candidatesSql = (named: boolean, shape: "short" | "walk" | "deep"): string => {
    const nm = named ? "x.name = ? AND " : "";
    const points = dialect.fetch(verbs, `x.ns = ? AND ${nm}${dialect.point("x.pattern", "u.p")}`);
    if (shape === "short")
      return `WITH seg(i, s) AS (${dialect.segments}) SELECT ${HEADER_COLS} FROM (SELECT s AS p FROM seg) u ${points}`;
    const np = "CASE WHEN w.d = 0 THEN c.s ELSE w.p || '/' || c.s END";
    const order = named ? "x.name, x.pattern" : "x.pattern";
    // A correlated scalar probe with LIMIT 1 stays an index probe per prefix; an EXISTS can become a hashed
    // subplan that reads the whole namespace. Unnamed, the probe is the successor of the prefix compared for
    // equality: an equality filter lets Postgres choose a sequential scan per probe when statistics say the table
    // holds few distinct patterns. Named, the probe covers the whole primary key; Dialect.point writes it so Postgres
    // prices it by the index range, not by equality selectivity.
    const seen = (p: string) =>
      named
        ? `(SELECT 1 FROM ${verbs} x WHERE x.ns = ? AND x.name = ? AND ${dialect.point("x.pattern", p)} LIMIT 1) IS NOT NULL`
        : `(SELECT x.pattern FROM ${verbs} x WHERE x.ns = ? AND x.pattern >= ${p} ORDER BY x.pattern LIMIT 1) = ${p}`;
    // Whether a pattern lies below a prefix: the first pattern at or after `prefix/` is below `prefix0`. Unnamed,
    // it reads one index row. Named, the probe can still read other names' rows through verbs_pattern while
    // statistics are stale; ANALYZE usually clears it. No successor (NULL) counts as absent.
    const below = (p: string) =>
      `(SELECT x.pattern FROM ${verbs} x WHERE x.ns = ? AND ${nm}x.pattern >= ${p} || '/' ` +
      `ORDER BY ${order} LIMIT 1) < ${p} || '0'`;
    return (
      `WITH RECURSIVE seg(i, s) AS (${dialect.segments}), ` +
      `w(d, p) AS (SELECT 0, ${dialect.empty} UNION SELECT w.d + 1, ${np} FROM w ` +
      `JOIN (SELECT i, s FROM seg UNION SELECT i, '{id}' FROM seg) c ON c.i = w.d ` +
      `WHERE ${seen(np)} OR ${below(np)}) ` +
      `SELECT ${HEADER_COLS} FROM (SELECT DISTINCT p FROM w) u ` +
      points +
      (shape === "deep"
        ? ` UNION ALL SELECT ${HEADER_COLS} FROM (SELECT DISTINCT p FROM w WHERE d = ${WALK}) u ` +
          dialect.fetch(
            verbs,
            `x.ns = ? AND ${nm}x.pattern >= u.p || '/' AND x.pattern < u.p || '0'`,
          )
        : "")
    );
  };

  const verbStore: VerbStore = {
    ...syncFlag,
    atomicConditional: true,
    anchors: objects,
    ...(putBound ? { putBound } : {}),
    ...(deleteBound ? { deleteBound } : {}),
    anchored: (path, cursor, o) => {
      key(path, "path");
      if (path.startsWith("/")) {
        throw new TypeError('@restact/store-sql: anchored path must not start with "/"');
      }
      const pos = cursorPos(cursor);
      const bound = anchoredArgs(path);
      if (!bound) return ready(() => page([], header, () => ""), o?.signal);
      return ready(
        () =>
          then(
            all(
              `SELECT pattern, name, declarations, owner, policy, version, extra FROM ${verbs} WHERE ns = ? ` +
                `AND ${ANCHORED} ` +
                (cursor === undefined ? "" : "AND (name, pattern) > (?, ?) ") +
                "ORDER BY name, pattern LIMIT ?",
              [ns, ...bound, ...pos, pageSize + 1],
            ),
            (rows) => page(rows, header, (r) => JSON.stringify([r.name, r.pattern])),
          ),
        o?.signal,
      );
    },
    // The cursor is the last (name, pattern) returned, as JSON.
    list: (verb, cursor, o) => {
      if (verb !== undefined) key(verb, "name");
      const pos = cursorPos(cursor);
      return ready(
        () =>
          then(
            all(
              `SELECT pattern, name, declarations, owner, policy, version, extra FROM ${verbs} WHERE ns = ? ` +
                (verb === undefined ? "" : "AND name = ? ") +
                (cursor === undefined ? "" : "AND (name, pattern) > (?, ?) ") +
                "ORDER BY name, pattern LIMIT ?",
              [ns, ...(verb === undefined ? [] : [verb]), ...pos, pageSize + 1],
            ),
            (rows) => page(rows, header, (r) => JSON.stringify([r.name, r.pattern])),
          ),
        o?.signal,
      );
    },
    // One statement. A path of at most SHORT segments probes each pattern of patternsOf. A longer one walks the
    // first WALK segments, keeping a prefix only while a stored pattern equals it or lies in
    // [prefix/, prefix0) (every pattern below it), then reads the patterns that equal a kept prefix. A path longer
    // than WALK also reads the patterns below each prefix kept at depth WALK. Rows are matched against the whole
    // path here, before any JSON is parsed. The walk's two row sources never overlap: a pattern read by equality has
    // at most WALK segments and a pattern read below a depth-WALK prefix has more, and prefixes of one depth are never
    // below each other, so UNION ALL returns each row once. That holds on a UTF-8 database, where byte order and code
    // point order agree.
    candidates: (path, name, o) => {
      if (typeof path !== "string")
        throw new TypeError("@restact/store-sql: path must be a string");
      if (name !== undefined) key(name, "name");
      // A segment a key cannot hold matches only a {id} pattern, so it is replaced and never bound.
      const segs = path === "" ? [] : path.split("/").map((s) => (UNSTORABLE.test(s) ? "{id}" : s));
      const one = name === undefined ? [] : [name];
      const shape = segs.length <= SHORT ? "short" : segs.length > WALK ? "deep" : "walk";
      return ready(
        () =>
          then(
            driver.all(
              candidatesText(name !== undefined, shape),
              shape === "short"
                ? [JSON.stringify(patternsOf(segs)), ns, ...one]
                : [
                    JSON.stringify(segs.slice(0, WALK)),
                    ns,
                    ...one,
                    ns,
                    ...one,
                    ns,
                    ...one,
                    ...(shape === "deep" ? [ns, ...one] : []),
                  ],
            ),
            (rows) => rows.filter((r) => matches(r.pattern as string, segs)).map(header),
          ),
        o?.signal,
      );
    },
    get: (pattern, name, o) => {
      key(pattern, "pattern");
      key(name, "name");
      return ready(
        () =>
          then(
            all(
              `SELECT pattern, name, declarations, owner, policy, version, lang, code, extra FROM ${verbs} ` +
                "WHERE ns = ? AND name = ? AND pattern = ?",
              [ns, name, pattern],
            ),
            ([r]): VerbRecord | undefined => {
              if (!r) return undefined;
              // Parsed once and before the columns. Unlike a listing, a full read fails on an unparseable one.
              const extra = json(r.extra);
              return {
                // `extra` first, so a stored field can never replace a column's.
                ...withoutWriters(extra),
                ...columns(r),
                ...writersIn(extra),
                lang: r.lang as string,
                code: bytes(r.code),
              };
            },
          ),
        o?.signal,
      );
    },
    // The same aggregate over the verbs the owner holds; the code is what is measured (ADR 0033 section 5).
    usage: (who, o) => {
      if (who !== null) key(who, "owner");
      return ready(
        () =>
          then(
            all(
              `SELECT COUNT(*) AS n, COALESCE(SUM(octet_length(code)), 0) AS b FROM ${verbs} WHERE ns = ? AND ` +
                (who === null ? "owner IS NULL" : "owner = ?"),
              who === null ? [ns] : [ns, who],
            ),
            ([r]) => ({ verbs: figure(r?.n), bytes: figure(r?.b) }),
          ),
        o?.signal,
      );
    },
    put: (rec, ifVersion, o) => {
      key(rec.pattern, "pattern");
      key(rec.name, "name");
      if (rec.owner !== null) key(rec.owner, "owner");
      const { pattern, name, body, version, t } = verbBody(rec);
      return ready(
        () =>
          then(
            ifVersion === null
              ? wrote(
                  `INSERT INTO ${verbs} (ns, name, pattern, owner, policy, declarations, lang, code, extra, ` +
                    "version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
                    "ON CONFLICT DO NOTHING",
                  [ns, name, pattern, ...body, t, t],
                )
              : wrote(
                  `UPDATE ${verbs} SET owner = ?, policy = ?, declarations = ?, lang = ?, code = ?, extra = ?, ` +
                    "version = ?, updated_at = ? WHERE ns = ? AND name = ? AND pattern = ? AND version = ?",
                  [...body, t, ns, name, pattern, ifVersion],
                ),
            (won) => (won ? version : false),
          ),
        o?.signal,
      );
    },
    delete: (pattern, name, ifVersion, o) => {
      key(pattern, "pattern");
      key(name, "name");
      return ready(
        () =>
          wrote(`DELETE FROM ${verbs} WHERE ns = ? AND name = ? AND pattern = ? AND version = ?`, [
            ns,
            name,
            pattern,
            ifVersion,
          ]),
        o?.signal,
      );
    },
  };

  // Runs one step per item in order, each after the one before it finished.
  const each = <T>(
    items: T[],
    f: (t: T, i: number) => MaybePromise<unknown>,
    i = 0,
  ): MaybePromise<void> =>
    i === items.length ? undefined : then(f(items[i] as T, i), () => each(items, f, i + 1));

  // The chunk bytes of one generation, in order. A row is converted as its group arrives, so raw rows are not held
  // across groups and an invalid value rejects before the next group is asked for. With `chunksPerRead` the groups
  // are ranges on `i`; a short group ends the loop and `read` reports it as torn. A count that is not a whole
  // number or is negative asks for nothing and reads as torn; a count of 0 with a length of 0 reads as empty bytes.
  const chunkRows = (
    k: string,
    gen: unknown,
    n: number,
    signal?: AbortSignal,
  ): MaybePromise<Uint8Array[]> => {
    if (!(n > 0)) return [];
    // A Uint8Array row is copied once, into `out`; other shapes go through `bytes`.
    const part = (r: Row) => (r.bytes instanceof Uint8Array ? r.bytes : bytes(r.bytes));
    const base = `SELECT bytes FROM ${chunks} WHERE ns = ? AND key = ? AND gen = ?`;
    stop(signal);
    if (!per) return then(all(`${base} ORDER BY i`, [ns, k, gen]), (rows) => rows.map(part));
    const out: Uint8Array[] = [];
    const step = (from: number): MaybePromise<Uint8Array[]> => {
      const to = Math.min(from + per, n);
      stop(signal);
      return then(
        all(`${base} AND i >= ? AND i < ? ORDER BY i`, [ns, k, gen, from, to]),
        (rows) => {
          for (const r of rows) out.push(part(r));
          return rows.length < to - from || to === n ? out : step(to);
        },
      );
    };
    return step(0);
  };

  // One read of the head and its chunks: undefined when there is no head, `{ torn: gen }` when a concurrent put
  // replaced the generation under the read (gen is the head's generation at the start of this read).
  type Torn = { torn: unknown };
  const read = (k: string, signal?: AbortSignal): MaybePromise<Uint8Array | undefined | Torn> => {
    stop(signal); // a retried read after a torn one sends its own head read
    return then(
      all(`SELECT gen, chunks, bytes_len FROM ${arts} WHERE ns = ? AND key = ?`, [ns, k]),
      ([head]) => {
        if (!head) return undefined;
        const n = whole(head.chunks);
        const len = whole(head.bytes_len);
        return then(chunkRows(k, head.gen, n, signal), (parts) => {
          if (parts.length !== n || parts.reduce((a, p) => a + p.length, 0) !== len)
            return { torn: head.gen };
          const out = new Uint8Array(len);
          let at = 0;
          for (const p of parts) {
            out.set(p, at);
            at += p.length;
          }
          return out;
        });
      },
    );
  };

  // After a torn read, `get` reads again once, and again only while the head's generation keeps changing (each
  // change is a put that completed), at most 4 reads in all so a run of puts cannot hold a reader. A head that
  // does not change but reads torn is damaged, and ends the read after two.
  const attempt = (
    k: string,
    tries: number,
    last?: Torn,
    signal?: AbortSignal,
  ): MaybePromise<Uint8Array | undefined> =>
    then(read(k, signal), (r) => {
      if (!r || r instanceof Uint8Array) return r;
      return tries < 4 && (last === undefined || last.torn !== r.torn)
        ? attempt(k, tries + 1, r, signal)
        : undefined;
    });

  // At most one bounded statement per interval, heads in an even clock slot and chunks in an odd one, after the put's
  // own write; a failure never fails the put.
  const sweepOnce = (signal?: AbortSignal): MaybePromise<void> => {
    if (!sweepOpts || signal?.aborted) return undefined;
    const t = now();
    const sk = `${prefix}\0${ns}`;
    const last = sweepState.get(sk);
    if (last !== undefined && t - last < sweepOpts.intervalMs) return undefined;
    sweepState.set(sk, t);
    const heads = Math.floor(t / sweepOpts.intervalMs) % 2 === 0;
    try {
      const r = sweepRun(
        driver,
        dialect,
        prefix,
        ns,
        heads ? "heads" : "chunks",
        t - (heads ? sweepOpts.expireAfterMs : sweepOpts.orphanAfterMs),
      );
      return typeof (r as { then?: unknown } | null)?.then === "function"
        ? (r as Promise<number>).then(
            () => undefined,
            () => undefined,
          )
        : undefined;
    } catch {
      return undefined;
    }
  };

  const artifacts: ArtifactStore = {
    ...syncFlag,
    get: (k, o) => {
      key(k, "artifact key");
      return ready(() => attempt(k, 1, undefined, o?.signal), o?.signal, 1);
    },
    put: (k, data, o) => {
      const signal = o?.signal;
      key(k, "artifact key");
      const g1 = crypto.randomUUID();
      // Copied before any await, so an async driver never sees the caller's memory change; length read once.
      const len = data.length;
      const parts: Uint8Array[] = [];
      for (let at = 0; at < len; at += CHUNK)
        parts.push(new Uint8Array(data.subarray(at, Math.min(at + CHUNK, len))));
      // A loser's delete (`guard`) spares its generation if a head names it, so a driver that under-reports the
      // swap loses no chunks.
      const drop = (gen: string, guard = false) =>
        driver.run(
          fix(
            `DELETE FROM ${chunks} WHERE ns = ? AND key = ? AND gen = ?` +
              (guard
                ? ` AND NOT EXISTS (SELECT 1 FROM ${arts} WHERE ns = ? AND key = ? AND gen = ?)`
                : ""),
          ),
          guard ? [ns, k, gen, ns, k, gen] : [ns, k, gen],
        );
      return ready(
        () =>
          then(all(`SELECT gen FROM ${arts} WHERE ns = ? AND key = ?`, [ns, k]), ([head]) => {
            const g0 = head ? (head.gen as string) : undefined;
            return then(
              each(parts, (p, i) => {
                stop(signal);
                // A chunk that did not land must not get a head: the swap would name missing rows.
                return then(
                  driver.run(
                    fix(
                      `INSERT INTO ${chunks} (ns, key, gen, i, bytes, put_at) VALUES (?, ?, ?, ?, ?, ?)`,
                    ),
                    [ns, k, g1, i, p, now()],
                  ),
                  (n) => {
                    if (Number(n) !== 1) {
                      throw new Error(
                        `@restact/store-sql: a chunk insert changed ${n} rows, not 1`,
                      );
                    }
                  },
                );
              }),
              () => {
                stop(signal);
                const row = [g1, parts.length, len, now()];
                return then(
                  g0 === undefined
                    ? wrote(
                        `INSERT INTO ${arts} (gen, chunks, bytes_len, put_at, ns, key) VALUES (?, ?, ?, ?, ?, ?) ` +
                          "ON CONFLICT DO NOTHING",
                        [...row, ns, k],
                      )
                    : // An upsert, so a head a sweep deleted after the read above gets a fresh one, while a head
                      // another put changed (gen is no longer g0) still wins over this put.
                      wrote(
                        `INSERT INTO ${arts} (gen, chunks, bytes_len, put_at, ns, key) VALUES (?, ?, ?, ?, ?, ?) ` +
                          "ON CONFLICT (ns, key) DO UPDATE SET gen = excluded.gen, chunks = excluded.chunks, " +
                          `bytes_len = excluded.bytes_len, put_at = excluded.put_at WHERE ${arts}.gen = ?`,
                        [...row, ns, k, g0],
                      ),
                  // The winner removes the generation it replaced; a loser removes its own.
                  (won) => {
                    // An abort here leaves the generation the drop would have removed for a sweep. A first put has
                    // nothing to drop and its swap has landed, so it resolves (#240).
                    if (!(won && g0 === undefined)) stop(signal);
                    return then(won ? (g0 === undefined ? 0 : drop(g0)) : drop(g1, true), () =>
                      sweepOnce(signal),
                    );
                  },
                );
              },
            );
          }),
        o?.signal,
        1,
      );
    },
  };

  // ADR 0029. The tables exist from schema 2; a database still at 1 fails the ledger, not the other stores.
  const [led, chg] = [`${prefix}ledger`, `${prefix}ledger_charge`];
  let ledgerOk = false;
  const ledgerReady = <T>(f: () => MaybePromise<T>, signal?: AbortSignal): MaybePromise<T> =>
    ready(
      () => {
        if (ledgerOk) return f();
        const verify = (rows: Row[]) => {
          if (!(rows.length === 1 && whole((rows[0] as Row).value) >= 2)) {
            throw new Error(
              `@restact/store-sql: schema 2 is not installed under prefix ${prefix}; run the exported schema`,
            );
          }
          ledgerOk = true;
          stop(signal);
          return f();
        };
        return then(driver.all(fix(`SELECT value FROM ${meta} WHERE key = 'schema'`), []), verify);
      },
      signal,
      1,
    );
  // A number the caller computes goes into a CAST; anything else would reach the database as NaN or a string.
  const int = (v: unknown, what: string): number => {
    if (!Number.isSafeInteger(v))
      throw new TypeError(`@restact/store-sql: ledger ${what} must be a safe integer`);
    return v as number;
  };
  // A claim is live until retain_until, and a claim (not a done entry) until lease_until.
  const alive = (t: string) =>
    `(${t}retain_until > ? AND (${t}state = 'done' OR ${t}lease_until > ?))`;
  const sizeOf = (r: LedgerReplay | undefined, headers: string | null) =>
    r === undefined ? 0 : r.body.length + (headers === null ? 0 : enc.encode(headers).length);
  const dropClaim = (kind: LedgerKind, scope: string, holder: string, now: number) =>
    wrote(
      `DELETE FROM ${led} WHERE ns = ? AND kind = ? AND scope = ? AND holder = ? AND state = 'claimed' ` +
        "AND retain_until > ? AND lease_until > ?",
      [ns, kind, scope, holder, now, now],
    );
  const ledger: RequestLedger = {
    durable: true,
    ...(rowMax === undefined ? {} : { maxResultBytes: rowMax - LEDGER_ROW_MARGIN }),
    claim: (c, o) =>
      ledgerReady(() => {
        const [now, lease, retain, reserve] = [
          int(c.now, "now"),
          int(c.leaseUntil, "leaseUntil"),
          int(c.retainUntil, "retainUntil"),
          int(c.reserveBytes, "reserveBytes"),
        ];
        const caps = c.caps;
        const [oc, ob, tc, tb] = [
          int(caps.ownerCount, "ownerCount"),
          int(caps.ownerBytes, "ownerBytes"),
          int(caps.totalCount, "totalCount"),
          int(caps.totalBytes, "totalBytes"),
        ];
        const fp = c.fingerprint ?? null;
        // Each kind counts only its own rows (ADR 0029 section 1).
        // The cast keeps SQLite on the owner index here: with a bare `kind` it reads the whole kind through
        // ledger_retain. Postgres drops the cast and picks an index by its statistics.
        const mine = `ns = ? AND CAST(kind AS TEXT) = ? AND owner = ? AND ${alive("")}`;
        const all_ = `ns = ? AND kind = ? AND ${alive("")}`;
        // A claim that reserves no bytes is decided by the counts alone: the byte sums scan every live row of the owner
        // or the kind (ADR 0029 section 1).
        const sums = reserve > 0;
        // One statement: the insert is skipped when a cap refuses it, and a conflicting row is replaced only when it
        // is absent in the sense of the contract. SQLite and D1 serialise writers; on Postgres a race for the last
        // place can overshoot a cap by the number of racers, which the contract allows.
        return then(
          wrote(
            `INSERT INTO ${led} (ns, kind, scope, owner, holder, state, fingerprint, lease_until, retain_until, ` +
              "bytes, status, headers, body) " +
              "SELECT ?, ?, ?, ?, ?, 'claimed', ?, CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS BIGINT), NULL, NULL, NULL " +
              `WHERE (SELECT COUNT(*) FROM ${led} WHERE ${mine}) < CAST(? AS BIGINT) ` +
              (sums
                ? `AND (SELECT COALESCE(SUM(bytes), 0) FROM ${led} WHERE ${mine}) + CAST(? AS BIGINT) <= CAST(? AS BIGINT) `
                : "") +
              `AND (SELECT COUNT(*) FROM ${led} WHERE ${all_}) < CAST(? AS BIGINT) ` +
              (sums
                ? `AND (SELECT COALESCE(SUM(bytes), 0) FROM ${led} WHERE ${all_} AND state = 'done') + CAST(? AS BIGINT) <= CAST(? AS BIGINT) `
                : "") +
              "ON CONFLICT (ns, kind, scope) DO UPDATE SET owner = excluded.owner, holder = excluded.holder, " +
              "state = 'claimed', fingerprint = excluded.fingerprint, lease_until = excluded.lease_until, " +
              "retain_until = excluded.retain_until, bytes = excluded.bytes, status = NULL, headers = NULL, " +
              `body = NULL WHERE NOT ${alive(`${led}.`)}`,
            [
              ...[ns, c.kind, c.scope, c.owner, c.holder, fp],
              ...[lease, retain, reserve],
              ...[ns, c.kind, c.owner, now, now, oc],
              ...(sums ? [ns, c.kind, c.owner, now, now, reserve, ob] : []),
              ...[ns, c.kind, now, now, tc],
              ...(sums ? [ns, c.kind, now, now, reserve, tb] : []),
              ...[now, now],
            ],
          ),
          (won): MaybePromise<LedgerAnswer> => {
            if (won) return { state: "claimed" };
            stop(o?.signal);
            return then(
              all(
                `SELECT holder, state, fingerprint, lease_until, retain_until, status, headers, body FROM ${led} ` +
                  "WHERE ns = ? AND kind = ? AND scope = ?",
                [ns, c.kind, c.scope],
              ),
              (rows): LedgerAnswer => {
                const r = rows[0];
                const done = r?.state === "done";
                if (
                  r === undefined ||
                  !(whole(r.retain_until) > now && (done || whole(r.lease_until) > now))
                ) {
                  // No live row and no insert: a cap refused it (or the row went away in between, which is safe too).
                  return { state: "full" };
                }
                if (
                  c.fingerprint !== undefined &&
                  r.fingerprint != null &&
                  r.fingerprint !== c.fingerprint
                ) {
                  return { state: "mismatch" };
                }
                if (!done) return { state: "in-flight" };
                if (r.status == null) return { state: "done" };
                return {
                  state: "done",
                  result: {
                    status: Number(r.status),
                    headers: json(r.headers) as [string, string][],
                    body: bytes(r.body),
                  },
                };
              },
            );
          },
        );
      }, o?.signal),
    accept: (kind, scope, holder, now, retainUntil, caps, result, o) =>
      ledgerReady(() => {
        const headers = result === undefined ? null : JSON.stringify(result.headers);
        // Live only: a holder past its lease must not add an entry the caps no longer count.
        const t = int(now, "now");
        const size = sizeOf(result, headers);
        // The stored total (done rows, this claim not among them) plus the result must fit the total byte cap. On
        // Postgres, results racing for the last room can each pass and overshoot, like claim (ADR 0029 section 7).
        // A result-less accept stores nothing: it must not pay for the scan or be refused by an overshoot.
        const fits =
          result === undefined
            ? ""
            : `AND (SELECT COALESCE(SUM(d.bytes), 0) FROM ${led} d WHERE d.ns = ? AND d.kind = ? AND d.state = 'done' ` +
              "AND d.retain_until > ?) + CAST(? AS BIGINT) <= CAST(? AS BIGINT)";
        return then(
          wrote(
            `UPDATE ${led} SET state = 'done', retain_until = ?, bytes = ?, status = ?, headers = ?, body = ? ` +
              "WHERE ns = ? AND kind = ? AND scope = ? AND holder = ? AND state = 'claimed' " +
              `AND retain_until > ? AND lease_until > ? ${fits}`,
            [
              int(retainUntil, "retainUntil"),
              size,
              result === undefined ? null : int(result.status, "status"),
              headers,
              result === undefined ? null : new Uint8Array(result.body),
              ns,
              kind,
              scope,
              holder,
              t,
              t,
              ...(result === undefined
                ? []
                : [ns, kind, t, size, int(caps.totalBytes, "totalBytes")]),
            ],
          ),
          // Not stored: no live claim, or the result no longer fits; the claim is dropped to free the key. It skips
          // the stop check on purpose, so an abort cannot leave the key held.
          (stored) => (stored ? true : then(dropClaim(kind, scope, holder, t), () => false)),
        );
      }, o?.signal),
    release: (kind, scope, holder, now, o) =>
      ledgerReady(() => dropClaim(kind, scope, holder, int(now, "now")), o?.signal),
    charge: (owner, window, bound, o) =>
      ledgerReady(
        () =>
          wrote(
            `INSERT INTO ${chg} (ns, owner, win, n) SELECT ?, ?, CAST(? AS BIGINT), 1 WHERE CAST(? AS BIGINT) > 0 ` +
              `AND (SELECT COUNT(*) FROM ${chg} WHERE ns = ? AND owner = ? AND win > CAST(? AS BIGINT)) < 2 ` +
              `ON CONFLICT (ns, owner, win) DO UPDATE SET n = ${chg}.n + 1 WHERE ${chg}.n < CAST(? AS BIGINT)`,
            [ns, owner, int(window, "window"), int(bound, "bound"), ns, owner, window, bound],
          ),
        o?.signal,
      ),
    sweep: (now, limit, o) =>
      ledgerReady(() => {
        const [t, n] = [int(now, "now"), int(limit, "limit")];
        return then(
          driver.run(
            fix(
              `DELETE FROM ${led} WHERE (ns, kind, scope) IN (SELECT ns, kind, scope FROM ${led} ` +
                `WHERE ns = ? AND NOT ${alive("")} LIMIT ?)`,
            ),
            [ns, t, t, n],
          ),
          (gone) => {
            const left = n - Number(gone);
            if (left <= 0) return Number(gone);
            stop(o?.signal);
            // Three newer, one more than charge refuses: a Postgres charge can insert after a sweep (ADR 0029 section 7).
            return then(
              driver.run(
                fix(
                  `DELETE FROM ${chg} WHERE (ns, owner, win) IN (SELECT ns, owner, win FROM (SELECT ns, owner, win, ` +
                    `LEAD(win, 3) OVER (PARTITION BY owner ORDER BY win) AS w3 FROM ${chg} WHERE ns = ?) s ` +
                    "WHERE w3 IS NOT NULL LIMIT ?)",
                ),
                [ns, left],
              ),
              (more) => Number(gone) + Number(more),
            );
          },
        );
      }, o?.signal),
  };

  return {
    objects,
    verbs: verbStore,
    artifacts,
    ledger,
    sweepArtifacts: (o = {}) =>
      sweepArtifacts(driver, dialect, { ...o, prefix, namespace: ns, now }),
  };
}
