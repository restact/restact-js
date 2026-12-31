// The club's existing database reached two ways: native verbs that wrap its operations, and a store that serves its
// rows as objects. Two cores, because a member's uploaded verb needs writable stores and the games core is read-only;
// the split holds under strict object binding, which is the default once a principal provider is set.
import { createCore, memoryStore, type ObjectStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { createPool } from "@restact/runner/node";
import { SignJWT } from "jose";
import { type ClubDb, createDb } from "./db.ts";
import { gamesStore } from "./games-store.ts";
import { CLUB, loanVerbs } from "./native-verbs.ts";

export type Core = ReturnType<typeof createCore>;

export interface Example {
  loans: Core;
  games: Core;
  db: ClubDb;
  /** A bearer token for `sub`, signed with this example's own key. */
  token(sub: string): Promise<string>;
  close(): Promise<void>;
}

export interface Reply {
  status: number;
  headers: Headers;
  text: string;
  body: unknown;
}

// A member's script: it composes the native verb, so each caller gets their own titles.
export const TITLES_SOURCE = `\
function invoke() {
  const loans = JSON.parse(compose("loans:mine"));
  return JSON.stringify(loans.map((loan) => loan.title));
}
`;

// Each core has its own base path, so a host can mount both on one server.
const BASES = { loans: "/restact", games: "/restact-games" } as const;

// A native verb runs without its anchor object. The host creates it anyway so no member can: the first to PUT a path
// owns it and can deploy verbs there. On a restart the write answers false because the object exists, so the check
// reads the owner back and stops startup if it is not the host's. An anchor holds nothing, so anyone may read it and
// a member's write there is 403.
export async function claimAnchors(objects: ObjectStore): Promise<void> {
  for (const path of ["/loans", "/members"]) {
    await objects.putObject?.(path, { owner: CLUB, members: {}, policy: { read: "public" } }, null);
    if ((await objects.getObject(path))?.owner !== CLUB)
      throw new Error(`${path} is not owned by the host`);
  }
}

export async function createExample(): Promise<Example> {
  // A fresh key per run, so a token dies with the process.
  const key = crypto.getRandomValues(new Uint8Array(32));
  const principal = bearerProvider({
    issuer: "local",
    audience: "restact",
    algorithms: ["HS256"],
    key,
  });
  const runner = createPool({ size: 1 });
  const db = createDb();
  // A real host loads one stable key from its configuration, shared by every instance, so an ETag survives a restart.
  const etagKey = crypto.getRandomValues(new Uint8Array(32));
  const common = { runner, principal, etagKey };

  const stores = memoryStore();
  await claimAnchors(stores.objects);

  const loans = createCore({
    ...common,
    basePath: BASES.loans,
    ...stores,
    nativeVerbs: loanVerbs(db),
  });

  // The games core serves the host's rows and takes no uploads: its verb store has no write methods.
  const { verbs, artifacts } = memoryStore();
  const { put, delete: del, putBound, deleteBound, ...readOnlyVerbs } = verbs;
  const games = createCore({
    ...common,
    basePath: BASES.games,
    objects: gamesStore(db),
    verbs: readOnlyVerbs,
    artifacts,
  });

  const token = (sub: string) =>
    new SignJWT()
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("local")
      .setAudience("restact")
      .setSubject(sub)
      .setExpirationTime("1h")
      .sign(key);
  return { loans, games, db, token, close: () => runner.close() };
}

// One request through a core, as `who` (no Authorization header when null). The body is parsed JSON when the answer
// says it is JSON, else text.
export async function call(
  ex: Example,
  which: "loans" | "games",
  who: string | null,
  method: string,
  path: string,
  opts: { body?: string; type?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...opts.headers };
  if (who !== null) headers.authorization = `Bearer ${await ex.token(who)}`;
  if (opts.type) headers["content-type"] = opts.type;
  const url = `http://localhost${BASES[which]}${path}`;
  const res = await ex[which].fetch(
    new Request(url, { method, headers, ...(opts.body === undefined ? {} : { body: opts.body }) }),
    {},
    new URL(url).pathname,
  );
  const text = await res.text();
  const json = /json/.test(res.headers.get("content-type") ?? "") && text !== "";
  return { status: res.status, headers: res.headers, text, body: json ? JSON.parse(text) : text };
}
