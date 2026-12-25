// Shared rig for the secrets-mount tests (ADR 0030): a real core over memoryStore() with one mount, a recording
// backend of the test's own (so the HTTP rules are not coupled to memorySecrets), and the scan that proves a value
// written through the mount appears nowhere the core can show it.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { CoreOptions, ObjectStore, VerbStore } from "../src/index.ts";
import { over } from "./cascade.helpers.ts";
import { type Rig, rig } from "./dataPlane.helpers.ts";

// Distinctive enough that a substring hit cannot be a coincidence.
export const VALUE = "hunter2-SECRET-VALUE-31337";
// Text a backend's error carries (a client library may quote the request it failed to send); it must never surface.
export const LEAK = "vault.internal-backend-error-marker";
// Mount patterns are in the verb-route form of ADR 0021: no leading slash, {id} wildcards.
export const MOUNTS = ["vault/{id}"];
export const REF = "/vault/db";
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

export type MRig = Rig & {
  b: Backend;
  // Every response (status line, headers, body) the rig's `send` saw, for the leak scan.
  seen: string[];
  // Every record written to the object store, as JSON.
  writes: string[];
  // "backend.delete" and "store.delete" in the order they happened, and what trackVerbs adds.
  order: string[];
};

export function mounted(
  o: {
    backend?: BackendOpts;
    objects?: (inner: ObjectStore) => ObjectStore;
    mounts?: string[];
    requestTimeoutMs?: number;
    mcp?: true;
    dataProperties?: unknown;
    maxObjectBytes?: number;
    ownerQuota?: unknown;
    idempotency?: unknown;
    configured?: boolean;
    log?: CoreOptions["log"];
    // Records "verb.delete" and "store.deleteBound" in `order`, so a test can pin them against the backend delete.
    trackVerbs?: true;
    // Replaces verb-store members, as `over` does: `{ deleteBound: undefined }` is a store without it.
    verbs?: Parameters<typeof over<VerbStore>>[1];
  } = {},
): MRig {
  const order: string[] = [];
  const b = backendOf(o.backend, order);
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
    objects: (i) => (o.objects ? o.objects(record(i)) : record(i)),
    ...(o.trackVerbs || o.verbs
      ? {
          verbs: (i: VerbStore) =>
            over(i, {
              ...(o.trackVerbs
                ? {
                    delete: (real, ...a: never[]) => {
                      order.push("verb.delete");
                      return (real.delete as (...x: unknown[]) => unknown)(...a);
                    },
                    deleteBound: (real, ...a: never[]) => {
                      order.push("store.deleteBound");
                      return (real.deleteBound as (...x: unknown[]) => unknown)(...a);
                    },
                  }
                : {}),
              ...o.verbs,
            }),
        }
      : {}),
    secrets: { mounts: o.mounts ?? MOUNTS, backend: b },
    ...(o.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: o.requestTimeoutMs }),
    ...(o.mcp ? { mcp: true as const } : {}),
    ...(o.dataProperties === undefined ? {} : { dataProperties: o.dataProperties }),
    ...(o.maxObjectBytes === undefined ? {} : { maxObjectBytes: o.maxObjectBytes }),
    ...(o.ownerQuota === undefined ? {} : { ownerQuota: o.ownerQuota }),
    ...(o.idempotency === undefined ? {} : { idempotency: o.idempotency }),
    ...(o.configured === undefined ? {} : { configured: o.configured }),
    ...(o.log === undefined ? {} : { log: o.log }),
  });
  return Object.assign(r, { b, seen: [] as string[], writes, order });
}

// One request, recorded for the leak scan.
export async function send(
  r: MRig,
  method: string,
  path: string,
  as: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const res = await r.call(method, path, {
    as,
    ...(body === undefined ? {} : { body }),
    headers,
  });
  const head = [...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n");
  r.seen.push(`${res.status}\n${head}\n${await res.clone().text()}`);
  return res;
}
export const PUT = (r: MRig, as: string | null, body: unknown, path = REF, h = {}) =>
  send(r, "PUT", path, as, body, h);

export const SEAL = (r: MRig, as: string | null, body: unknown, path = REF, h = {}) =>
  send(r, "POST", `${path}:seal`, as, body, h);
// The two fixed details a client meets: a PUT of value, and a deploy of the reserved name.
export const PUT_VALUE_DETAIL =
  'a PUT does not write "value" here; POST it to the seal verb at this path';
export const RESERVED_DETAIL = 'the verb name "seal" is reserved on a server with a secrets mount';

// Seals and insists on the whole success shape, so a later assertion never runs against a write that did not land.
export async function sealed(
  r: MRig,
  as: string | null = "alice",
  value: string = VALUE,
  path = REF,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const res = await SEAL(r, as, { value, ...extra }, path);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const { version, ...rest } = JSON.parse(text) as { version: string };
  assert.deepEqual(rest, {}, "the answer is the version alone");
  assert.match(version, VERSION);
  return version;
}

// A delegated credential: the provider's principal carries an `act` claim.
export const DELEGATED = JSON.stringify({ sub: "alice", claims: { act: "agent" } });

export const members = async (r: Rig, path = REF) => (await r.inner.getObject(path))?.members;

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

// The value (and the text a failing backend quotes it in) is in no response, no stored record, no problem detail and
// no log line.
export async function assertClean(r: MRig, logs: string[] = [], paths: string[] = [REF]) {
  const stored = await Promise.all(paths.map((p) => r.inner.getObject(p)));
  const hay = [...r.seen, ...r.writes, ...stored.map((s) => JSON.stringify(s ?? null)), ...logs];
  assert.ok(r.seen.length > 0, "the scan saw at least one response");
  const needles = [VALUE, LEAK, Buffer.from(VALUE).toString("base64"), encodeURIComponent(VALUE)];
  for (const h of hay) {
    for (const n of needles) assert.ok(!h.includes(n), `found ${n} in: ${h.slice(0, 300)}`);
  }
}
