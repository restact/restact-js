import type { Json, ObjectPolicy } from "./types.ts";

const MAX_DEPTH = 64;
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

// One pass without recursion, so the check itself cannot overflow the stack: -1 for container nesting beyond
// `limit`, else the number of ":" outside strings, which in text JSON.parse accepts is the member names written.
function scan(t: string, limit: number): number {
  let depth = 0;
  let colons = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c === 0x22) {
      for (i++; i < t.length; i++) {
        const d = t.charCodeAt(i);
        if (d === 0x22) break;
        if (d === 0x5c) i++;
      }
    } else if (c === 0x3a) colons++;
    else if (c === 0x7b || c === 0x5b) {
      if (++depth > limit) return -1;
    } else if (c === 0x7d || c === 0x5d) depth--;
  }
  return colons;
}

export const tooDeep = (t: string, limit = MAX_DEPTH): boolean => scan(t, limit) < 0;

// First `n` UTF-16 units of `s`, without a trailing high surrogate, so the cut never leaves half a pair.
export function cut(s: string, n: number): string {
  if (s.length <= n) return s;
  const last = s.charCodeAt(n - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? n - 1 : n);
}

// §representations: finite numbers, integers within +-(2^53-1), an integral double as an integer, -0 as 0.
// `anyInteger` lifts the integer bound only, for I-JSON documents that read a number as its nearest binary64.
function normNumber(v: number, anyInteger: boolean): number {
  if (
    !Number.isFinite(v) ||
    (!anyInteger && Number.isInteger(v) && Math.abs(v) > Number.MAX_SAFE_INTEGER)
  ) {
    throw new RangeError("number");
  }
  return v === 0 ? 0 : v;
}

export function norm(v: unknown, anyInteger = false): Json {
  if (typeof v === "number") return normNumber(v, anyInteger);
  if (typeof v === "string" && LONE.test(v)) throw new RangeError("surrogate");
  if (Array.isArray(v)) return v.map((x) => norm(x, anyInteger));
  if (v && typeof v === "object") {
    // fromEntries defines own properties, so a `__proto__` member cannot reach the prototype.
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [norm(k) as string, norm(x, anyInteger)]),
    );
  }
  return v;
}

// Any JSON value with numbers checked, or undefined for text that is not one (null is a value here).
export function parseJson(
  text: string,
  limit = MAX_DEPTH,
  opts: { anyInteger?: boolean } = {},
): Json | undefined {
  const written = scan(text, limit);
  if (written < 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    // Read inside the try: an option read that throws is a refusal too.
    const anyInteger = opts.anyInteger === true;
    // With no escape and no lone surrogate in the text, no string or name can hold one.
    const strings = text.includes("\\") || LONE.test(text);
    let kept = 0;
    // norm's checks in place: the tree is JSON.parse's own, so writing to it is safe.
    const check = (v: unknown): unknown => {
      if (typeof v === "number") return normNumber(v, anyInteger);
      if (typeof v === "string") {
        if (strings && LONE.test(v)) throw new RangeError("surrogate");
      } else if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) v[i] = check(v[i]);
      } else if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        for (const k of Object.keys(o)) {
          kept++;
          if (strings && LONE.test(k)) throw new RangeError("surrogate");
          // JSON.parse makes `__proto__` an own data property, so this writes it and not the prototype.
          o[k] = check(o[k]);
        }
      }
      return v;
    };
    const v = check(parsed) as Json;
    // JSON.parse silently collapses a repeated name, which leaves fewer than were written.
    return kept === written ? v : undefined;
  } catch {
    return undefined; // syntax error, bad number, or nesting too deep for the stack: all a refusal
  }
}

// The parsed object with numbers checked, or undefined for anything that is not one JSON object.
export function parseObject(text: string): Record<string, Json> | undefined {
  const v = parseJson(text);
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, Json>)
    : undefined;
}

// What JSON.stringify would escape, or might: any surrogate goes to it, which keeps a pair and escapes a lone one.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what is looked for
const ESCAPED = /["\\\u0000-\u001f\ud800-\udfff]/;
const quote = (s: string): string => (ESCAPED.test(s) ? JSON.stringify(s) : `"${s}"`);

// RFC 8785 form of already-validated data: finite numbers print as ES Number#toString, which 8785 adopts.
export function jcs(v: Json): string {
  if (typeof v === "string") return quote(v);
  if (typeof v === "number") return Number.isFinite(v) ? `${v}` : "null";
  if (Array.isArray(v)) {
    let out = "[";
    // Read once, as Array#map does: items added during the walk are not part of it. Only a proxy reports a length no
    // array has, which is rounded or refused as Array#map would.
    const n = Math.trunc(v.length);
    if (n > 0xffffffff) throw new RangeError("Invalid array length");
    for (let i = 0; i < n; i++) {
      // A hole or an undefined item is empty, as Array#join writes it.
      const item = i in v ? (jcs(v[i] as Json) as string | undefined) : undefined;
      out += `${i > 0 ? "," : ""}${item ?? ""}`;
    }
    return `${out}]`;
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, Json>;
    const keys = Object.keys(o);
    // Most objects arrive in order, and < compares code units as sort() does.
    if (keys.some((k, i) => i > 0 && k < (keys[i - 1] as string))) keys.sort();
    let out = "{";
    for (const k of keys) out += `${out.length > 1 ? "," : ""}${quote(k)}:${jcs(o[k] as Json)}`;
    return `${out}}`;
  }
  return JSON.stringify(v);
}

const HEX = Array.from({ length: 256 }, (_, b) => b.toString(16).padStart(2, "0"));
const hex = (buf: ArrayBuffer): string => {
  let out = "";
  for (const b of new Uint8Array(buf)) out += HEX[b];
  return out;
};

const encoder = new TextEncoder();

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
}

// Strong tag: HMAC over the path, members, owner and policy, so it moves with any of them yet tells a
// holder nothing about owner or policy and cannot confirm a guess. The key is imported once per core;
// createCore passes its own fresh copy of the bytes (never a view on the caller's buffer), so the caller
// cannot change it later.
export function etagMaker(key: Uint8Array<ArrayBuffer> | undefined) {
  // Drawn and imported on the first tag: workerd refuses random generation outside a request handler.
  let imported: Promise<CryptoKey> | undefined;
  return async (
    path: string,
    members: Record<string, Json>,
    owner: string | null | undefined,
    policy: ObjectPolicy | null | undefined,
  ): Promise<string> => {
    if (!imported) {
      imported = crypto.subtle.importKey(
        "raw",
        key ?? crypto.getRandomValues(new Uint8Array(32)),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      // A failed import is not kept: the next tag retries.
      imported.catch(() => {
        imported = undefined;
      });
    }
    const msg = encoder.encode(jcs([path, members, owner ?? null, policy ?? null]));
    return `"${hex(await crypto.subtle.sign("HMAC", await imported, msg))}"`;
  };
}

// Length-prefixed parts then the body, so two different responses never share a tag input.
export function framed(
  parts: readonly (string | null | undefined)[],
  body: Uint8Array,
): Uint8Array {
  const chunks = [...parts.map((p) => encoder.encode(p ?? "")), body];
  const out = new Uint8Array(chunks.reduce((n, c) => n + 4 + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    new DataView(out.buffer).setUint32(at, c.length);
    out.set(c, at + 4);
    at += 4 + c.length;
  }
  return out;
}
