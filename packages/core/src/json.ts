import type { Json, ObjectPolicy } from "./types.ts";

// Duplicate member names, which JSON.parse silently collapses. Only called on text JSON.parse accepted.
function hasDuplicateName(t: string): boolean {
  const stack: (Set<string> | null)[] = []; // null: an array
  let i = 0;
  while (i < t.length) {
    const c = t[i];
    if (c === '"') {
      const start = i;
      i++;
      while (t[i] !== '"') i += t[i] === "\\" ? 2 : 1;
      i++;
      const top = stack[stack.length - 1];
      if (top) {
        let k = i;
        while (t[k] === " " || t[k] === "\n" || t[k] === "\r" || t[k] === "\t") k++;
        if (t[k] === ":") {
          const name = JSON.parse(t.slice(start, i)) as string;
          if (top.has(name)) return true;
          top.add(name);
        }
      }
      continue;
    }
    if (c === "{") stack.push(new Set());
    else if (c === "[") stack.push(null);
    else if (c === "}" || c === "]") stack.pop();
    i++;
  }
  return false;
}

const MAX_DEPTH = 64;
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

// Container nesting beyond `limit`, counted without recursion so the check itself cannot overflow the stack.
export function tooDeep(t: string, limit = MAX_DEPTH): boolean {
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '"') {
      for (i++; i < t.length && t[i] !== '"'; i++) if (t[i] === "\\") i++;
    } else if (c === "{" || c === "[") {
      if (++depth > limit) return true;
    } else if (c === "}" || c === "]") depth--;
  }
  return false;
}

// First `n` UTF-16 units of `s`, without a trailing high surrogate, so the cut never leaves half a pair.
export function cut(s: string, n: number): string {
  if (s.length <= n) return s;
  const last = s.charCodeAt(n - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? n - 1 : n);
}

// §representations: finite numbers, integers within +-(2^53-1), an integral double as an integer, -0 as 0.
// `anyInteger` lifts the integer bound only, for I-JSON documents that read a number as its nearest binary64.
export function norm(v: unknown, anyInteger = false): Json {
  if (typeof v === "number") {
    if (
      !Number.isFinite(v) ||
      (!anyInteger && Number.isInteger(v) && Math.abs(v) > Number.MAX_SAFE_INTEGER)
    ) {
      throw new RangeError("number");
    }
    return v === 0 ? 0 : v;
  }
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
  if (tooDeep(text, limit)) return undefined;
  try {
    const v: unknown = JSON.parse(text);
    return hasDuplicateName(text) ? undefined : norm(v, opts.anyInteger === true);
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

// RFC 8785 form of already-validated data: finite numbers print as ES Number#toString, which 8785 adopts.
export function jcs(v: Json): string {
  if (Array.isArray(v)) return `[${v.map(jcs).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, Json>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${jcs(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

const hex = (buf: ArrayBuffer): string =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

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
    const msg = new TextEncoder().encode(jcs([path, members, owner ?? null, policy ?? null]));
    return `"${hex(await crypto.subtle.sign("HMAC", await imported, msg))}"`;
  };
}

// Length-prefixed parts then the body, so two different responses never share a tag input.
export function framed(
  parts: readonly (string | null | undefined)[],
  body: Uint8Array,
): Uint8Array {
  const enc = new TextEncoder();
  const chunks = [...parts.map((p) => enc.encode(p ?? "")), body];
  const out = new Uint8Array(chunks.reduce((n, c) => n + 4 + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    new DataView(out.buffer).setUint32(at, c.length);
    out.set(c, at + 4);
    at += 4 + c.length;
  }
  return out;
}
