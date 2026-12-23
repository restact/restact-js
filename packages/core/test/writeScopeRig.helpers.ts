// Shared rig for the field, route and verb tests of Restact-Write-Scope (#323). Each test names the draft line it pins.
import assert from "node:assert/strict";
import type { ObjectStore } from "../src/types.ts";
import { type Rig, rig, seed } from "./dataPlane.helpers.ts";

export const FIELD = "restact-write-scope";

// The fixed details of the parse and the route rule (ADR 0035 section 1); a test asserts the text, not a code path.
export const DETAIL = {
  VALUE: "Restact-Write-Scope is not a list of 1 to 16 object paths or the token none",
  MANY: "Restact-Write-Scope names more than 16 paths",
  MEMBER: "a Restact-Write-Scope member is not an object path a client can address",
  ROUTE: "this request does not take Restact-Write-Scope",
} as const;

// Implicit binding and no anchors: these suites assert plain object paths with no object above them.
export async function wsRig(over: Parameters<typeof rig>[0] = {}): Promise<Rig> {
  const r = rig({ objectBinding: "implicit", noAnchors: true, ...over });
  await seed(r.inner, "/ws/a", { owner: "alice", members: { n: 1 } });
  return r;
}

// A request to `path` under /act with the scope field set to `value` (null: no field), as alice by default.
export function scoped(
  r: Rig,
  method: string,
  path: string,
  value: string | null,
  extra: { as?: string | null; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers = { ...extra.headers, ...(value === null ? {} : { [FIELD]: value }) };
  return r.call(method, path, {
    as: extra.as === undefined ? "alice" : extra.as,
    headers,
    ...(extra.body === undefined ? {} : { body: extra.body }),
  });
}

// A request to an absolute target (discovery, /act, the mcp path) through core.fetch.
export function rawTo(
  r: Rig,
  method: string,
  target: string,
  headers: Record<string, string> = {},
  init: { body?: string; host?: string; as?: string | null } = {},
) {
  const h = new Headers({
    ...(init.as === null ? {} : { "x-as": init.as ?? "alice" }),
    ...headers,
  });
  const url = `http://${init.host ?? "localhost"}${target}`;
  return r.core.fetch(
    new Request(url, {
      method,
      headers: h,
      ...(init.body === undefined ? {} : { body: init.body }),
    }),
    {},
    target,
  );
}

// An object store whose every call settles after `ms`, so a request outlives a short requestTimeoutMs inside the store.
export const slowObjects =
  (ms: number) =>
  (inner: ObjectStore): ObjectStore =>
    new Proxy(inner, {
      get(t, k, rcv) {
        const v = Reflect.get(t, k, rcv);
        if (typeof v !== "function") return v;
        return (...a: unknown[]) =>
          new Promise((f) => setTimeout(() => f(Promise.resolve().then(() => v.apply(t, a))), ms));
      },
    });

export const vary = (res: Response) =>
  (res.headers.get("vary") ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

export function assertNoField(res: Response, why = "") {
  assert.equal(res.headers.get(FIELD), null, `no Restact-Write-Scope on the response ${why}`);
}
