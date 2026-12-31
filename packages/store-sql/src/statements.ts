import type { SqliteLike } from "./sqlite.ts";

type Statement = ReturnType<SqliteLike["prepare"]>;

// A statement keeps its last bound values in SQLite's memory, so one that bound more than this is not kept.
const MAX_BOUND = 16_384;

const size = (p: unknown): number =>
  typeof p === "string" ? p.length : ArrayBuffer.isView(p) ? p.byteLength : 0;

export function statementCache(db: SqliteLike, max = 128) {
  // In order of last use, the least recent first.
  const kept = new Map<string, Statement>();
  return <T>(sql: string, params: readonly unknown[], use: (st: Statement) => T): T => {
    const cached = kept.get(sql);
    // Out of the map while it runs: one that throws is not kept, and a re-entrant call prepares its own.
    kept.delete(sql);
    let st = cached ?? db.prepare(sql);
    let out: T;
    try {
      out = use(st);
    } catch (e) {
      // db.close() finalizes a kept statement, which then throws before running: a fresh one works or says why not.
      if (!cached || (e as { code?: unknown } | null)?.code !== "ERR_INVALID_STATE") throw e;
      st = db.prepare(sql);
      out = use(st);
    }
    if (params.reduce<number>((n, p) => n + size(p), 0) <= MAX_BOUND) {
      kept.delete(sql);
      if (kept.size >= max) kept.delete(kept.keys().next().value as string);
      kept.set(sql, st);
    }
    return out;
  };
}
