import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Principal } from "../src/index.ts";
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
type PutOpts = Parameters<typeof put>[2];
export const putFn = (r: Rig, route: string, o: PutOpts = {}) =>
  put(r, route, { ...o, kind: "function" });

// `put` and `putFn` leave the verb to alice alone, as an upload does. These two open its `execute` to everyone, for a
// test whose caller is someone else and whose point is what the verb then does.
export const putPublic = (r: Rig, route: string, o: PutOpts = {}) =>
  put(r, route, { ...o, query: ["exec=public", o?.query].filter(Boolean).join("&") });
export const putFnPublic = (r: Rig, route: string, o: PutOpts = {}) =>
  putPublic(r, route, { ...o, kind: "function" });

// A record the deploy route would refuse (or that a store could hold regardless), written straight to the store.
export async function putRaw(
  r: Rig,
  route: string,
  over: {
    declarations?: Record<string, unknown>;
    owner?: string | null;
    policy?: Record<string, unknown>;
    src?: string;
    // The principal that last wrote the code (ADR 0034); absent as a host without the feature leaves it.
    codeBy?: string;
    // ADR 0038 section 6: set when a full-authority principal wrote the code. Typed unknown so a test can store 1,
    // "true" or false, which this core never writes.
    codeFullAuthority?: unknown;
    // The owner of each exact edge as the deploy recorded it (ADR 0043). Typed unknown so a test can store a malformed one.
    callOwners?: unknown;
  } = {},
) {
  const i = route.lastIndexOf(":");
  const v = await r.innerVerbs.put?.(
    {
      pattern: route.slice(0, i),
      name: route.slice(i + 1),
      declarations: over.declarations ?? { kind: "action" },
      owner: over.owner === undefined ? "alice" : over.owner,
      ...(over.codeBy === undefined ? {} : { codeBy: over.codeBy }),
      ...(over.codeFullAuthority === undefined
        ? {}
        : { codeFullAuthority: over.codeFullAuthority }),
      ...(over.callOwners === undefined ? {} : { callOwners: over.callOwners }),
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
