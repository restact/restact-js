// Shared by the client-text, Retry-After and executorContext tests (ADR 0023 section 5).
import assert from "node:assert/strict";
import type { Rig } from "./dataPlane.helpers.ts";
import { BASE } from "./helpers.ts";
import { who } from "./invoke.helpers.ts";

// The strings of the design note's section 9, copied so a change to them is a deliberate edit here.
export const NOTHING_RAN = "nothing ran, so the request can be retried";
export const MAY_HAVE_WRITTEN = "the verb may have written, so check state before retrying";
export const UNAVAILABLE = "the verb runner is unavailable";
export const TIMEOUT = "the verb exceeded its time limit";
export const FAILED = "the verb runner failed during the call";
export const INTEGRITY =
  "the verb runner failed its integrity check; the operator must reinstall it";
export const OPERATOR = "the verb runner needs its operator; nothing ran";
// The two messages a driver mints that the core reads: the runner's integrity failure (load.ts) and the pool's
// every-slot-lost refusal (scheduler.ts).
export const INTEGRITY_MESSAGE = "the runner failed its integrity check (core.wasm)";
export const OPERATOR_MESSAGE = "operator: every executor slot is lost; restart the host process";
// Planted in driver messages; it must never reach a client.
export const MARK = "DRIVER-TEXT-MARKER-7f3a";

// Admission's causes (ADR 0036): the caller's own share, and the webhook account's, which the draft requires to say so.
export const CALLER_FULL = "the caller is holding as many verb calls or bytes as the server allows";
export const WEBHOOK_FULL = "the owner's webhook account has too many deliveries in flight";

export const detailOf = (cause: string, clause: string) => `${cause}; ${clause}`;

export type Answer = {
  status: number;
  code: string;
  detail: string;
  // The Retry-After header; always null where there are no headers (/mcp, core.invoke).
  retryAfter: string | null;
  // Every member name in what the surface returned, so a test can look for a retry member.
  members: string[];
  raw: string;
};
export type Surface = (r: Rig, route: string) => Promise<Answer>;

function names(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) names(x, out);
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      names(x, out);
    }
  }
  return out;
}

export const viaHttp: Surface = async (r, route) => {
  const res = await r.call("POST", `/${route}`, { as: "alice", body: "x" });
  const raw = await res.text();
  const b = JSON.parse(raw) as { status: number; restact_code: string; detail?: string };
  return {
    status: res.status,
    code: b.restact_code,
    detail: String(b.detail),
    retryAfter: res.headers.get("retry-after"),
    members: names(b),
    raw,
  };
};

export const viaMcp: Surface = async (r, route) => {
  const res = await r.core.fetch(
    new Request(`http://localhost${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-as": "alice" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "invoke_verb", arguments: { route } },
      }),
    }),
    {},
    null,
  );
  const out = (await res.json()) as {
    result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
  };
  assert.equal(out.result?.isError, true, "the tool answered an error");
  const b = out.result?.structuredContent as {
    status: number;
    restact_code: string;
    detail?: string;
  };
  return {
    status: b.status,
    code: b.restact_code,
    detail: String(b.detail),
    retryAfter: null,
    members: names(out),
    raw: JSON.stringify(out),
  };
};

export const viaCore: Surface = async (r, route) => {
  const out = await r.core.invoke(route, new TextEncoder().encode("x"), {
    principal: who("alice"),
  });
  assert.equal(out.ok, false, "the invocation failed");
  const f = out as { status: number; code: string; detail?: string };
  return {
    status: f.status,
    code: f.code,
    detail: String(f.detail),
    retryAfter: null,
    members: names(out),
    raw: JSON.stringify(out),
  };
};

export const SURFACES: readonly [string, Surface][] = [
  ["HTTP invoke", viaHttp],
  ["/mcp tools/call", viaMcp],
  ["core.invoke", viaCore],
];

// A member that offers a retry time would be a second signal: the detail is the only signal.
export const retryMembers = (a: Answer) => a.members.filter((m) => /retry/i.test(m));

// An outcome the stub runner answers, with a field the typed stub does not name.
export const minted = (code: string, message: string, extra: Record<string, unknown> = {}) =>
  ({ ok: false, error: { code, message, minted: true, ...extra } }) as never;
