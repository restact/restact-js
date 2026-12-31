// Shared rig for the HTTP verbs tests (ADR 0011). The stub runner advertises composition and the HTTP frames, as the
// re-pinned runner will (N8: tasks T1 to T4 run against a stub, with nothing advertised until T0).
import assert from "node:assert/strict";
import type { CoreOptions } from "../src/index.ts";
import { composeStub, type Flags, prog, type Step } from "./compose.helpers.ts";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { deploy, stored } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";

export { stored };

// H§http-reference-defaults, l.1177-1190.
export const DEFAULT_CEILING = [
  "accept",
  "accept-language",
  "content-type",
  "x-hub-signature-256",
  "x-github-event",
  "x-github-delivery",
  "x-github-hook-id",
  "stripe-signature",
  "x-slack-signature",
  "x-slack-request-timestamp",
  "x-slack-retry-num",
  "webhook-id",
  "webhook-timestamp",
  "webhook-signature",
];
export const NOT_ALLOWED = "not in this server's request-header allowlist";

type O = {
  httpVerbs?: CoreOptions["httpVerbs"] | null; // null: the option left out
  httpFrames?: boolean; // the runner's report; true unless a test says otherwise
  identityFields?: string[];
  flags?: Flags;
  accessors?: unknown; // ADR 0039; unknown so a test can pass a malformed one
  idempotency?: unknown;
  mcp?: true;
  verbs?: NonNullable<Parameters<typeof rig>[0]>["verbs"];
  runsAsOwner?: unknown;
};
// A core with `verb-http-handler` switched on by default, an empty `httpVerbs` being the host's whole opt-in (N5).
export function httpRig(o: O = {}) {
  const runner = Object.assign(composeStub(o.flags), { httpFrames: o.httpFrames ?? true });
  const r = rig({
    runner,
    ...(o.httpVerbs === null ? {} : { httpVerbs: o.httpVerbs ?? {} }),
    ...(o.identityFields ? { identityFields: o.identityFields } : {}),
    ...(o.accessors === undefined ? {} : { accessors: o.accessors }),
    ...(o.idempotency === undefined ? {} : { idempotency: o.idempotency }),
    ...(o.mcp ? { mcp: o.mcp } : {}),
    ...(o.verbs ? { verbs: o.verbs } : {}),
    ...(o.runsAsOwner === undefined ? {} : { runsAsOwner: o.runsAsOwner }),
  });
  return Object.assign(r, { runner });
}
export type HRig = ReturnType<typeof httpRig>;

export const dep = (r: Rig, route: string, query: string, kind = "action") =>
  deploy(r, route, { as: "alice", kind, query });

// A refused deploy: 400 invalid-input naming the parameter (errors[].source.parameter), and nothing stored.
export async function refusedDeploy(
  r: Rig,
  res: Response,
  param: string,
  code = "invalid-input",
  kept = 0,
) {
  const b = await assertProblem(res, 400, code);
  const errs = b.errors as { source?: { parameter?: string } }[] | undefined;
  assert.ok(
    Array.isArray(errs) && errs.some((e) => e.source?.parameter === param),
    `errors[].source.parameter names ${param}: ${JSON.stringify(b)}`,
  );
  assert.equal((await stored(r)).length, kept, "the refused verb was not deployed");
  return b;
}

export async function serviceOf(r: Rig): Promise<Record<string, unknown>> {
  const res = await r.core.fetch(
    new Request("http://localhost/restact/.well-known/restact", { headers: { "x-as": "alice" } }),
    {},
    "/restact/.well-known/restact",
  );
  return ((await res.json()) as { service: Record<string, unknown> }).service;
}

// Deploys an HTTP verb running `steps` and insists on 201, so a test never runs against nothing.
export async function hput(
  r: HRig,
  route: string,
  steps: Step[],
  query = "",
  kind: "action" | "function" = "action",
) {
  const res = await deploy(r, route, {
    as: "alice",
    kind,
    src: prog(...steps),
    query: `http=true${query ? `&${query}` : ""}`,
  });
  assert.equal(res.status, 201, `deploying ${route}: ${await res.clone().text()}`);
}

// A request whose header fields are given line by line, so a repeated field reaches Fetch as it would on the wire.
export function send(
  r: HRig,
  method: string,
  path: string,
  lines: [string, string][] = [],
  as: string | null = "alice",
) {
  const headers = new Headers(as === null ? {} : { "x-as": as });
  for (const [k, v] of lines) headers.append(k, v);
  const target = `/restact/act${path}`;
  const body = method === "POST" ? "x" : undefined;
  return r.core.fetch(
    new Request(`http://localhost${target}`, { method, headers, body }),
    {},
    target,
  );
}
