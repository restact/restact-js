// Webhook verification primitives (ADR 0032): scheme grammar, signed content, key decoding and the MAC compare.
// Pure and WebCrypto-only so every runtime agrees; the registry is restact/restact registries/webhook-schemes.md.

export type Scheme = "github" | "slack" | "standard-webhooks" | "stripe";
export const SCHEMES: readonly Scheme[] = ["github", "slack", "standard-webhooks", "stripe"];

// The fields each scheme reads, lowercase: entryView leaves their values to step 4 (ADR 0032 section 5).
export const SCHEME_FIELDS: Record<Scheme, readonly string[]> = {
  github: ["x-hub-signature-256"],
  slack: ["x-slack-request-timestamp", "x-slack-signature"],
  "standard-webhooks": ["webhook-id", "webhook-signature", "webhook-timestamp"],
  stripe: ["stripe-signature"],
};

export type FieldReason =
  | "missing-header"
  | "malformed-header"
  | "stale-timestamp"
  | "future-timestamp";
export type AuditReason =
  | "too-large"
  | "wrong-route"
  | FieldReason
  | "owner-changed"
  | "not-bound"
  | "secret-denied"
  | "secret-unavailable"
  | "key-too-short"
  | "mismatch"
  | "rate-limited"
  | "replay"
  | "in-flight"
  | "guard-full"
  | "quota";

export type Parsed = {
  scheme: Scheme;
  // The timestamp text as received: it is signed as sent, so "01614265330" is not "1614265330".
  timestampText?: string;
  timestamp?: bigint;
  id?: string;
  // Decoded signatures; a value that is not exactly 32 bytes never reaches this list.
  candidates: Uint8Array[];
};
export type FieldResult = { ok: true; parsed: Parsed } | { ok: false; reason: FieldReason };

// A key under the floor is refused whatever the provider issues, so a key verifies on every server or on none.
export const KEY_FLOOR = 16;
const MAC_BYTES = 32;
const TOLERANCE_SECS = 300n;
const TIMESTAMP_RETAIN_MS = 360_000;
export const GITHUB_RETAIN_MS = 72 * 3_600_000;

const enc = new TextEncoder();
const TIMESTAMP = /^[0-9]{1,19}$/;
const HEX_MAC = /^[0-9a-f]{64}$/;
const B64_MAC = /^[A-Za-z0-9+/]{43}=$/;
const B64_PADDED = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

// ADR 0032: a byte outside visible ASCII, space and tab in a stripe or standard-webhooks field is malformed, ignored
// elements included; the scheme registry and restactd use the same byte set.
const FIELD_BYTES = /^[\t\x20-\x7e]*$/;

const bad = (reason: FieldReason): FieldResult => ({ ok: false, reason });

// Headers.get joins repeated lines with ", ", and no scheme's value holds that sequence, so a field sent twice
// is malformed instead of the first or last line winning.
function field(headers: Headers, name: string): string | null | undefined {
  const v = headers.get(name);
  if (v === null) return null;
  return v.includes(", ") ? undefined : v;
}

function fromHex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

// Standard base64 with padding only, and only the canonical spelling of the bytes (no stray trailing bits).
export function fromBase64(s: string): Uint8Array | undefined {
  if (!B64_PADDED.test(s)) return undefined;
  const bin = atob(s);
  if (btoa(bin) !== s) return undefined;
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function clock(ts: bigint, now: bigint): FieldReason | undefined {
  if (now - ts > TOLERANCE_SECS) return "stale-timestamp";
  if (ts - now > TOLERANCE_SECS) return "future-timestamp";
  return undefined;
}

// Every missing field is reported before any malformed one, so the answer does not depend on which field a
// sender garbled; then malformed, then the clock.
export function parseFields(scheme: Scheme, headers: Headers, nowSecs: bigint): FieldResult {
  switch (scheme) {
    case "github": {
      const sig = field(headers, "X-Hub-Signature-256");
      if (sig === null) return bad("missing-header");
      if (sig === undefined || !sig.startsWith("sha256=")) return bad("malformed-header");
      const hex = sig.slice(7);
      if (!HEX_MAC.test(hex)) return bad("malformed-header");
      return { ok: true, parsed: { scheme, candidates: [fromHex(hex)] } };
    }
    case "slack": {
      const ts = field(headers, "X-Slack-Request-Timestamp");
      const sig = field(headers, "X-Slack-Signature");
      if (ts === null || sig === null) return bad("missing-header");
      if (ts === undefined || sig === undefined) return bad("malformed-header");
      if (!TIMESTAMP.test(ts) || !sig.startsWith("v0=") || !HEX_MAC.test(sig.slice(3))) {
        return bad("malformed-header");
      }
      const t = BigInt(ts);
      const late = clock(t, nowSecs);
      if (late) return bad(late);
      const candidates = [fromHex(sig.slice(3))];
      return { ok: true, parsed: { scheme, timestampText: ts, timestamp: t, candidates } };
    }
    case "stripe": {
      const value = field(headers, "Stripe-Signature");
      if (value === null) return bad("missing-header");
      if (value === undefined || !FIELD_BYTES.test(value)) return bad("malformed-header");
      let ts: string | undefined;
      let v1 = 0;
      const candidates: Uint8Array[] = [];
      for (const element of value.split(",")) {
        const eq = element.indexOf("=");
        if (eq < 0) return bad("malformed-header");
        const k = element.slice(0, eq);
        const v = element.slice(eq + 1);
        if (k === "t") {
          if (ts !== undefined || !TIMESTAMP.test(v)) return bad("malformed-header");
          ts = v;
        } else if (k === "v1") {
          v1++;
          if (HEX_MAC.test(v)) candidates.push(fromHex(v));
        }
      }
      if (ts === undefined || v1 === 0) return bad("malformed-header");
      const t = BigInt(ts);
      const late = clock(t, nowSecs);
      if (late) return bad(late);
      return { ok: true, parsed: { scheme, timestampText: ts, timestamp: t, candidates } };
    }
    case "standard-webhooks": {
      const id = field(headers, "webhook-id");
      const ts = field(headers, "webhook-timestamp");
      const sig = field(headers, "webhook-signature");
      if (id === null || ts === null || sig === null) return bad("missing-header");
      if (id === undefined || ts === undefined || sig === undefined) return bad("malformed-header");
      if (id === "" || !TIMESTAMP.test(ts) || !FIELD_BYTES.test(id) || !FIELD_BYTES.test(sig)) {
        return bad("malformed-header");
      }
      let v1 = 0;
      const candidates: Uint8Array[] = [];
      for (const entry of sig.split(" ")) {
        const comma = entry.indexOf(",");
        if (comma < 0 || entry.slice(0, comma) !== "v1") continue;
        v1++;
        const b64 = entry.slice(comma + 1);
        const bytes = B64_MAC.test(b64) ? fromBase64(b64) : undefined;
        if (bytes?.length === MAC_BYTES) candidates.push(bytes);
      }
      if (v1 === 0) return bad("malformed-header");
      const t = BigInt(ts);
      const late = clock(t, nowSecs);
      if (late) return bad(late);
      return { ok: true, parsed: { scheme, timestampText: ts, timestamp: t, id, candidates } };
    }
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function signedContent(parsed: Parsed, body: Uint8Array): Uint8Array {
  const t = enc.encode(parsed.timestampText ?? "");
  switch (parsed.scheme) {
    case "github":
      return body;
    case "stripe":
      return concat(t, enc.encode("."), body);
    case "slack":
      return concat(enc.encode("v0:"), t, enc.encode(":"), body);
    case "standard-webhooks":
      return concat(enc.encode(parsed.id ?? ""), enc.encode("."), t, enc.encode("."), body);
  }
}

// undefined means the stored value does not decode, which the caller treats as a key under the floor.
export function keyBytes(scheme: Scheme, value: string): Uint8Array | undefined {
  if (scheme !== "standard-webhooks") return enc.encode(value);
  return fromBase64(value.startsWith("whsec_") ? value.slice(6) : value);
}

// Non-extractable and sign-only, so the key bytes live nowhere a later read could reach; the caller's copy is wiped.
export async function importKey(bytes: Uint8Array): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey(
      "raw",
      bytes as BufferSource,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } finally {
    bytes.fill(0);
  }
}

export async function mac(key: CryptoKey, content: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, content as BufferSource));
}

// Constant time over the MAC bytes: no early exit on a byte or a candidate. Only a candidate's length, which is
// public, is branched on.
export function matches(candidates: readonly Uint8Array[], computed: Uint8Array): boolean {
  if (computed.length !== MAC_BYTES) return false;
  let found = 0;
  for (const c of candidates) {
    if (c.length !== MAC_BYTES) continue;
    let diff = 0;
    for (let i = 0; i < MAC_BYTES; i++) diff |= (c[i] ?? 0) ^ (computed[i] ?? 0);
    found |= (diff - 1) >>> 31;
  }
  return found === 1;
}

function u32(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

// The ledger scope: a digest, so the MAC itself is never stored. Length prefixes keep "a:b"+"c" apart from "a"+"b:c".
export async function replayScope(
  route: string,
  reference: string,
  computed: Uint8Array,
): Promise<string> {
  const parts = [enc.encode("webhook"), enc.encode(route), enc.encode(reference), computed];
  const digest = await crypto.subtle.digest(
    "SHA-256",
    concat(...parts.flatMap((p) => [u32(p.length), p])) as BufferSource,
  );
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Tolerance plus a minute for clock skew. GitHub signs no timestamp, so its window runs from acceptance.
export function retainUntilMs(parsed: Parsed, nowMs: number): number {
  if (parsed.timestamp === undefined) return nowMs + GITHUB_RETAIN_MS;
  return Number(parsed.timestamp) * 1000 + TIMESTAMP_RETAIN_MS;
}
