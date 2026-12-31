// Rigs for the bare-path dispatch tests (ADR 0039 sections 4 to 10). A stub verb is its own route as source, so a test
// reads which accessor ran from `ran`; the stored object at /pets/fido is what a request is served from when none runs.
import assert from "node:assert/strict";
import { mock } from "node:test";
import type { VerbStore } from "../src/index.ts";
import { deploy } from "./deploy.helpers.ts";
import { keepStrict } from "./helpers.ts";
import { type Fn, type ORig, objectRig, seed } from "./object.helpers.ts";

export const KIND = {
  get: "function",
  list: "function",
  create: "action",
  update: "action",
  set: "action",
  delete: "action",
} as const;
export type Name = keyof typeof KIND;
export const ALL_NAMES = Object.keys(KIND) as Name[];

export type Ran = { route: string; input: string; path?: string; method?: string; type?: string };
type Over = NonNullable<Parameters<typeof objectRig>[0]> & { accessors?: unknown };
export type ARig = ORig & { ran: Ran[]; behave: Record<string, Fn> };

// A core with dispatch on. Implicit binding keeps these suites free of anchor setup, which the option refuses with
// a provider unless it is named; the strict-binding cases build their own rig with `rig({ accessors: true })`.
export function accRig(o: Over = {}): ARig {
  mock.method(console, "warn", () => {});
  const r = objectRig({ accessors: { implicitBinding: "allow" }, ...o } as never) as ARig;
  const ran: Ran[] = [];
  const behave: Record<string, Fn> = {};
  r.use(async (obj, c) => {
    const imports = c.opts.imports as
      | { request?: { method?(): unknown; header(n: string): unknown } }
      | undefined;
    const e: Ran = { route: c.source, input: new TextDecoder().decode(c.input) };
    try {
      e.path = (obj as { path?: () => string | undefined }).path?.();
    } catch {
      // an unbound verb has no path import to call
    }
    // Without httpVerbs a script holds no request import (ADR 0025 section 3).
    if (imports?.request?.method) {
      e.method = String(await imports.request.method());
      try {
        e.type = (await imports.request.header("content-type")) as string | undefined;
      } catch {
        // the field is not declared in request_headers
      }
    }
    ran.push(e);
    const f = behave[c.source];
    return f ? f(obj, c) : `out:${c.source}`;
  });
  return Object.assign(r, { ran, behave });
}

export const OBJ = "/pets/fido";
export const STORED = { n: 1 };

// A readable object at /pets/fido, owned by alice, which a request is served from when no accessor runs.
export async function world(o: Over = {}) {
  const r = accRig(o);
  await seed(r.inner, OBJ, { policy: { read: ["public"] }, members: { ...STORED } });
  return r;
}
export const members = async (r: ARig, path = OBJ) => (await r.inner.getObject(path))?.members;

// Deploys an accessor as alice and insists on 201. Its source is its route.
export async function acc(
  r: ARig,
  route: string,
  o: { exec?: "public" | "owner"; query?: string } = {},
) {
  const name = route.slice(route.lastIndexOf(":") + 1) as Name;
  const res = await deploy(r, route, {
    as: "alice",
    kind: KIND[name],
    src: route,
    query: [`exec=${o.exec ?? "public"}`, o.query].filter(Boolean).join("&"),
  });
  assert.equal(res.status, 201, `deploying ${route}: ${await res.clone().text()}`);
}
export const deployAll = (r: ARig, names: Name[], at = "pets/fido") =>
  Promise.all(names.map((n) => acc(r, `${at}:${n}`)));

export function ask(
  r: ARig,
  method: string,
  path: string,
  o: { as?: string | null; body?: unknown; headers?: Record<string, string> } = {},
) {
  return r.call(method, path, {
    as: o.as === undefined ? "alice" : o.as,
    ...(o.body === undefined ? {} : { body: o.body }),
    ...(o.headers ? { headers: o.headers } : {}),
  });
}
export const routes = (r: ARig) => r.ran.map((x) => x.route);
export const none = (r: ARig) => assert.deepEqual(r.ran, [], "no accessor ran");

// A verb store whose `candidates` read fails while `down.on` is set, for every name or only `down.name`.
export function flaky(down: { on: boolean; name?: string }) {
  return (inner: VerbStore): VerbStore =>
    keepStrict(
      {
        atomicConditional: inner.atomicConditional,
        ...(inner.sync ? { sync: true as const } : {}),
        list: (...a: Parameters<VerbStore["list"]>) => inner.list(...a),
        get: (...a: Parameters<VerbStore["get"]>) => inner.get(...a),
        candidates: (...a: Parameters<VerbStore["candidates"]>) => {
          if (down.on && (down.name === undefined || a[1] === down.name))
            throw new Error("store down");
          return inner.candidates(...a);
        },
        ...(inner.put ? { put: inner.put.bind(inner) } : {}),
        ...(inner.delete ? { delete: inner.delete.bind(inner) } : {}),
      } as VerbStore,
      inner,
    );
}
