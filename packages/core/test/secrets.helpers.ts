// Shared rig for the /secrets tests (ADR 0030): a real core over memoryStore(), a recording backend of the test's own
// (so the HTTP rules are not coupled to memorySecrets), and the scan that proves a value sent to /secrets appears
// nowhere the core can show it.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { CoreOptions, ObjectStore } from "../src/index.ts";
import { type Rig, rig } from "./dataPlane.helpers.ts";

// Distinctive enough that a substring hit cannot be a coincidence.
export const VALUE = "hunter2-SECRET-VALUE-31337";
// Text a backend's error carries (a client library may quote the request it failed to send); it must never surface.
export const LEAK = "vault.internal-backend-error-marker";
export const NAME = "vault/db";
// The name with a leading slash, as a backend ref and a stored `verify` hold it.
export const REF = `/${NAME}`;
// The key the record is stored under.
export const KEY = `/@secrets/${NAME}`;
export const OWNER_ONLY = { read: ["owner"], write: ["owner"], delete: ["owner"] };
export const VERSION = /^[A-Za-z0-9_-]{22}$/; // 128 random bits, base64url without padding (section 3)

export type Op = {
  op: "put" | "resolve" | "delete";
  path: string;
  version: string;
  value?: unknown;
  signal?: AbortSignal | undefined;
};
export type BackendOpts = { failPut?: boolean; failDelete?: boolean; holdPut?: boolean };

export function backendOf(opts: BackendOpts = {}, order: string[] = []) {
  const ops: Op[] = [];
  const kept = new Map<string, unknown>();
  const key = (r: { path: string; version: string }) => `${r.path}|${r.version}`;
  const b = {
    ops,
    kept,
    opts,
    key,
    async put(
      ref: { path: string; version: string },
      value: unknown,
      o?: { signal?: AbortSignal },
    ): Promise<void> {
      ops.push({ op: "put", ...ref, value: structuredClone(value), signal: o?.signal });
      // never settles: the host's deadline must end the request
      if (b.opts.holdPut) return new Promise<void>(() => {});
      if (b.opts.failPut) throw new Error(`${LEAK} rejected ${JSON.stringify(value)}`);
      kept.set(key(ref), structuredClone(value));
    },
    async resolve(ref: { path: string; version: string }) {
      ops.push({ op: "resolve", ...ref });
      return kept.has(key(ref)) ? structuredClone(kept.get(key(ref))) : undefined;
    },
    async delete(ref: { path: string; version: string }, o?: { signal?: AbortSignal }) {
      ops.push({ op: "delete", ...ref, signal: o?.signal });
      order.push("backend.delete");
      if (b.opts.failDelete) throw new Error(`${LEAK} refused delete`);
      kept.delete(key(ref));
    },
  };
  return b;
}
export type Backend = ReturnType<typeof backendOf>;

export type SRig = Rig & {
  b: Backend;
  // Every response (status line, headers, body) the rig's `send` saw, for the leak scan.
  seen: string[];
  // Every record written to the object store, as JSON.
  writes: string[];
  // "backend.delete" and "store.delete" in the order they happened.
  order: string[];
};

type RigOver = NonNullable<Parameters<typeof rig>[0]>;
export function secretRig(
  o: Omit<RigOver, "secrets"> & { backend?: BackendOpts; log?: CoreOptions["log"] } = {},
): SRig {
  const { backend, objects, ...over } = o;
  const order: string[] = [];
  const b = backendOf(backend, order);
  const writes: string[] = [];
  const record = (i: ObjectStore): ObjectStore => ({
    ...i,
    putObject: (p, n, v) => {
      writes.push(JSON.stringify(n));
      return i.putObject?.(p, n, v) ?? false;
    },
    deleteObject: (p, v) => {
      order.push("store.delete");
      return i.deleteObject?.(p, v) ?? false;
    },
  });
  const r = rig({
    ...over,
    objects: (i) => (objects ? objects(record(i)) : record(i)),
    secrets: { backend: b },
  });
  return Object.assign(r, { b, seen: [] as string[], writes, order });
}

// One request, recorded for the leak scan. `path` is relative to the API root, or to the base with `root`.
export async function send(
  r: SRig,
  method: string,
  path: string,
  as: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
  root = false,
): Promise<Response> {
  const res = await r.call(method, path, {
    as,
    root,
    ...(body === undefined ? {} : { body }),
    headers,
  });
  const head = [...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n");
  r.seen.push(`${res.status}\n${head}\n${await res.clone().text()}`);
  return res;
}
// A request on /secrets/<name>; `name` is sent as given, so a test encodes it.
export const secret = (
  r: SRig,
  method: string,
  as: string | null,
  body?: unknown,
  name = NAME,
  headers: Record<string, string> = {},
) => send(r, method, `/secrets/${name}`, as, body, headers, true);

// Sets a value and insists that it landed, so a later assertion never runs against a write that did not.
export async function kept(
  r: SRig,
  as: string | null = "alice",
  body: Record<string, unknown> = {},
  name = NAME,
): Promise<string> {
  const res = await secret(r, "PUT", as, { value: VALUE, ...body }, name);
  const text = await res.text();
  assert.ok(res.status === 200 || res.status === 201, text);
  const { version } = JSON.parse(text) as { version: string };
  assert.match(version, VERSION);
  return version;
}

// A delegated credential: the provider's principal carries an `act` claim.
export const DELEGATED = JSON.stringify({ sub: "alice", claims: { act: "agent" } });

export const record = async (r: Rig, name = NAME) => r.inner.getObject(`/@secrets/${name}`);

// Everything console wrote while the test ran, so a diagnostic that names a value is found.
export function captureLogs(t: TestContext): string[] {
  const out: string[] = [];
  for (const k of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, k, (...a: unknown[]) => {
      const text = (x: unknown) =>
        x instanceof Error ? (x.stack ?? x.message) : typeof x === "string" ? x : JSON.stringify(x);
      out.push(a.map(text).join(" "));
    });
  }
  return out;
}

// Every run of six characters of a planted value: an error text may quote any short part of what it refused.
export const fragments = (value: string): string[] =>
  Array.from({ length: value.length - 5 }, (_, i) => value.slice(i, i + 6));

// The value (and the text a failing backend quotes it in) is in no response, no stored record and no log line.
export async function assertClean(r: SRig, logs: string[] = []) {
  const stored = await r.inner.scan?.("/", undefined, 1000);
  assert.ok(r.seen.length > 0, "the scan saw at least one response");
  const hay = [...r.seen, ...r.writes, JSON.stringify(stored), ...logs];
  const needles = [...fragments(VALUE), LEAK, Buffer.from(VALUE).toString("base64")];
  for (const x of hay) {
    for (const n of needles) assert.ok(!x.includes(n), `found ${n} in: ${x.slice(0, 300)}`);
  }
}
