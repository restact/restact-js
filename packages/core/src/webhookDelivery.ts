// Webhook delivery verification (ADR 0032 section 5, steps 1, 2 and 4 to 6): the size bound, the route, the scheme's
// fields, the key and the signature. It runs no verb and claims no replay record. The key lives only in this module
// and never reaches an answer, an audit record or the console. `preflight` is steps 1 and 2 and `authenticate`
// steps 4 to 6, so the caller can make step 3 (the execute check) between them.

import type { Deadline } from "./deadline.ts";
import { requestTimeout } from "./deadline.ts";
import { FAIL, guard, readBytes } from "./objects.ts";
import { logSafe } from "./path.ts";
import { admitsSubjectOnly, parseStored } from "./policy.ts";
import { problem } from "./problem.ts";
import type { Secrets } from "./secrets.ts";
import type { ObjectStore } from "./types.ts";
import {
  type AuditReason,
  GITHUB_RETAIN_MS,
  importKey,
  KEY_FLOOR,
  keyBytes,
  mac,
  matches,
  parseFields,
  replayScope,
  retainUntilMs,
  type Scheme,
  signedContent,
} from "./webhook.ts";
import { storedVerify, verifiersOf, type WebhooksConfig } from "./webhookDeploy.ts";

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
  // Steps 1 and 2 only: called once the declared length passed the bound and before the first byte is read, so the
  // read is admitted before it starts (ADR 0036 section 17). A response is the refusal.
  admit?: () => Response | undefined;
  // Called with each chunk as it is read; a response ends the read and is the answer.
  refuse?: (chunk: Uint8Array) => Response | undefined;
};
// What steps 4 to 6 hand to step 7: the verified bytes, the replay scope (a digest, never the MAC) and how long the
// claim is kept (ADR 0032 section 6).
export type Verified = {
  body: Uint8Array;
  scope: string;
  retainUntil: number;
  // Set where the scheme signs no timestamp: the retention then runs from the accept.
  retainFloorMs?: number;
};
export type DeliveryVerifier = {
  // Steps 1 and 2: the bounded body, or the refusal.
  preflight(input: DeliveryInput): Promise<Response | { body: Uint8Array }>;
  // Steps 4 to 6 over the body preflight read: the verified delivery, or the refusal.
  authenticate(input: DeliveryInput & { body: Uint8Array }): Promise<Response | Verified>;
  // Audits a refusal the caller decides after step 6 (replay, in-flight, guard-full, quota).
  refused(record: DeliveryRecord, reason: AuditReason): void;
  // Prints the console lines still held and stops the timers.
  close(): void;
  // How many route-and-reason audit windows are tracked, which the pruning bounds.
  heldWindows(): number;
};

const KEY_TTL_MS = 60_000;
const KEY_ENTRIES = 1024;
const REFRESH_MS = 10_000;
const AUDIT_WINDOW_MS = 1000;

const SIGNED_ONLY = "this route accepts only signed deliveries";
export const WRONG_ROUTE = "this verb accepts only signed deliveries at its own route";

// One answer for every step 5 cause, so a sender cannot tell which condition failed.
const cannotVerify = () =>
  problem(503, "unavailable", {}, { detail: "this route cannot verify deliveries now" });
const invalid = (why: string) =>
  problem(403, "signature-invalid", {}, { detail: `${SIGNED_ONLY}: ${why}` });
const mismatch = () => problem(403, "signature-invalid", {}, { detail: "does not match" });

type Outcome = Response | { body: Uint8Array };
type Line = { route: string; scheme: string; reason: string };
type Window = { start: number; held?: Line; count: number; timer?: unknown };
const LINE_ENTRIES = 256;

type Entry = { key: CryptoKey; at: number; refreshedAt?: number };
type Failure = "key-too-short" | "secret-unavailable";
type Loaded = CryptoKey | Failure | "timeout";
// A failed load as shared() reports it: "leader-timeout" is the leader's deadline, which says nothing about the backend.
type Shared = CryptoKey | Failure | "timeout" | "leader-timeout";

export function createDeliveryVerifier(o: {
  store: ObjectStore;
  secrets: Secrets;
  webhooks: WebhooksConfig;
  now: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (t: unknown) => void;
}): DeliveryVerifier {
  const { store, secrets, webhooks, now } = o;
  const setTimer =
    o.setTimeout ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      // A held line must not keep a process alive.
      (t as { unref?: () => void }).unref?.();
      return t;
    });
  const clearTimer = o.clearTimeout ?? ((t: unknown) => clearTimeout(t as number));
  // CryptoKeys only: the bytes are wiped at import. Insertion order is the eviction order.
  const keys = new Map<string, Entry>();
  // Pending loads, one per cache id, so concurrent deliveries share one backend read.
  const pending = new Map<string, Promise<Loaded>>();
  // A failed, empty or short load per cache id, kept for one refresh window so forgeries on a cold key cannot
  // drive backend reads. Insertion order is the eviction order.
  const failed = new Map<string, { at: number; reason: Failure }>();
  const lines = new Map<string, Window>();

  // ADR 0023's coalescing: the first line of a route and reason goes out at once; the rest of its second are held,
  // the newest replacing the held one, and it goes out when the second ends carrying dropped=<held - 1>.
  function emit(held: Line, dropped: number) {
    const tail = dropped > 0 ? ` dropped=${dropped}` : "";
    try {
      console.warn(
        `restact: webhook delivery refused: route=${logSafe(held.route)} scheme=${held.scheme} reason=${held.reason}${tail}`,
      );
    } catch {
      // a console that throws must not touch a delivery
    }
  }

  function release(k: string, w: Window) {
    w.timer = undefined;
    const held = w.held;
    if (!held) return;
    const dropped = w.count - 1;
    w.held = undefined;
    w.count = 0;
    w.start = now();
    lines.set(k, w);
    emit(held, dropped);
  }

  function prune(t: number) {
    for (const [k, w] of lines) {
      if (w.timer === undefined && t - w.start >= AUDIT_WINDOW_MS) lines.delete(k);
    }
  }

  function print(route: string, scheme: string, reason: string) {
    const k = `${route}\0${reason}`;
    const t = now();
    const line = { route, scheme, reason };
    const w = lines.get(k);
    if (!w || (w.timer === undefined && t - w.start >= AUDIT_WINDOW_MS)) {
      if (lines.size >= LINE_ENTRIES) prune(t);
      const fresh: Window = { start: t, count: 0 };
      lines.set(k, fresh);
      return emit(line, 0);
    }
    w.held = line;
    w.count++;
    w.timer ??= setTimer(() => release(k, w), Math.max(0, w.start + AUDIT_WINDOW_MS - t));
  }

  function close() {
    for (const [k, w] of lines) {
      if (w.timer !== undefined) clearTimer(w.timer);
      release(k, w);
    }
    lines.clear();
  }

  // The sink is the host's code: its throw or rejection never reaches the delivery's answer; the console line
  // stands in for it.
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
    try {
      return await importKey(bytes);
    } catch {
      return "secret-unavailable";
    }
  }

  // One load per cache id at a time: a delivery that finds one pending waits on it under its own deadline. The
  // leader's deadline is not a waiter's, so its timeout reads as an unavailable secret to the others.
  async function shared(
    id: string,
    path: string,
    version: string,
    scheme: Scheme,
    dl: Deadline,
  ): Promise<Shared> {
    let p = pending.get(id);
    if (!p) {
      p = load(path, version, scheme, dl).finally(() => pending.delete(id));
      pending.set(id, p);
    }
    try {
      const k = await dl.gate(() => p);
      return k === "timeout" && !dl.expired() ? "leader-timeout" : k;
    } catch {
      return "timeout";
    }
  }

  function forget(id: string, reason: Failure, at: number) {
    failed.delete(id);
    failed.set(id, { at, reason });
    if (failed.size > KEY_ENTRIES) failed.delete(failed.keys().next().value as string);
  }

  function keep(id: string, key: CryptoKey, at: number, refreshedAt?: number): Entry {
    failed.delete(id);
    const entry: Entry = { key, at, ...(refreshedAt === undefined ? {} : { refreshedAt }) };
    keys.delete(id);
    keys.set(id, entry);
    if (keys.size > KEY_ENTRIES) keys.delete(keys.keys().next().value as string);
    return entry;
  }

  // The verify member of a gated record; an unreadable one cannot be checked, so it refuses like a lost key.
  function verifyOf(record: DeliveryRecord) {
    const route = `${record.pattern}:${record.name}`;
    const v = storedVerify(record.declarations);
    if (typeof v !== "object") {
      audit(route, "unknown", "not-bound");
      return { route, refusal: cannotVerify() } as const;
    }
    return { route, v } as const;
  }

  async function preflight({
    request,
    record,
    path,
    dl,
    admit,
    refuse: chunk,
  }: DeliveryInput): Promise<Outcome> {
    const of = verifyOf(record);
    if (of.refusal) return of.refusal;
    const { route, v } = of;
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
    const gate = admit?.();
    if (gate) return gate;
    const read = await readBytes(request, webhooks.maxBytes, dl, chunk);
    if (read instanceof Response) return read;
    if (read === null) return refuse("too-large", problem(413, "payload-too-large"));

    // Step 2.
    if (path !== record.pattern)
      return refuse("wrong-route", problem(403, "forbidden", {}, { detail: WRONG_ROUTE }));
    return { body: read };
  }

  async function authenticate({
    request,
    record,
    dl,
    body,
  }: DeliveryInput & { body: Uint8Array }): Promise<Response | Verified> {
    const of = verifyOf(record);
    if (of.refusal) return of.refusal;
    const { route, v } = of;
    const { scheme } = v;
    const refuse = (reason: AuditReason, res: Response) => {
      audit(route, scheme, reason);
      return res;
    };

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
    // An absent reference answers as a read that is denied; a policy that does not parse leaves the key unresolved.
    if (!got) return refuse("secret-denied", cannotVerify());
    const rules = parseStored(got.policy, got.owner);
    if (!rules) return refuse("secret-unavailable", cannotVerify());
    if (!admitsSubjectOnly(rules.read, record.owner, got.owner)) {
      return refuse("secret-denied", cannotVerify());
    }
    if (verifiersOf(got.members.verifiers, route, record.owner) === undefined) {
      return refuse("not-bound", cannotVerify());
    }
    const version = got.members.version;
    if (typeof version !== "string") return refuse("secret-unavailable", cannotVerify());

    // The scheme is part of the id: one reference can serve routes of two schemes, which decode the key differently.
    const id = JSON.stringify([scheme, v.secret, version]);
    let entry = keys.get(id);
    if (entry && t - entry.at >= KEY_TTL_MS) {
      keys.delete(id);
      entry = undefined;
    }
    let fresh = false;
    if (!entry) {
      const f = failed.get(id);
      if (f && t - f.at < REFRESH_MS) return refuse(f.reason, cannotVerify());
      const k = await shared(id, v.secret, version, scheme, dl);
      if (typeof k === "string") {
        if (k === "timeout") return requestTimeout();
        if (k === "leader-timeout") return refuse("secret-unavailable", cannotVerify());
        forget(id, k, t);
        return refuse(k, cannotVerify());
      }
      // A delivery that waited on the same load finds the entry its leader kept.
      entry = keys.get(id) ?? keep(id, k, t);
      fresh = true;
    }

    // The scope is a digest of the MAC the delivery matched, so a replay of any candidate it carried is one delivery.
    const accepted = async (computed: Uint8Array): Promise<Verified> => ({
      body,
      scope: await replayScope(route, v.secret, computed),
      retainUntil: retainUntilMs(parsed, t),
      ...(parsed.timestamp === undefined ? { retainFloorMs: GITHUB_RETAIN_MS } : {}),
    });

    // Step 6.
    const content = signedContent(parsed, body);
    const first = await mac(entry.key, content);
    if (matches(parsed.candidates, first)) return await accepted(first);
    if (fresh) {
      // The key was just read, so there is nothing newer to fetch; the window starts here.
      if (entry.refreshedAt === undefined) entry.refreshedAt = t;
      return refuse("mismatch", mismatch());
    }
    // A rotated key under the same version is picked up by one refresh per window, so forgeries cannot drive reads.
    // The window is claimed before the read and kept when it fails, so a down backend is read once per window too.
    if (entry.refreshedAt !== undefined && t - entry.refreshedAt < REFRESH_MS) {
      return refuse("rate-limited", mismatch());
    }
    entry.refreshedAt = t;
    const k = await shared(id, v.secret, version, scheme, dl);
    if (typeof k === "string") {
      if (k === "timeout") return requestTimeout();
      // The sender was wrong against the key the server holds; an outage of the backend is not told apart from that.
      return refuse("mismatch", mismatch());
    }
    keep(id, k, t, t);
    const second = await mac(k, content);
    if (matches(parsed.candidates, second)) return await accepted(second);
    return refuse("mismatch", mismatch());
  }

  function refused(record: DeliveryRecord, reason: AuditReason) {
    const v = storedVerify(record.declarations);
    audit(`${record.pattern}:${record.name}`, typeof v === "object" ? v.scheme : "unknown", reason);
  }

  return { preflight, authenticate, refused, close, heldWindows: () => lines.size };
}
