// Postgres cannot hold U+0000 in text, and drivers turn a lone surrogate into U+FFFD, so two keys could share a row.
// A key holding either is refused before any statement is sent. With the u flag, only a lone surrogate matches.
export function key(s: string, what: string): string {
  if (typeof s !== "string" || /[\0\p{Surrogate}]/u.test(s)) {
    throw new TypeError(`@restact/store-sql: ${what} holds U+0000 or ill-formed text`);
  }
  return s;
}

// The prefix is interpolated into SQL, so it is the one value checked by shape instead of bound. The cap keeps
// every table and index name under Postgres's 63-byte identifier limit, which truncates without an error.
export function prefixOf(p = "restact_"): string {
  if (typeof p !== "string" || !/^[a-z_][a-z0-9_]*$/.test(p) || p.length > 32) {
    throw new TypeError(
      "@restact/store-sql: prefix must match ^[a-z_][a-z0-9_]*$ and be at most 32 bytes",
    );
  }
  return p;
}

export function namespaceOf(ns = ""): string {
  key(ns, "namespace");
  if (new TextEncoder().encode(ns).length > 255) {
    throw new TypeError("@restact/store-sql: namespace is longer than 255 UTF-8 bytes");
  }
  return ns;
}

export function pageSizeOf(n = 500): number {
  if (!Number.isInteger(n) || n < 1 || n > 10000) {
    throw new TypeError("@restact/store-sql: pageSize must be an integer from 1 to 10000");
  }
  return n;
}
