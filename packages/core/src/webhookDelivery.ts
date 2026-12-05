// Webhook delivery verification (ADR 0032 section 5, steps 1, 2 and 4 to 6): the size bound, the route, the scheme's
// fields, the key and the signature. It runs no verb and claims no replay record. The key lives only in this module
// and never reaches an answer, an audit record or the console.

import type { Deadline } from "./deadline.ts";
import { requestTimeout } from "./deadline.ts";
import { FAIL, guard, readBytes } from "./objects.ts";
import { admitsSubjectOnly, parseStored } from "./policy.ts";
import { problem } from "./problem.ts";
import type { Secrets } from "./secrets.ts";
import type { ObjectStore } from "./types.ts";
import {
  type AuditReason,
  importKey,
  KEY_FLOOR,
  keyBytes,
  mac,
  matches,
  parseFields,
  type Scheme,
  signedContent,
} from "./webhook.ts";
import { storedVerify, verifiersOf, type WebhooksCtx } from "./webhookDeploy.ts";

export type DeliveryRecord = {
  owner: string | null;
  // The route pattern the verb is bound at, without a leading slash.
  pattern: string;
  name: string;
  declarations: unknown;
};
export type DeliveryInput = {
  request: Request;
  record: DeliveryRecord;
  // The decoded object path the request named, in pattern form, without a leading slash.
  path: string;
  dl: Deadline;
};
export type DeliveryVerifier = {
  verify(input: DeliveryInput): Promise<Response | { body: Uint8Array }>;
};

const KEY_TTL_MS = 60_000;
const KEY_ENTRIES = 1024;
const REFRESH_MS = 10_000;
const AUDIT_WINDOW_MS = 1000;

const SIGNED_ONLY = "this route accepts only signed deliveries";
const WRONG_ROUTE = "this verb accepts only signed deliveries at its own route";

// One answer for every step 5 cause, so a sender cannot tell which condition failed.
const cannotVerify = () =>
  problem(503, "unavailable", {}, { detail: "this route cannot verify deliveries now" });
const invalid = (why: string) =>
  problem(403, "signature-invalid", {}, { detail: `${SIGNED_ONLY}: ${why}` });

type Entry = { key: CryptoKey; at: number; refreshedAt?: number };
type Loaded = CryptoKey | "key-too-short" | "secret-unavailable" | "timeout";

export function createDeliveryVerifier(o: {
  store: ObjectStore;
  secrets: Secrets;
  webhooks: WebhooksCtx;
  now: () => number;
}): DeliveryVerifier {
  const { store, secrets, webhooks, now } = o;
  // CryptoKeys only: the bytes are wiped at import. Insertion order is the eviction order.
  const keys = new Map<string, Entry>();
  const lines = new Map<string, { since: number; dropped: number }>();

  function print(route: string, scheme: string, reason: string) {
    const k = `${route}\0${reason}`;
    const t = now();
    const w = lines.get(k);
    if (w && t - w.since < AUDIT_WINDOW_MS) {
      w.dropped++;
      return;
    }
    lines.set(k, { since: t, dropped: 0 });
    const more = w && w.dropped > 0 ? ` (${w.dropped} more in the last second)` : "";
    console.warn(
      `restact: webhook delivery refused: route=${route} scheme=${scheme} reason=${reason}${more}`,
    );
  }

  // The sink is the host's code: its throw or rejection never reaches the delivery's answer.
  // Open: an open question on #76 (Q9).
  function audit(route: string, scheme: string, reason: AuditReason) {
    const sink = webhooks.audit;
    if (!sink) return print(route, scheme, reason);
    try {
      const r: unknown = sink({ route, scheme, reason });
      if (typeof (r as { then?: unknown } | null)?.then === "function") {
        (r as Promise<unknown>).then(undefined, () => print(route, scheme, reason));
      }
    } catch {
      print(route, scheme, reason);
    }
  }

  async function load(
    path: string,
    version: string,
    scheme: Scheme,
    dl: Deadline,
  ): Promise<Loaded> {
    let value: unknown;
    try {
      value = await dl.gate((g) => secrets.backend.resolve({ path, version }, g));
    } catch {
      // The backend's text is dropped: it may quote the key.
      return dl.expired() ? "timeout" : "secret-unavailable";
    }
    if (value === undefined) return "secret-unavailable";
    const bytes = typeof value === "string" ? keyBytes(scheme, value) : undefined;
    if (bytes === undefined || bytes.length < KEY_FLOOR) {
      bytes?.fill(0);
      return "key-too-short";
    }
    return importKey(bytes);
  }

  function keep(id: string, key: CryptoKey, at: number, refreshedAt?: number) {
    keys.delete(id);
    keys.set(id, { key, at, ...(refreshedAt === undefined ? {} : { refreshedAt }) });
    if (keys.size > KEY_ENTRIES) keys.delete(keys.keys().next().value as string);
  }

  async function verify({ request, record, path, dl }: DeliveryInput) {
    const route = `${record.pattern}:${record.name}`;
    const v = storedVerify(record.declarations);
    // A gated record whose verify member is unreadable cannot be checked: refuse like a lost key.
    if (typeof v !== "object") {
      audit(route, "unknown", "not-bound");
      return cannotVerify();
    }
    const { scheme } = v;
    const refuse = (reason: AuditReason, res: Response) => {
      audit(route, scheme, reason);
      return res;
    };

    // Step 1: the bound holds before and while the body is read.
    const declared = request.headers.get("content-length");
    if (
      declared !== null &&
      /^[0-9]{1,15}$/.test(declared) &&
      Number(declared) > webhooks.maxBytes
    ) {
      return refuse("too-large", problem(413, "payload-too-large"));
    }
    const read = await readBytes(request, webhooks.maxBytes, dl);
    if (read instanceof Response) return read;
    if (read === null) return refuse("too-large", problem(413, "payload-too-large"));
    const body = read;

    // Step 2.
    if (path !== record.pattern)
      return refuse("wrong-route", problem(403, "forbidden", {}, { detail: WRONG_ROUTE }));

    // Step 4.
    const t = now();
    const fields = parseFields(scheme, request.headers, BigInt(Math.floor(t / 1000)));
    if (!fields.ok) return refuse(fields.reason, invalid(fields.reason));
    const { parsed } = fields;

    // Step 5: every delivery re-reads the reference, so a revoked listing or a narrowed read stops it at once.
    if (record.owner === null || record.owner !== v.acceptedBy)
      return refuse("owner-changed", cannotVerify());
    if (!v.secret.startsWith("/") || !secrets.isMount(v.secret))
      return refuse("not-bound", cannotVerify());
    const got = await guard(() => dl.gate((g) => store.getObject(v.secret, g)));
    if (got === FAIL)
      return dl.expired() ? requestTimeout() : refuse("secret-unavailable", cannotVerify());
    // An absent reference and a stored policy that does not parse answer as a read that is denied.
    // Open: an open question on #76 (Q6).
    const rules = got === undefined ? undefined : parseStored(got.policy);
    if (!got || !rules || !admitsSubjectOnly(rules.read, record.owner, got.owner)) {
      return refuse("secret-denied", cannotVerify());
    }
    if (verifiersOf(got.members.verifiers, route, record.owner) === undefined) {
      return refuse("not-bound", cannotVerify());
    }
    const version = got.members.version;
    if (typeof version !== "string") return refuse("key-too-short", cannotVerify());

    const id = JSON.stringify([v.secret, version]);
    let entry = keys.get(id);
    if (entry && t - entry.at >= KEY_TTL_MS) {
      keys.delete(id);
      entry = undefined;
    }
    let fresh = false;
    if (!entry) {
      const k = await load(v.secret, version, scheme, dl);
      if (typeof k === "string") {
        return k === "timeout" ? requestTimeout() : refuse(k, cannotVerify());
      }
      keep(id, k, t);
      entry = keys.get(id) as Entry;
      fresh = true;
    }

    // Step 6.
    const content = signedContent(parsed, body);
    if (matches(parsed.candidates, await mac(entry.key, content))) return { body };
    if (fresh) {
      // The key was just read, so there is nothing newer to fetch.
      keep(id, entry.key, entry.at, t);
      return refuse("mismatch", invalid("the signature does not match"));
    }
    // A rotated key under the same version is picked up by one refresh per window, so forgeries cannot drive reads.
    if (entry.refreshedAt !== undefined && t - entry.refreshedAt < REFRESH_MS) {
      return refuse("rate-limited", invalid("the signature does not match"));
    }
    const k = await load(v.secret, version, scheme, dl);
    if (typeof k === "string") {
      return k === "timeout" ? requestTimeout() : refuse(k, cannotVerify());
    }
    keep(id, k, t, t);
    if (matches(parsed.candidates, await mac(k, content))) return { body };
    return refuse("mismatch", invalid("the signature does not match"));
  }

  return { verify };
}
