import assert from "node:assert/strict";
import { type CallInit, type Rig, rig } from "./dataPlane.helpers.ts";
import { DISCOVERY } from "./helpers.ts";

export { rig };
export const JS = "text/javascript";
export const SRC = "export default () => 'woof'";
export const SRC2 = "export default () => 'meow'";
// The route as `verb=` carries it, and the path of the same verb under /act.
export const ROUTE = "animals/dogs/fido:noise";
export const VERB = "/animals/dogs/fido:noise";

type Deploy = {
  as?: CallInit["as"];
  kind?: string; // "action" unless named
  query?: string; // further parameters, already encoded
  src?: string | Uint8Array; // bytes for a component
  ct?: string | null; // null sends none
  headers?: Record<string, string>;
};

// POST <base>/act/modules, the reference profile of the draft's deployment section.
export function deploy(r: Rig, route: string, o: Deploy = {}): Promise<Response> {
  const q = `verb=${encodeURIComponent(route)}&kind=${o.kind ?? "action"}${o.query ? `&${o.query}` : ""}`;
  return r.call("POST", `/modules?${q}`, {
    ...(o.as === undefined ? {} : { as: o.as }),
    body: o.src ?? SRC,
    noType: o.ct === null,
    headers: { ...(o.ct === null ? {} : { "content-type": o.ct ?? JS }), ...o.headers },
  });
}

// PUT or POST-free helpers for the property paths.
export function putCode(r: Rig, path: string, o: Deploy = {}): Promise<Response> {
  return r.call("PUT", `${path}/code`, {
    ...(o.as === undefined ? {} : { as: o.as }),
    body: o.src ?? SRC,
    noType: o.ct === null,
    headers: o.ct === null ? {} : { "content-type": o.ct ?? JS },
  });
}
export function putPolicy(
  r: Rig,
  path: string,
  body: unknown,
  as: CallInit["as"] = "alice",
): Promise<Response> {
  return r.call("PUT", `${path}/policy`, { as, body });
}

export async function discovery(r: Rig, as?: string | null, method = "GET") {
  const headers: Record<string, string> = as ? { "x-as": as } : {};
  return r.core.fetch(
    new Request(`http://localhost${DISCOVERY}`, { method, headers }),
    {},
    DISCOVERY,
  );
}

type Entry = { route: string; verb: Record<string, unknown> } & Record<string, unknown>;
export async function listing(r: Rig, as?: string | null): Promise<Entry[]> {
  const res = await discovery(r, as);
  const doc = (await res.json()) as { verbs?: Entry[] };
  assert.ok(Array.isArray(doc.verbs), "the document carries a verbs array");
  return doc.verbs as Entry[];
}
// Routes carry no leading slash in restactd; the draft's own examples show both, so compare without it.
export const routeOf = (e: Entry) => e.route.replace(/^\//, "");
export const entryFor = async (r: Rig, route: string, as?: string | null) =>
  (await listing(r, as)).find((e) => routeOf(e) === route);

// A declaration may sit on the entry or inside its `verb` object; the draft's text says "member of the entry".
export const member = (e: Record<string, unknown> | undefined, key: string): unknown =>
  (e?.verb as Record<string, unknown> | undefined)?.[key] ?? e?.[key];

// Every stored definition, whatever the store keys them by.
export async function stored(r: Rig) {
  const hs = (await r.innerVerbs.list()).items;
  return Promise.all(hs.map((h) => r.innerVerbs.get(h.pattern, h.name)));
}

export const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

// The simple-profile view of a verb's policy, `public` and ["public"] being one thing.
export async function policyOf(r: Rig, path: string, as: CallInit["as"] = "alice") {
  const res = await r.call("GET", `${path}/policy`, { as });
  const p = (await res.json()) as Record<string, unknown>;
  const pick = (k: string) => (p[k] === undefined ? undefined : asList(p[k]));
  return {
    status: res.status,
    owner: p.owner,
    read: pick("read"),
    execute: pick("execute"),
    write: pick("write"),
  };
}

export const allowOf = (res: Response) =>
  new Set(
    (res.headers.get("allow") ?? "")
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
  );
