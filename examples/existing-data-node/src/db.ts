// The club's existing database, standing in for whatever client the app already has. Callers see one function,
// query(sql, params, { signal }), and isUnreachable(error); node:sqlite stays in this file.
// node:sqlite's DatabaseSync is synchronous and stands in for an async client. A real handler never blocks the thread,
// so it calls its client's async API.
// biome-ignore lint/style/noRestrictedImports: the example's own database, not the core; it only runs on Node.
import { DatabaseSync } from "node:sqlite";

export type Row = Record<string, unknown>;
export type Fault = "none" | "outage" | "error";

// What a driver throws when the server cannot be reached; isUnreachable recognises it.
class ConnectionLost extends Error {}

export function createDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE games (id INTEGER PRIMARY KEY, title TEXT NOT NULL, min_players INTEGER NOT NULL, max_players INTEGER NOT NULL);
    CREATE TABLE loans (id INTEGER PRIMARY KEY, game_id INTEGER NOT NULL, member TEXT NOT NULL, returned_at TEXT);
    INSERT INTO games VALUES (1, 'Catan', 3, 4), (2, 'Azul', 2, 4), (3, 'Wingspan', 1, 5);
    INSERT INTO loans VALUES (1, 1, 'alice', NULL), (2, 3, 'bob', NULL), (3, 2, 'alice', NULL),
      (4, 1, 'bob', '2026-01-02');
  `);
  let fault: Fault = "none";

  return {
    async query(
      sql: string,
      params: (string | number)[] = [],
      opts: { signal?: AbortSignal } = {},
    ): Promise<Row[]> {
      // A real query function maps the signal to its client's own cancel; this one only checks it before it runs.
      opts.signal?.throwIfAborted();
      if (fault === "outage") throw new ConnectionLost("connection refused");
      if (fault === "error") throw new Error("secret: syntax error near SELECT in loans");
      return sqlite.prepare(sql).all(...params);
    },
    isUnreachable: (error: unknown): boolean => error instanceof ConnectionLost,
    /** Test seam: make the next queries fail as an outage, or as a bug. */
    setFault(next: Fault): void {
      fault = next;
    },
  };
}

export type ClubDb = ReturnType<typeof createDb>;
