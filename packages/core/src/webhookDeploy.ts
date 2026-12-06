// Webhook verification at deploy time (ADR 0032 sections 1 and 4): the option's checks, the stored `verify` member and
// the reference checks a deployer passes. The key is read here only to measure it and never leaves this module.

import type { Deadline } from "./deadline.ts";
import { checkCaps } from "./idempotency.ts";
import { decide, FAIL, guard, unavailable } from "./objects.ts";
import { problem } from "./problem.ts";
import type { Secrets } from "./secrets.ts";
import type {
  CoreOptions,
  Json,
  LedgerCaps,
  ObjectStore,
  Principal,
  RequestLedger,
  WebhookAudit,
} from "./types.ts";
import { KEY_FLOOR, keyBytes, SCHEMES, type Scheme } from "./webhook.ts";
import type { DeliveryVerifier } from "./webhookDelivery.ts";

export type WebhooksConfig = {
  ledger: RequestLedger;
  maxBytes: number;
  deliveriesPerDay: number;
  // The caps of every delivery's ledger claim, counted among deliveries only (ADR 0032 section 1).
  caps: LedgerCaps;
  // When the ledger's sweep last started; the sweepOnce function is idempotency's, the state is this option's own.
  sweep: { last: number };
  audit?: (r: WebhookAudit) => void;
};
// What createCore adds: the claim's lease and the verifier of steps 1 to 6.
export type WebhooksCtx = WebhooksConfig & { leaseMs: number; verifier: DeliveryVerifier };
export type StoredVerify = { scheme: Scheme; secret: string; acceptedBy: string };

const DEFAULT_DELIVERIES_PER_DAY = 65536;
// totalCount is sized to a claim's cost, ownerCount to a quarter of it so no one owner fills it (section 1).
const DEFAULT_CAPS: LedgerCaps = {
  ownerCount: 16_384,
  ownerBytes: 16 * 1024 * 1024,
  totalCount: 65_536,
  totalBytes: 256 * 1024 * 1024,
};

// Validated whole, so the feature is never half on and the token never silently absent.
export function checkWebhooks(
  raw: NonNullable<CoreOptions["webhooks"]> | unknown,
  has: { httpVerbs: boolean; secrets: boolean },
  maxInput: number,
): WebhooksConfig {
  const bad = (why: string): never => {
    throw new TypeError(`createCore: webhooks ${why}`);
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return bad("must be an object");
  if (!has.httpVerbs) return bad("needs the httpVerbs option");
  if (!has.secrets) return bad("needs the secrets option");
  const { ledger, maxBytes, deliveriesPerDay, audit, caps } = raw as Record<string, unknown>;
  const l = ledger as Partial<RequestLedger> | null | undefined;
  if (typeof l !== "object" || l === null) return bad("needs a ledger");
  // A replay record that a restart forgets would run a captured delivery again.
  if (l.durable !== true) return bad("needs a durable ledger (ledger.durable must be true)");
  if (
    maxBytes !== undefined &&
    !(Number.isInteger(maxBytes) && (maxBytes as number) >= 1 && (maxBytes as number) <= maxInput)
  ) {
    return bad(`maxBytes must be an integer from 1 to ${maxInput}`);
  }
  if (
    deliveriesPerDay !== undefined &&
    !(Number.isSafeInteger(deliveriesPerDay) && (deliveriesPerDay as number) >= 1)
  ) {
    return bad("deliveriesPerDay must be a safe integer of at least 1");
  }
  if (audit !== undefined && typeof audit !== "function") return bad("audit must be a function");
  const checked = checkCaps(caps, DEFAULT_CAPS, "webhooks.caps");
  return {
    caps: checked,
    sweep: { last: -Infinity },
    ledger: l as RequestLedger,
    maxBytes: (maxBytes as number | undefined) ?? maxInput,
    deliveriesPerDay: (deliveriesPerDay as number | undefined) ?? DEFAULT_DELIVERIES_PER_DAY,
    ...(audit ? { audit: audit as NonNullable<WebhooksCtx["audit"]> } : {}),
  };
}

export const ANONYMOUS: Principal = {
  sub: null,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
};

// The stored `httpVerb.verify`, read defensively: a record from another host may hold anything. "malformed" is a
// `verify` member that is not {scheme, secret, acceptedBy}; "unreadable" is a read that throws.
export function storedVerify(
  declarations: unknown,
): StoredVerify | "malformed" | "unreadable" | undefined {
  try {
    const h = (declarations as { httpVerb?: unknown } | null)?.httpVerb;
    if (typeof h !== "object" || h === null || !("verify" in h)) return undefined;
    const v = (h as { verify: unknown }).verify;
    if (typeof v !== "object" || v === null || Array.isArray(v)) return "malformed";
    const { scheme, secret, acceptedBy } = v as Record<string, unknown>;
    if (
      !(SCHEMES as readonly unknown[]).includes(scheme) ||
      typeof secret !== "string" ||
      typeof acceptedBy !== "string"
    ) {
      return "malformed";
    }
    return { scheme: scheme as Scheme, secret, acceptedBy };
  } catch {
    return "unreadable";
  }
}

// `verify` as discovery and meta show it: the scheme alone, never the reference or the accepting subject.
export const shownVerify = (declarations: unknown): { scheme: Scheme } | undefined => {
  const v = storedVerify(declarations);
  return typeof v === "object" ? { scheme: v.scheme } : undefined;
};

export const SHARED_SECRET_WARNING =
  "the reference lists more than one route: a delivery signed with this secret is accepted once at each listed " +
  "route, so a delivery captured at one route can run once at another; use one secret per route";

const refuse = (code: string) => problem(403, code);

type Reader = {
  store: ObjectStore;
  secrets?: Secrets;
  dl: Deadline;
};

// Item 4 of section 4, first refusal that applies. The route is written as discovery writes it and the deployer's
// subject is compared byte for byte. Returns the number of distinct routes the reference lists.
export async function checkReference(
  ctx: Reader,
  p: Principal,
  route: string,
  secret: string,
  scheme: Scheme,
): Promise<Response | { listed: number }> {
  const secrets = ctx.secrets as Secrets;
  // Canonical as restactd judges it: every segment non-empty, so a "{id}" segment cannot match an empty one.
  const canonical =
    secret.startsWith("/") &&
    secret
      .slice(1)
      .split("/")
      .every((s) => s !== "");
  if (!canonical || !secrets.isMount(secret)) return refuse("secret-not-mount");
  const got = await guard(() => ctx.dl.gate((o) => ctx.store.getObject(secret, o)));
  if (got === FAIL) return unavailable(ctx.dl);
  // An absent reference and an unreadable one answer alike; a stored policy that does not parse is 503 (ADR 0032).
  if (!got) return refuse("secret-denied");
  const d = decide(got, p);
  if (!d) return unavailable(ctx.dl);
  if (!d.canRead) return refuse("secret-denied");
  const listed = verifiersOf(got.members.verifiers, route, p.sub);
  if (listed === undefined) return refuse("secret-not-bound");
  const version = got.members.version;
  if (typeof version !== "string") return refuse("secret-too-short");
  let value: unknown;
  try {
    value = await ctx.dl.gate((o) => secrets.backend.resolve({ path: secret, version }, o));
  } catch {
    // The backend's text is dropped: it may quote the key.
    return unavailable(ctx.dl);
  }
  // A backend that returns nothing for a version the object names has lost the key.
  if (value === undefined) return unavailable(ctx.dl);
  const bytes = typeof value === "string" ? keyBytes(scheme, value) : undefined;
  const short = bytes === undefined || bytes.length < KEY_FLOOR;
  bytes?.fill(0);
  return short ? refuse("secret-too-short") : { listed };
}

// The routes a `verifiers` member lists for this owner, or undefined when it does not list this route. A member that
// does not parse lists nothing.
export function verifiersOf(
  member: Json | undefined,
  route: string,
  owner: string | null,
): number | undefined {
  if (typeof member !== "string") return undefined;
  let list: unknown;
  try {
    list = JSON.parse(member);
  } catch {
    return undefined;
  }
  if (!Array.isArray(list)) return undefined;
  const mine = list.filter((e): e is { route: string; owner: string } => {
    const o = e as Record<string, unknown> | null;
    return (
      typeof o === "object" &&
      o !== null &&
      typeof o.route === "string" &&
      typeof o.owner === "string"
    );
  });
  return mine.some((e) => e.route === route && e.owner === owner)
    ? new Set(mine.map((e) => e.route)).size
    : undefined;
}
