// A read-only ObjectStore over the club's games table: the games row with id 1 is the object at /games/1.
import type { ObjectStore } from "@restact/core";
import type { ClubDb } from "./db.ts";
import { CLUB } from "./native-verbs.ts";

export function gamesStore(db: ClubDb): ObjectStore {
  return {
    consistency: "eventual",
    atomicConditional: false,
    async getObject(path, opts) {
      const id = /^\/games\/([1-9]\d*)$/.exec(path)?.[1];
      if (id === undefined) return undefined;
      const [row] = await db.query(
        "SELECT title, min_players, max_players FROM games WHERE id = ?",
        [Number(id)],
        opts,
      );
      if (row === undefined) return undefined;
      return {
        owner: CLUB,
        policy: { read: "public", write: "owner" },
        // The row's content is its version, so the ETag changes when the row does.
        version: JSON.stringify(row),
        members: row,
      };
    },
  };
}
