// Shared rig for the webhook deploy tests (ADR 0032 sections 1 and 4): a real core over memoryStore() with HTTP verbs,
// one secrets mount and a durable ledger, plus the references a deployer binds a receiver to.
import assert from "node:assert/strict";
import type { RequestLedger } from "../src/index.ts";
import { memoryLedger } from "../src/index.ts";
import { composeStub, prog, type Step } from "./compose.helpers.ts";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { deploy, stored } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { backendOf, LEAK, MOUNTS } from "./secrets.helpers.ts";

export { stored };

export const ROUTE = "a/b:v";
export const PATH = "/a/b:v";
export const REF = "/vault/db";
// Valid for every scheme: UTF-8 for github, stripe and slack, and a base64 key of 32 bytes for standard-webhooks.
export const KEY = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
export const SCHEMES = ["github", "stripe", "slack", "standard-webhooks"];

// The ledger a host passes: memoryLedger's behaviour, declared durable (the core refuses one that is not).
export const durableLedger = (): RequestLedger => ({ ...memoryLedger(), durable: true });

type Opts = {
  webhooks?: unknown; // null leaves the option out
  secrets?: unknown | null;
  httpVerbs?: boolean;
  failResolve?: boolean;
  objectBinding?: "implicit" | "strict";
  runsAsOwner?: unknown; // ADR 0038
  configured?: boolean;
  objects?: NonNullable<Parameters<typeof rig>[0]>["objects"];
};

export function whRig(o: Opts = {}) {
  const b = backendOf();
  const flags = { failResolve: o.failResolve ?? false };
  const backend = {
    ...b,
    resolve: (ref: { path: string; version: string }) => {
      if (flags.failResolve) throw new Error(`${LEAK} resolve failed`);
      return b.resolve(ref);
    },
  };
  const runner = Object.assign(composeStub(), { httpFrames: true });
  const r = rig({
    runner,
    ...(o.httpVerbs === false ? {} : { httpVerbs: {} }),
    ...(o.secrets === null ? {} : { secrets: o.secrets ?? { mounts: MOUNTS, backend } }),
    ...(o.webhooks === null ? {} : { webhooks: o.webhooks ?? { ledger: durableLedger() } }),
    ...(o.objectBinding ? { objectBinding: o.objectBinding } : {}),
    ...(o.runsAsOwner === undefined ? {} : { runsAsOwner: o.runsAsOwner }),
    ...(o.configured === undefined ? {} : { configured: o.configured }),
    ...(o.objects ? { objects: o.objects } : {}),
  });
  return Object.assign(r, { b, flags, runner });
}
export type WRig = ReturnType<typeof whRig>;

// The member the reference's owner writes: a string holding the JSON text of the routes allowed to verify with it.
export const listing = (...e: { route: string; owner: string }[]) => JSON.stringify(e);

export async function putRef(
  r: Rig,
  o: { path?: string; value?: string; verifiers?: unknown; as?: string } = {},
) {
  const path = o.path ?? REF;
  const as = o.as ?? "alice";
  const meta = await r.call("PUT", path, {
    as,
    body: { verifiers: o.verifiers ?? listing({ route: ROUTE, owner: as }) },
  });
  assert.ok(meta.status < 300, `writing the reference ${path}: ${await meta.clone().text()}`);
  await sealKey(r, o.value ?? KEY, { path, as });
}

// The key of a reference, which only the seal verb takes.
export async function sealKey(r: Rig, value: string, o: { path?: string; as?: string } = {}) {
  const path = o.path ?? REF;
  const res = await r.call("POST", `${path}:seal`, { as: o.as ?? "alice", body: { value } });
  assert.equal(res.status, 200, `sealing ${path}: ${await res.clone().text()}`);
}

const OK = prog(["out", "ok"]);
export const query = (o: Record<string, string>) => new URLSearchParams(o).toString();
export const GATED = { http: "true", exec: "public", verify: "github", verify_secret: REF };

// POST /modules with the webhook parameters; `over` replaces or (with undefined) drops one.
export function dep(
  r: Rig,
  o: {
    route?: string;
    as?: string | null;
    kind?: string;
    over?: Record<string, string | undefined>;
    src?: string;
  } = {},
) {
  const q: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...GATED, ...o.over })) if (v !== undefined) q[k] = v;
  return deploy(r, o.route ?? ROUTE, {
    as: o.as === undefined ? "alice" : o.as,
    kind: o.kind ?? "action",
    query: query(q),
    src: o.src ?? OK,
  });
}

export const plain = (r: Rig, steps: Step[] = [["out", "ok"]], route = ROUTE) =>
  deploy(r, route, {
    as: "alice",
    kind: "action",
    query: "http=true&exec=public",
    src: prog(...steps),
  });

// A refusal: the status and code, nothing deployed, and neither the key nor a backend's text in the answer.
export async function refused(r: Rig, res: Response, status: number, code: string, kept = 0) {
  const text = await res.clone().text();
  const b = await assertProblem(res, status, code);
  assert.equal((await stored(r)).length, kept, "the refused deployment wrote nothing");
  assert.ok(!text.includes(KEY) && !text.includes(LEAK), "the answer names no key or backend text");
  return b;
}

export const snapshotOf = async (res: Response) => {
  const headers = [...res.headers]
    .filter(([k]) => k !== "date")
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return { status: res.status, headers, body: await res.text() };
};

export async function metaOf(r: Rig, path = PATH, as = "alice") {
  const res = await r.call("GET", `${path}/meta`, { as });
  assert.equal(res.status, 200, await res.clone().text());
  // The descriptor nests the verb's declarations under `verb`; the tests read them from the top.
  const d = (await res.json()) as Record<string, unknown>;
  return { ...d, ...(d.verb as Record<string, unknown>) };
}

export const verbRecord = (r: Rig) => r.innerVerbs.get("a/b", "v");
