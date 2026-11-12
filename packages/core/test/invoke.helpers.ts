import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Core, InvokeResult, Principal, VerbLog } from "../src/index.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { ANON, assertProblem } from "./helpers.ts";

export { assertProblem, deploy };

const dec = new TextDecoder();
export const text = (b: Uint8Array) => dec.decode(b);

// The runner's caps (packages/runner/src/frame.ts); tests spell the numbers so a change there is noticed.
export const MAX_INPUT = 12 * 1024 * 1024;
export const MAX_SOURCE = 256 * 1024;
export const HEAP = 24 * 1024 * 1024;

// core.invoke is not on the Core type until the implementation adds it; tests call it through this view.
type Invoker = (
  route: string,
  input: Uint8Array,
  opts: { principal: Principal; onLog?: VerbLog },
) => Promise<InvokeResult>;
export function invokeOf(core: Core): Invoker {
  const f = (core as unknown as { invoke?: Invoker }).invoke;
  assert.equal(typeof f, "function", "core.invoke must exist (ADR 0009 section 3)");
  return (f as Invoker).bind(core);
}
export const who = (sub: string | null): Principal =>
  sub === null
    ? ANON
    : { sub, roles: [], groups: [], scopes: [], claims: new Map<string, string>() };

// Deploys as alice and insists on 201, so a test that deploys never silently runs against nothing.
export async function put(
  r: Rig,
  route: string,
  o: { kind?: "action" | "function"; src?: string; query?: string; ct?: string } = {},
) {
  const res = await deploy(r, route, { as: "alice", kind: o.kind ?? "action", ...o });
  assert.equal(res.status, 201, `deploying ${route}: ${await res.clone().text()}`);
}
export const putFn = (r: Rig, route: string, o: Parameters<typeof put>[2] = {}) =>
  put(r, route, { ...o, kind: "function" });

// A record the deploy route would refuse (or that a store could hold regardless), written straight to the store.
export async function putRaw(
  r: Rig,
  route: string,
  over: {
    declarations?: Record<string, unknown>;
    owner?: string | null;
    policy?: Record<string, unknown>;
    src?: string;
  } = {},
) {
  const i = route.lastIndexOf(":");
  const v = await r.innerVerbs.put?.(
    {
      pattern: route.slice(0, i),
      name: route.slice(i + 1),
      declarations: over.declarations ?? { kind: "action" },
      owner: over.owner === undefined ? "alice" : over.owner,
      ...(over.policy ? { policy: over.policy } : {}),
      lang: "text/javascript",
      code: new TextEncoder().encode(over.src ?? "raw"),
    },
    null,
  );
  assert.equal(typeof v, "string", "putRaw must create the record");
}

export const input = (r: Rig, i = 0) => text(r.stub.calls[i]?.input ?? new Uint8Array());
export const weak = (out: string) => `W/"${createHash("sha256").update(out).digest("hex")}"`;

// A problem on a bare verb path carries restact_verb, the path from the colon onward (draft l.1658-1660).
export async function verbProblem(res: Response, status: number, code: string, verb = ":v") {
  const body = await assertProblem(res, status, code);
  assert.equal(body.restact_verb, verb, "restact_verb");
  return body;
}

export const noCaching = (res: Response) =>
  res.headers.get("cache-control") === null && res.headers.get("etag") === null;
