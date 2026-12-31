// Shared setup for the object-binding tests (ADR 0027). Each rig starts with no anchors made for the deploys, so a
// test creates exactly the objects it names, owned by whom it names.
import assert from "node:assert/strict";
import { aliceOperator, type CallInit, type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { deploy, putCode, stored } from "./deploy.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";

export { aliceOperator, putRaw, seed, stored };

type Over = NonNullable<Parameters<typeof rig>[0]>;

// Strict binding is the default with the rig's configured provider; alice is the operator.
export const strictRig = (over: Over = {}) =>
  rig({ noAnchors: true, operator: aliceOperator, ...over });
export const implicitRig = (over: Over = {}) =>
  rig({ noAnchors: true, operator: aliceOperator, objectBinding: "implicit", ...over });
export const MODES = [
  ["strict", strictRig],
  ["implicit", implicitRig],
] as const;

// The anchor object, owned by `owner`; `policy` is the object's own: left out, everyone may read it; null stores none.
export const anchor = (
  r: Rig,
  path: string,
  owner: string | null,
  policy?: Record<string, unknown> | null,
) =>
  seed(r.inner, path, {
    owner,
    members: {},
    ...(policy === undefined ? {} : { policy: policy ?? undefined }),
  } as never);

const enc = (route: string) => route.replace(/\{id\}/g, "%7Bid%7D").replace(/^\//, "");

// The two ways a definition is created or replaced. `src` is a body that is not the default one.
export const ENTRIES: [
  string,
  (r: Rig, route: string, who: CallInit["as"], src?: string) => Promise<Response>,
][] = [
  ["POST /modules", (r, route, who, src) => deploy(r, route, { as: who, ...(src ? { src } : {}) })],
  [
    "PUT code",
    (r, route, who, src) => putCode(r, `/${enc(route)}`, { as: who, ...(src ? { src } : {}) }),
  ],
];

// A code PUT creates only over an inherited verb the writer may read, so its creating cases start from a readable one at
// the root. The records added.
export async function inherited(kind: string, r: Rig, route: string): Promise<number> {
  if (kind !== "PUT code") return 0;
  await putRaw(r, `:${route.slice(route.lastIndexOf(":") + 1)}`, { policy: { read: "public" } });
  return 1;
}

export async function verbState(r: Rig): Promise<string> {
  const all = await stored(r);
  return JSON.stringify(
    all
      .map((v) => [v?.pattern, v?.name, v?.version, v?.owner])
      .sort((a, b) => (String(a) < String(b) ? -1 : 1)),
  );
}

export async function problem(res: Response, status: number, code: string) {
  assert.equal(res.status, status, await res.clone().text());
  const b = (await res.json()) as Record<string, unknown>;
  assert.equal(b.restact_code, code);
  return b;
}
