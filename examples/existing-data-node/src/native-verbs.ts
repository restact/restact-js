// Two native verbs over the club's loans table. The handlers know the database only through db.query.
import { type NativeVerb, VerbError } from "@restact/core";
import type { ClubDb } from "./db.ts";

// The club's own subject, not a person's: a provider that issued this sub to a user would let them pass an owner matcher.
export const CLUB = "urn:example:club";

type Ctx = Parameters<NativeVerb["handler"]>[0];

// An outage is one the caller may retry. Any other failure is logged for the host, since a thrown error's text is sent
// nowhere, and rethrown so the caller gets the fixed-detail 500.
const failed =
  (db: ClubDb, ctx: Ctx) =>
  (e: unknown): never => {
    if (db.isUnreachable(e)) throw ctx.unavailable(5);
    console.error("loans query failed", e);
    throw e;
  };

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

export function loanVerbs(db: ClubDb): NativeVerb[] {
  return [
    {
      route: "loans:mine",
      kind: "function",
      owner: CLUB,
      policy: { execute: "public" },
      produces: "application/json",
      async handler(ctx) {
        if (ctx.principal.sub === null)
          throw new VerbError("forbidden", "sign in to see your loans");
        // Scoped to the caller. The signal goes to the query function so it can cancel when the request ends.
        const loans = await db
          .query(
            `SELECT loans.id, games.title FROM loans JOIN games ON games.id = loans.game_id
             WHERE loans.member = ? AND loans.returned_at IS NULL ORDER BY loans.id`,
            [ctx.principal.sub],
            { signal: ctx.signal },
          )
          .catch(failed(db, ctx));
        return json(loans);
      },
    },
    {
      route: "loans:return",
      kind: "action",
      owner: CLUB,
      policy: { execute: "public" },
      produces: "application/json",
      async handler(ctx) {
        if (ctx.principal.sub === null)
          throw new VerbError("forbidden", "sign in to return a loan");
        // The input is untrusted, even when another verb composed this one.
        const loan = parseLoan(ctx.input);
        // One conditional UPDATE: of any number of overlapping requests, one changes the row.
        const changed = await db
          .query(
            `UPDATE loans SET returned_at = CURRENT_DATE
             WHERE id = ? AND member = ? AND returned_at IS NULL RETURNING id`,
            [loan, ctx.principal.sub],
            { signal: ctx.signal },
          )
          .catch(failed(db, ctx));
        // Another member's loan and a missing one answer alike.
        if (changed.length === 0)
          throw new VerbError("not-found", "no open loan of yours has that id");
        return json({ returned: loan });
      },
    },
  ];
}

function parseLoan(input: Uint8Array): number {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(input));
  } catch {
    throw new VerbError("invalid-input", "the body must be JSON");
  }
  const loan = (body as { loan?: unknown } | null)?.loan;
  if (typeof loan !== "number" || !Number.isInteger(loan))
    throw new VerbError("invalid-input", 'expected {"loan": <whole number>}');
  return loan;
}
