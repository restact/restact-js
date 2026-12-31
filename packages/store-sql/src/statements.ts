import type { SqliteLike } from "./sqlite.ts";

type Statement = ReturnType<SqliteLike["prepare"]>;

// A statement keeps its last bound values in SQLite's memory, so one that bound more than this is not kept.
const MAX_BOUND = 16_384;

const size = (p: unknown): number =>
  typeof p === "string" ? p.length : ArrayBuffer.isView(p) ? p.byteLength : 0;

// db.close() finalizes a node:sqlite statement for good, and reading sourceSQL then throws. Asked before a kept
// statement runs, never after it threw: it may have written by then, so running it again could write twice.
const live = (st: Statement): boolean => {
  try {
    return typeof (st as { sourceSQL?: unknown }).sourceSQL === "string";
  } catch {
    return false;
  }
};

export function statementCache(db: SqliteLike, max = 128) {
  // In order of last use, the least recent first.
  const kept = new Map<string, Statement>();
  return <T>(sql: string, params: readonly unknown[], use: (st: Statement) => T): T => {
    const cached = kept.get(sql);
    // Out of the map while it runs: one that throws is not kept, and a re-entrant call prepares its own.
    kept.delete(sql);
    const st = cached && live(cached) ? cached : db.prepare(sql);
    const out = use(st);
    // Only a statement that can say it was finalized is kept: one of bun:sqlite's still writes to a closed database.
    if ("sourceSQL" in st && params.reduce<number>((n, p) => n + size(p), 0) <= MAX_BOUND) {
      kept.delete(sql);
      if (kept.size >= max) kept.delete(kept.keys().next().value as string);
      kept.set(sql, st);
    }
    return out;
  };
}
