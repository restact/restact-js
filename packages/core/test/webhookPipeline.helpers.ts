// Rig for the delivery pipeline end to end (ADR 0032 sections 5 and 6): a real core with HTTP verbs, secrets,
// a recording durable ledger and an audit sink, over a stub runner whose verb body is a plain function (see objectRig).
import assert from "node:assert/strict";
import type { ObjectStore, WebhookAudit } from "../src/index.ts";
import type { Scheme } from "../src/webhook.ts";
import { type Rig, seed } from "./dataPlane.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { type Fn, objectRig } from "./object.helpers.ts";
import { backendOf } from "./secrets.helpers.ts";
import { dep, KEY, putRef, REF, ROUTE } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";

export { KEY, REF, ROUTE };
export const PATH = "/a/b:v";
// Not UTF-8, so a re-encoding anywhere between the wire and the verb shows.
export const BODY = new Uint8Array([
  0xff, 0x00, 0x7b, 0x22, 0x6b, 0x22, 0x3a, 0x31, 0x7d, 0xc3, 0x28,
]);
export const PUBLIC = { read: ["public"], write: ["public"] };

export type Opts = {
  scheme?: Scheme;
  ledger?: Parameters<typeof recordingLedger>[0];
  // A recording ledger the test made, to share it with the idempotency option.
  rec?: ReturnType<typeof recordingLedger>;
  // Merged over { ledger, audit }.
  webhooks?: Record<string, unknown>;
  idempotency?: unknown;
  objects?: (inner: ObjectStore) => ObjectStore;
  mcp?: true;
  // The admission option, passed through to the core.
  admission?: unknown;
  requestTimeoutMs?: number;
  // false is an open host: no provider is configured, so the anonymous principal may write (the object's policy decides).
  configured?: boolean;
  // Replaces the built-in secrets, e.g. with a host's own lookup.
  secrets?: unknown;
  // The host's grant ceiling, passed through to the core.
  grants?: unknown;
};

export function pipeRig(o: Opts = {}) {
  const rec = o.rec ?? recordingLedger({ durable: true, ...o.ledger });
  const b = backendOf();
  const audits: WebhookAudit[] = [];
  const r = objectRig({
    http: true,
    secrets: o.secrets ?? { backend: b },
    webhooks: {
      ledger: rec.ledger,
      audit: (a: WebhookAudit) => void audits.push(a),
      ...o.webhooks,
    },
    ...(o.idempotency === undefined ? {} : { idempotency: o.idempotency }),
    ...(o.objects ? { objects: o.objects } : {}),
    ...(o.mcp ? { mcp: true as const } : {}),
    ...(o.admission === undefined ? {} : { admission: o.admission }),
    ...(o.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: o.requestTimeoutMs }),
    ...(o.configured === undefined ? {} : { configured: o.configured }),
    ...(o.grants === undefined ? {} : { grants: o.grants }),
  });
  // One entry per run of the verb: its input bytes. A test that expects no run asserts this stays empty.
  const runs: { input: Uint8Array; source: string }[] = [];
  const run = (f: Fn = () => "ok") =>
    r.use((obj, c) => {
      runs.push({ input: c.input, source: c.source });
      return f(obj, c);
    });
  run();
  return Object.assign(r, { rec, audits, runs, run, b, scheme: o.scheme ?? ("github" as Scheme) });
}
export type PRig = ReturnType<typeof pipeRig>;

// The reference, the gated deploy by alice, and a public bound object at /a/b the verb may write to.
export async function ready(r: PRig, o: { policy?: Record<string, unknown> } = {}) {
  await putRef(r as unknown as Rig);
  const res = await dep(r, { over: { verify: r.scheme } });
  assert.equal(res.status, 201, await res.clone().text());
  await seed(r.inner, "/a/b", { owner: "alice", policy: o.policy ?? PUBLIC, members: {} });
}

export type Send = {
  scheme?: Scheme;
  body?: Uint8Array;
  id?: string;
  // Seconds; default is now.
  t?: number;
  // Replaces the signature fields (an empty object sends none).
  headers?: Record<string, string>;
  as?: string | null;
  path?: string;
};
export const send = (r: PRig, o: Send = {}) => {
  const scheme = o.scheme ?? r.scheme;
  const body = o.body ?? BODY;
  const sig =
    o.headers ??
    signed(scheme, KEY, body, { t: o.t ?? Math.floor(Date.now() / 1000), id: o.id ?? "msg_1" });
  return r.call("POST", o.path ?? PATH, {
    ...(o.as === undefined ? { as: null } : { as: o.as }),
    body,
    headers: { "content-type": "application/octet-stream", ...sig },
  });
};

// The gated record stored again at another pattern, which deploy refuses for a webhook verb (a route with a wildcard
// is never a delivery's own route): the way a request reaches a record at a path that is not its pattern.
export async function patterned(r: PRig, pattern: string) {
  const { version: _v, ...bare } = (await r.innerVerbs.get("a/b", "v")) as {
    version: string;
    pattern: string;
  };
  assert.notEqual(await r.innerVerbs.put?.({ ...bare, pattern } as never, null), false);
}

// Key reads so far. A test that expects none beyond the deploy's snapshots this after ready(), which reads the key once.
export const keyReads = (r: PRig) => r.b.ops.filter((o) => o.op === "resolve").length;
export const code = async (res: Response) =>
  ((await res.clone().json()) as { restact_code?: string }).restact_code;
export const stored = async (r: PRig, path: string) => (await r.inner.getObject(path))?.members;
