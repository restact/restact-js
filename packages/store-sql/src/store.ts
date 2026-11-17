import type {
  Access,
  MaybePromise,
  ObjectStore,
  Page,
  Stored,
  VerbHeader,
  VerbRecord,
  VerbStore,
} from "@restact/core";
import type { Dialect } from "./dialect.ts";
import { key, namespaceOf, pageSizeOf, prefixOf } from "./text.ts";

export type Driver = {
  readonly sync?: true; // every call returns a value, never a promise
  all(sql: string, params: readonly unknown[]): MaybePromise<Record<string, unknown>[]>;
  run(sql: string, params: readonly unknown[]): MaybePromise<number>; // rows changed
};
export type StoreOptions = {
  prefix?: string;
  namespace?: string;
  pageSize?: number;
  now?: () => number; // integer milliseconds; tests inject it
};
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
  throw new TypeError("@restact/store-sql: a stored code value is not bytes");
};
const json = (v: unknown): unknown => JSON.parse(v as string);
const optJson = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(v));
const owner = (v: unknown): string | null => (v == null ? null : (v as string));

export function sqlStore(
  driver: Driver,
  dialect: Dialect,
  opts: StoreOptions = {},
): { objects: ObjectStore; verbs: VerbStore } {
  const prefix = prefixOf(opts.prefix);
  const ns = namespaceOf(opts.namespace);
  const pageSize = pageSizeOf(opts.pageSize);
  const now = opts.now ?? Date.now;
  const [meta, objs, verbs] = ["meta", "objects", "verbs"].map((t) => `${prefix}${t}`) as [
    string,
    string,
    string,
  ];

  // Statements are written with "?" and numbered for the dialect here; no value is ever part of the text.
  const fix = (sql: string) => {
    let i = 0;
    return sql.replace(/\?/g, () => dialect.param(++i));
  };
  const all = (sql: string, params: unknown[]) => driver.all(fix(sql), params);
  // A write wins only when exactly one row changed.
  const wrote = (sql: string, params: unknown[]) =>
    then(driver.run(fix(sql), params), (n) => n === 1);

  const schemaError = (cause?: unknown) =>
    new Error(
      `@restact/store-sql: schema 1 is not installed under prefix ${prefix}; run the exported schema`,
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
  const check = (): MaybePromise<void> => {
    const verify = (rows: Row[]) => {
      const m = Object.fromEntries(rows.map((r) => [r.key, whole(r.value)]));
      if (!(m.compat !== undefined && m.schema !== undefined && m.compat <= 1 && 1 <= m.schema)) {
        throw schemaError();
      }
    };
    let r: MaybePromise<Row[]>;
    try {
      r = driver.all(fix(`SELECT key, value FROM ${meta} WHERE key IN ('schema', 'compat')`), []);
    } catch (e) {
      throw schemaError(e);
    }
    return typeof (r as { then?: unknown }).then === "function"
      ? (r as Promise<Row[]>).then(verify, (e) => {
          throw schemaError(e);
        })
      : verify(r as Row[]);
  };
  let ok = false;
  if (driver.sync) {
    check();
    ok = true;
  }
  // Only a pass is kept, so a host that fixes `meta` under a running store recovers.
  const ready = <T>(f: () => MaybePromise<T>): MaybePromise<T> =>
    ok
      ? f()
      : then(check(), () => {
          ok = true;
          return f();
        });

  const syncFlag = driver.sync ? { sync: true as const } : {};
  const page = <T>(rows: Row[], item: (r: Row) => T, cursor: (r: Row) => string): Page<T> => {
    const items = rows.slice(0, pageSize);
    const last = items[items.length - 1];
    return rows.length > pageSize && last
      ? { items: items.map(item), next: cursor(last) }
      : { items: items.map(item) };
  };

  const objects: ObjectStore = {
    ...syncFlag,
    consistency: "conditional",
    atomicConditional: true,
    getObject: (path) => {
      key(path, "path");
      return ready(() =>
        then(
          all(`SELECT owner, policy, members, version FROM ${objs} WHERE ns = ? AND path = ?`, [
            ns,
            path,
          ]),
          ([r]): Stored | undefined =>
            r && {
              owner: owner(r.owner),
              ...(r.policy == null ? {} : { policy: json(r.policy) as Access["policy"] }),
              members: json(r.members) as Stored["members"],
              version: r.version as string,
            },
        ),
      );
    },
    getAccess: (path) => {
      key(path, "path");
      return ready(() =>
        then(
          all(`SELECT owner, policy, version FROM ${objs} WHERE ns = ? AND path = ?`, [ns, path]),
          ([r]): Access | undefined =>
            r && {
              owner: owner(r.owner),
              ...(r.policy == null ? {} : { policy: json(r.policy) as Access["policy"] }),
              version: r.version as string,
            },
        ),
      );
    },
    putObject: (path, next, ifVersion) => {
      key(path, "path");
      if (next.owner !== null) key(next.owner, "owner");
      const version = crypto.randomUUID();
      const t = now();
      const slash = path.lastIndexOf("/");
      const body = [next.owner, optJson(next.policy), JSON.stringify(next.members), version];
      return ready(() =>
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
      );
    },
    deleteObject: (path, ifVersion) => {
      key(path, "path");
      return ready(() =>
        wrote(`DELETE FROM ${objs} WHERE ns = ? AND path = ? AND version = ?`, [
          ns,
          path,
          ifVersion,
        ]),
      );
    },
    // The cursor is the last leaf returned: a keyset position, never an offset.
    children: (path, cursor) => {
      key(path, "path");
      const after = cursor === undefined ? "" : "AND leaf > ? ";
      return ready(() =>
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
      );
    },
  };

  const header = (r: Row): VerbHeader => ({
    pattern: r.pattern as string,
    name: r.name as string,
    declarations: json(r.declarations) as VerbHeader["declarations"],
    owner: owner(r.owner),
    ...(r.policy == null ? {} : { policy: json(r.policy) as Access["policy"] }),
    version: r.version as string,
  });

  const verbStore: VerbStore = {
    ...syncFlag,
    atomicConditional: true,
    // The cursor is the last (name, pattern) returned, as JSON.
    list: (verb, cursor) => {
      if (verb !== undefined) key(verb, "name");
      let pos: unknown[] = [];
      if (cursor !== undefined) {
        pos = JSON.parse(cursor);
        if (!Array.isArray(pos) || pos.length !== 2 || pos.some((p) => typeof p !== "string")) {
          throw new TypeError("@restact/store-sql: malformed cursor");
        }
      }
      return ready(() =>
        then(
          all(
            `SELECT pattern, name, declarations, owner, policy, version FROM ${verbs} WHERE ns = ? ` +
              (verb === undefined ? "" : "AND name = ? ") +
              (cursor === undefined ? "" : "AND (name, pattern) > (?, ?) ") +
              "ORDER BY name, pattern LIMIT ?",
            [ns, ...(verb === undefined ? [] : [verb]), ...pos, pageSize + 1],
          ),
          (rows) => page(rows, header, (r) => JSON.stringify([r.name, r.pattern])),
        ),
      );
    },
    get: (pattern, name) => {
      key(pattern, "pattern");
      key(name, "name");
      return ready(() =>
        then(
          all(
            `SELECT pattern, name, declarations, owner, policy, version, lang, code, extra FROM ${verbs} ` +
              "WHERE ns = ? AND name = ? AND pattern = ?",
            [ns, name, pattern],
          ),
          ([r]): VerbRecord | undefined =>
            r && {
              // `extra` first, so a stored field can never replace a column's.
              ...(json(r.extra) as object),
              ...header(r),
              lang: r.lang as string,
              code: bytes(r.code),
            },
        ),
      );
    },
    put: (rec, ifVersion) => {
      key(rec.pattern, "pattern");
      key(rec.name, "name");
      if (rec.owner !== null) key(rec.owner, "owner");
      const { pattern, name, declarations, owner: o, policy, lang, code, ...extra } = rec;
      const version = crypto.randomUUID();
      const t = now();
      const body = [
        o,
        optJson(policy),
        JSON.stringify(declarations),
        lang,
        new Uint8Array(code),
        JSON.stringify(extra),
        version,
      ];
      return ready(() =>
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
      );
    },
    delete: (pattern, name, ifVersion) => {
      key(pattern, "pattern");
      key(name, "name");
      return ready(() =>
        wrote(`DELETE FROM ${verbs} WHERE ns = ? AND name = ? AND pattern = ? AND version = ?`, [
          ns,
          name,
          pattern,
          ifVersion,
        ]),
      );
    },
  };

  return { objects, verbs: verbStore };
}
