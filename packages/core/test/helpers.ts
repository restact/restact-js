import assert from "node:assert/strict";
import type { Core, CoreOptions, Principal, PrincipalProvider } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";

export const BASE = "/restact";
export const DISCOVERY = `${BASE}/.well-known/restact`;

export const ANON: Principal = {
  sub: null,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
};

type Result = Awaited<ReturnType<PrincipalProvider["authenticate"]>>;

// A provider whose answer the test chooses; `calls` proves the core consulted it.
export function fakeProvider(
  answer: (req: Request) => Result | Promise<Result> = () => ({ principal: ANON }),
  extra: Partial<PrincipalProvider> = {},
): PrincipalProvider & { calls: number } {
  const p = {
    calls: 0,
    configured: true,
    identityFields: ["authorization"],
    challenge: 'Bearer realm="restact"',
    authenticate(req: Request) {
      p.calls++;
      return Promise.resolve(answer(req));
    },
    ...extra,
  };
  return p;
}

// The anchor of a pattern is its deepest concrete ancestor: the literal segments before the first {id}.
// null for the unbound root and for a pattern that starts with {id}.
export function anchorOfRoute(route: string): string | null {
  const at = route.lastIndexOf(":");
  if (at < 0) return null;
  const segs = route.slice(0, at).replace(/^\//, "").replace(/\/$/, "").split("/");
  const literal: string[] = [];
  for (const s of segs) {
    if (s === "{id}" || s === "") break;
    literal.push(s);
  }
  return literal.length === 0 ? null : `/${literal.join("/")}`;
}

// Creates the anchor object of a deploy over HTTP, as the deployer's own data-plane PUT, when it is absent.
// `send` takes a path under /v1 and the request init, and carries the deployer's credentials. Under strict
// binding (ADR 0027) a deploy needs this first; the call fails loudly if the PUT is refused.
export async function ensureAnchor(
  send: (path: string, init?: RequestInit) => Promise<Response>,
  route: string,
): Promise<void> {
  const anchor = anchorOfRoute(route);
  if (anchor === null) return;
  const probe = await send(`/v1${anchor}`);
  if (probe.status !== 404) return;
  const res = await send(`/v1${anchor}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.ok(
    res.status === 200 || res.status === 201,
    `creating the anchor ${anchor}: ${res.status}`,
  );
}

export function makeCore(over: Partial<CoreOptions> = {}): Core {
  const m = memoryStore();
  return createCore({
    basePath: BASE,
    runner: Object.assign(stubRunner(), { preempts: true }),
    etagKey: "helpers-key-padded-to-32-bytes-or-more",
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: fakeProvider(),
    ...over,
  });
}

export function get(path: string, host = "localhost", init: RequestInit = {}): Request {
  return new Request(`http://${host}${path}`, init);
}

// Counts every method call on a store, so a test can assert "reached no store" and that the
// counter itself works (a renamed method would otherwise leave the assertion vacuous).
export function spyStore<T extends object>(store: T): T & { calls: string[] } {
  const calls: string[] = [];
  return new Proxy(store, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r);
      if (typeof v !== "function") return k === "calls" ? calls : v;
      return (...a: unknown[]) => {
        calls.push(String(k));
        return v.apply(t, a);
      };
    },
  }) as T & { calls: string[] };
}

export async function assertProblem(res: Response, status: number, code: string) {
  assert.equal(res.status, status);
  assert.match(res.headers.get("content-type") ?? "", /^application\/problem\+json(;|$)/);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.status, status, "RFC 9457 status member matches the HTTP status");
  assert.equal(body.restact_code, code);
  assert.equal(typeof body.title, "string");
  return body;
}

export type StubCall = {
  source: string;
  input: Uint8Array;
  opts: {
    deadlineMs: number;
    imports?: unknown;
    heapBytes?: number;
    http?: boolean;
    onLog?: (e: { stream: "log" | "stderr"; line: string; truncated: boolean }) => void;
  };
};
export type StubOutcome =
  | { ok: true; value: Uint8Array }
  | { ok: false; error: { code: string; message: string; minted: boolean } };
export const outOk = (s: string | Uint8Array): StubOutcome => ({
  ok: true,
  value: typeof s === "string" ? new TextEncoder().encode(s) : s,
});
export const outErr = (code: string, message = "m", minted = false): StubOutcome => ({
  ok: false,
  error: { code, message, minted },
});

// A runner whose answer the test chooses (`handler` is replaceable); `calls` proves the core reached it.
export function stubRunner(
  handler: (c: StubCall) => StubOutcome | Promise<StubOutcome> = () => outOk("out"),
) {
  const s = {
    calls: [] as StubCall[],
    handler,
    invoke(source: string, input: Uint8Array, opts: StubCall["opts"]) {
      s.calls.push({ source, input, opts });
      return Promise.resolve(s.handler({ source, input, opts }));
    },
  };
  return s;
}
export type Stub = ReturnType<typeof stubRunner>;
