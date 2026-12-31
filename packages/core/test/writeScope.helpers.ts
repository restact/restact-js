// Shared fixtures for the write-scope tests (Restact-Write-Scope, P l.1775-1845). The header is sent on the
// request; the echo is read from the response.
import assert from "node:assert/strict";
import type { ObjectStore } from "../src/index.ts";

export const HDR = "restact-write-scope";
// The fixed detail of every refusal by the scope (ADR 0035 section 4, SCOPE403).
export const SCOPE403 = "the write is outside this request's write scope";

// A scope header value from path members: each a String, joined by a comma and a space.
export const scopeOf = (...m: string[]) => m.map((x) => `"${x}"`).join(", ");

// Every store call the core makes on an object store, as "method path", so a test can ask what was read between
// two points. The spy in the rigs records names only.
export function watching() {
  const log: string[] = [];
  const wrap = (i: ObjectStore): ObjectStore =>
    new Proxy(i, {
      get(t, k, rcv) {
        const v = Reflect.get(t, k, rcv);
        if (typeof v !== "function") return v;
        return (...a: unknown[]) => {
          log.push(`${String(k)} ${String(a[0])}`);
          return v.apply(t, a);
        };
      },
    });
  return { log, wrap };
}

// The store calls that read or write stored state, which a refused write must not make.
export const STATE_CALLS =
  /^(getObject|getAccess|putObject|deleteObject|usage|children|foreignBelow) /;

// The response is a 403 forbidden problem with the fixed detail, and it carries the scope as applied.
export async function assertScopeRefused(res: Response, echo: string) {
  const text = await res.clone().text();
  assert.equal(res.status, 403, text);
  const body = JSON.parse(text) as Record<string, unknown>;
  assert.equal(body.restact_code, "forbidden");
  assert.equal(body.detail, SCOPE403);
  assert.equal(res.headers.get(HDR), echo, "the response carries the scope as applied");
}
