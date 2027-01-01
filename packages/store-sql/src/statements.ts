import type { SqliteLike } from "./sqlite.ts";

type Statement = ReturnType<SqliteLike["prepare"]>;

// A statement keeps its last bound values in SQLite's memory, so one that bound more than this is not kept.
const MAX_BOUND = 16_384;

const size = (p: unknown): number =>
  typeof p === "string" ? p.length : ArrayBuffer.isView(p) ? p.byteLength : 0;

// db.close() finalizes a node:sqlite statement for good, and its sourceSQL getter then throws. Asked before a
// statement runs, never after: it may have written by then, so neither a retry nor a new error is safe. A statement
// without the getter cannot say, and one of bun:sqlite's still writes to a closed database, so it is not kept.
const live = (st: Statement): boolean => {
  try {
    // Node has the getter on the statement, Deno on its prototype. A wrapper's copy of the text is not one.
    const own = Object.getOwnPropertyDescriptor(st, "sourceSQL");
    const at = own ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(st), "sourceSQL");
    return typeof at?.get?.call(st) === "string";
  } catch {
    return false;
  }
};

export function statementCache(db: SqliteLike, max = 128) {
  // In order of last use, the least recent first.
  const kept = new Map<string, Statement>();
  return <T>(sql: string, params: readonly unknown[], use: (st: Statement) => T): T => {
    let st = kept.get(sql);
    // Out of the map while it runs: one that throws is not kept, and a re-entrant call prepares its own.
    kept.delete(sql);
    let keep = st !== undefined && live(st);
    if (st === undefined || !keep) {
      st = db.prepare(sql);
      keep = live(st);
    }
    const out = use(st);
    if (keep && params.reduce<number>((n, p) => n + size(p), 0) <= MAX_BOUND) {
      kept.delete(sql);
      if (kept.size >= max) kept.delete(kept.keys().next().value as string);
      kept.set(sql, st);
    }
    return out;
  };
}
