// Rig for the delivery verification steps (ADR 0032 section 5, steps 1 to 6), driven through
// createDeliveryVerifier in src/webhookDelivery.ts:
//
//   createDeliveryVerifier({ lookup, webhooks, now, setTimeout, clearTimeout }) -> { preflight, authenticate, close, heldWindows }
//   preflight({ request, record, path, dl }) -> Promise<Response | { body: Uint8Array }>   (steps 1 and 2)
//   authenticate({ request, record, path, dl, body }) -> the same                          (steps 4 to 6)
//
// `record` is the gated verb's {owner, pattern, name, declarations}; `path` is the decoded object path the request
// named, in pattern form (no leading slash); `now` is the clock in milliseconds. A Response is a refusal, and the
// audit sink has already been told; the other result carries the verified bytes.
import { createHmac } from "node:crypto";
import { startDeadline } from "../src/deadline.ts";
import { memoryStore } from "../src/memory.ts";
import { hostLookup, storedLookup } from "../src/secretLookup.ts";
import { checkSecrets } from "../src/secrets.ts";
import type { Json, ObjectStore, SecretResolver, WebhookAudit } from "../src/types.ts";
import type { Scheme } from "../src/webhook.ts";
import { createDeliveryVerifier } from "../src/webhookDelivery.ts";
import { checkWebhooks } from "../src/webhookDeploy.ts";
import { backendOf, LEAK } from "./secrets.helpers.ts";
import { durableLedger, listing, snapshotOf } from "./webhook.helpers.ts";

export { LEAK, snapshotOf };

export const PATTERN = "a/b";
export const NAME = "v";
export const ROUTE = "a/b:v";
export const REF = "/vault/db";
export const VERSION = "AAAAAAAAAAAAAAAAAAAAAA";
export const T0 = 1_700_000_000_000;
export const TS0 = T0 / 1000;
export const MAX = 1024;
export const OWNER_ONLY = { read: ["owner"], write: ["owner"], delete: ["owner"] };

export const SCHEMES: Scheme[] = ["github", "stripe", "slack", "standard-webhooks"];
export const KEYS: Record<Scheme, string> = {
  github: "gh-key-0123456789abcdef",
  stripe: "whsec_Qz7vK2mXw9Lr4TbN8dHs",
  slack: "8f742231b10e8888abcd99yyyzzz85a5",
  "standard-webhooks": `whsec_${Buffer.alloc(32, 7).toString("base64")}`,
};
export const WRONG_KEY = "some-other-key-0123456789";

const raw = (scheme: Scheme, key: string) =>
  scheme === "standard-webhooks"
    ? Buffer.from(key.replace(/^whsec_/, ""), "base64")
    : Buffer.from(key);
const hmac = (k: Buffer, ...parts: (string | Uint8Array)[]) =>
  createHmac("sha256", k)
    .update(Buffer.concat(parts.map((p) => Buffer.from(p))))
    .digest();

// The MAC the scheme signs, computed here with node:crypto and never with the code under test.
export function macOf(scheme: Scheme, key: string, body: Uint8Array, t = TS0, id = "msg_1") {
  const k = raw(scheme, key);
  switch (scheme) {
    case "github":
      return hmac(k, body);
    case "stripe":
      return hmac(k, `${t}.`, body);
    case "slack":
      return hmac(k, `v0:${t}:`, body);
    case "standard-webhooks":
      return hmac(k, `${id}.${t}.`, body);
  }
}

export function signed(
  scheme: Scheme,
  key: string,
  body: Uint8Array,
  o: { t?: number; id?: string } = {},
): Record<string, string> {
  const t = o.t ?? TS0;
  const id = o.id ?? "msg_1";
  const m = macOf(scheme, key, body, t, id);
  switch (scheme) {
    case "github":
      return { "x-hub-signature-256": `sha256=${m.toString("hex")}` };
    case "stripe":
      return { "stripe-signature": `t=${t},v1=${m.toString("hex")}` };
    case "slack":
      return {
        "x-slack-request-timestamp": String(t),
        "x-slack-signature": `v0=${m.toString("hex")}`,
      };
    case "standard-webhooks":
      return {
        "webhook-id": id,
        "webhook-timestamp": String(t),
        "webhook-signature": `v1,${m.toString("base64")}`,
      };
  }
}

export type RigOpts = {
  scheme?: Scheme;
  maxBytes?: number;
  // false leaves the sink off, so the core prints.
  sink?: boolean;
  // Replaces the recording sink, e.g. one that throws or rejects.
  audit?: (r: WebhookAudit) => unknown;
  // The host's own lookup in place of the built-in one.
  resolve?: SecretResolver;
};

export async function dRig(o: RigOpts = {}) {
  const scheme = o.scheme ?? "github";
  const store: ObjectStore = memoryStore().objects;
  const b = backendOf();
  // hold: while set, a resolve waits on it, so a test can park loads and issue deliveries meanwhile.
  const flags: { failResolve: boolean; hold?: Promise<void> } = { failResolve: false };
  const resolves: { path: string; version: string }[] = [];
  const backend = {
    ...b,
    resolve: async (ref: { path: string; version: string }) => {
      resolves.push({ ...ref });
      if (flags.hold) await flags.hold;
      if (flags.failResolve) throw new Error(`${LEAK} resolve failed`);
      return b.resolve(ref);
    },
  };
  const secrets = checkSecrets({ backend });
  const audits: WebhookAudit[] = [];
  const clock = { t: T0 };
  // Timers on the injected clock: advance() moves it and runs what has come due.
  const timers: { at: number; fn: () => void }[] = [];
  const advance = (ms: number) => {
    clock.t += ms;
    for (const x of timers.filter((x) => x.at <= clock.t)) {
      timers.splice(timers.indexOf(x), 1);
      x.fn();
    }
  };
  const webhooks = checkWebhooks(
    {
      ledger: durableLedger(),
      maxBytes: o.maxBytes ?? MAX,
      ...(o.sink === false ? {} : { audit: o.audit ?? ((r: WebhookAudit) => void audits.push(r)) }),
    },
    { httpVerbs: true, secrets: true },
    12 * 1024 * 1024,
  );
  const verifier = createDeliveryVerifier({
    lookup: o.resolve ? hostLookup(o.resolve, 1024) : storedLookup(store, secrets, 1024),
    webhooks,
    now: () => clock.t,
    setTimeout: (fn, ms) => {
      const x = { at: clock.t + ms, fn };
      timers.push(x);
      return x;
    },
    clearTimeout: (x) => void timers.splice(timers.indexOf(x as (typeof timers)[number]), 1),
  });
  return { scheme, store, b, flags, resolves, audits, clock, advance, verifier };
}
export type DRig = Awaited<ReturnType<typeof dRig>>;

// The secret's record and the key behind its version. A later call at the same path is a new version.
export async function bindRef(
  r: DRig,
  o: {
    path?: string;
    key?: string;
    version?: string;
    owner?: string | null;
    policy?: Record<string, unknown>;
    verifiers?: Json;
    members?: Record<string, Json>;
  } = {},
) {
  const path = o.path ?? REF;
  const version = o.version ?? VERSION;
  const key = `/@secrets${path}`;
  const prior = await r.store.getObject(key);
  const members = o.members ?? {
    version,
    verifiers: o.verifiers ?? listing({ route: ROUTE, owner: "alice" }),
  };
  const next = {
    owner: o.owner === undefined ? "alice" : o.owner,
    policy: o.policy ?? OWNER_ONLY,
    members,
  };
  const put = await (r.store.putObject as NonNullable<ObjectStore["putObject"]>)(
    key,
    next,
    prior?.version ?? null,
  );
  if (put === false) throw new Error("the reference was not written");
  await r.b.put({ path, version }, o.key ?? KEYS[r.scheme]);
}

export const record = (
  r: DRig,
  o: Partial<{
    owner: string | null;
    acceptedBy: string;
    secret: string;
    scheme: Scheme;
    pattern: string;
    declarations: unknown;
  }> = {},
) => ({
  owner: o.owner === undefined ? "alice" : o.owner,
  pattern: o.pattern ?? PATTERN,
  name: NAME,
  declarations:
    "declarations" in o
      ? o.declarations
      : {
          httpVerb: {
            verify: {
              scheme: o.scheme ?? r.scheme,
              secret: o.secret ?? REF,
              acceptedBy: o.acceptedBy ?? "alice",
            },
          },
        },
});

export const BODY = new Uint8Array([
  0xff, 0x00, 0x7b, 0x22, 0x6b, 0x22, 0x3a, 0x31, 0x7d, 0xc3, 0x28,
]);

export type Delivery = {
  body?: Uint8Array;
  // Replaces the signature fields (an empty object sends none).
  headers?: Record<string, string>;
  // Signs with this key instead of the reference's.
  key?: string;
  t?: number;
  // The request's Content-Length: a number lies on purpose, null sends none.
  length?: number | null;
  path?: string;
  record?: Parameters<typeof record>[1];
  chunk?: number;
  scheme?: Scheme;
  deadlineMs?: number;
};

export async function deliver(r: DRig, d: Delivery = {}) {
  const scheme = d.scheme ?? r.scheme;
  const body = d.body ?? BODY;
  const headers: Record<string, string> = {
    ...(d.headers ??
      signed(scheme, d.key ?? KEYS[scheme], body, { t: d.t ?? Math.floor(r.clock.t / 1000) })),
  };
  if (d.length !== null) headers["content-length"] = String(d.length ?? body.length);
  const size = d.chunk ?? body.length;
  let at = 0;
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        pulls++;
        if (at >= body.length) return c.close();
        c.enqueue(body.slice(at, at + size));
        at += size;
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request("http://localhost/a/b:v", {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  } as RequestInit);
  const dl = startDeadline(d.deadlineMs ?? 30_000);
  try {
    const input = {
      request,
      record: record(r, { scheme, ...d.record }),
      path: d.path ?? PATTERN,
      dl: dl.dl,
    };
    const pre = await r.verifier.preflight(input);
    const out = pre instanceof Response ? pre : await r.verifier.authenticate({ ...input, ...pre });
    return { out, pulls: () => pulls };
  } finally {
    dl.done();
  }
}

export const isRefusal = (v: unknown): v is Response => v instanceof Response;

export const DETAIL_503 = "this route cannot verify deliveries now";
