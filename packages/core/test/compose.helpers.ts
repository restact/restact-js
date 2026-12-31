// Shared rig for the composition tests (ADR 0010). The stub runner interprets a verb's source as a JSON program, so a
// tree is described without a wasm runner, and marks codes `minted` as the real runner does: raised by itself, or a
// pair handed to it by an import in that call.
import assert from "node:assert/strict";
import type { VerbStore } from "../src/index.ts";
import { rig, stored } from "./deploy.helpers.ts";
import {
  assertProblem,
  keepStrict,
  outErr,
  outOk,
  type StubCall,
  type StubOutcome,
  stubRunner,
} from "./helpers.ts";
import { put, putFn, verbProblem } from "./invoke.helpers.ts";

export { put, putFn, stored, verbProblem };

type CallOpts = {
  input?: string;
  size?: number; // an input of this many zero bytes, instead of `input`
  times?: number;
  mode?: "pass" | "catch"; // pass: a refusal is returned as the verb's own error; catch: swallowed
  remaining?: number | "none"; // the remainingMs the import call carries (default the parent's deadline); "none" omits it
};
export type Step =
  | ["out", string]
  | ["err", string, string, boolean] // code, message, minted
  | ["call", string, CallOpts?]
  | ["log", string]
  | ["when", string, Step[]] // the steps run only when the input is exactly this text
  // The `request`, `response` and `host` imports (ADR 0011 section 4); a refusal is caught and recorded, as a verb would.
  | ["req", "method"]
  | ["req", "header", string]
  | ["req", "query" | "queryAll", string]
  | ["host", "apiRoot"]
  | ["res", "status", number]
  | ["res", "field", string, string]
  | ["res", "type", string];
export const prog = (...steps: Step[]) => JSON.stringify(steps);

type Refusal = { code: string; message: string };
const isRefusal = (e: unknown): e is Refusal =>
  typeof e === "object" &&
  e !== null &&
  typeof (e as Refusal).code === "string" &&
  typeof (e as Refusal).message === "string";
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

export type Flags = { asyncImports?: boolean; preempts?: boolean; composes?: boolean };
const BOTH: Flags = { asyncImports: true, preempts: true };
export const IN_PROCESS: Flags = { asyncImports: false, preempts: false };

// `call` is optional so a test can drive a guest that omits it.
type ComposeImport = (route: string, input: Uint8Array, call?: { remainingMs: number }) => unknown;

export function composeStub(flags: Flags = BOTH) {
  const promised: boolean[] = []; // one entry per compose call: did the import return a promise
  const caught: Refusal[] = [];
  const seen: { step: string; value?: unknown; error?: unknown }[] = []; // one per request, response or host import call
  async function exec(
    c: StubCall,
    steps: Step[],
    st: { last: Uint8Array },
  ): Promise<StubOutcome | undefined> {
    for (const step of steps) {
      if (step[0] === "out") return outOk(step[1]);
      if (step[0] === "err") return outErr(step[1], step[2], step[3]);
      if (step[0] === "log") {
        c.opts.onLog?.({ stream: "log", line: step[1], truncated: false });
      } else if (step[0] === "req" || step[0] === "res" || step[0] === "host") {
        const name = {
          method: "method",
          header: "header",
          query: "query",
          queryAll: "queryAll",
          apiRoot: "apiRoot",
          status: "setStatus",
          field: "setHeader",
          type: "setContentType",
        }[step[1]];
        const imp = (
          c.opts.imports as Record<string, Record<string, unknown> | undefined> | undefined
        )?.[{ req: "request", res: "response", host: "host" }[step[0]]];
        const f = imp?.[name];
        if (typeof f !== "function") return outErr("no-http-import", name);
        try {
          seen.push({ step: name, value: await f.apply(imp, step.slice(2)) });
        } catch (error) {
          seen.push({ step: name, error });
        }
      } else if (step[0] === "when") {
        if (dec(c.input) === step[1]) {
          const o = await exec(c, step[2], st);
          if (o) return o;
        }
      } else {
        const imports = c.opts.imports as { compose?: { invoke?: ComposeImport } } | undefined;
        const invoke = imports?.compose?.invoke;
        // The core supplies the import on every invocation; its absence is the behaviour under test.
        if (typeof invoke !== "function") return outErr("no-compose-import", "no compose import");
        const o = step[2] ?? {};
        for (let i = 0; i < (o.times ?? 1); i++) {
          const input = o.size === undefined ? enc(o.input ?? "") : new Uint8Array(o.size);
          const remainingMs = o.remaining ?? c.opts.deadlineMs;
          let failure: unknown;
          let res: unknown;
          try {
            res =
              remainingMs === "none"
                ? invoke.call(imports?.compose, step[1], input)
                : invoke.call(imports?.compose, step[1], input, { remainingMs });
          } catch (e) {
            promised.push(false);
            failure = e;
          }
          if (failure === undefined) {
            promised.push(typeof (res as { then?: unknown } | null)?.then === "function");
            try {
              st.last = (await res) as Uint8Array;
            } catch (e) {
              failure = e;
            }
          }
          if (failure === undefined) continue;
          if (!isRefusal(failure)) throw failure;
          caught.push(failure);
          if (o.mode === "catch") st.last = enc(`caught:${failure.code}`);
          else return outErr(failure.code, failure.message, true);
        }
      }
    }
    return undefined;
  }
  const s = stubRunner(async (c) => {
    const st = { last: new Uint8Array() };
    return (await exec(c, JSON.parse(c.source) as Step[], st)) ?? outOk(st.last);
  });
  return Object.assign(s, { promised, caught, seen }, flags);
}

// A VerbStore wrapper that can be armed after the deploys: `candidates`/`get` (an invocation's reads) and `list` (a
// deploy's) throw once that many calls have passed, and each calls `onRead` and waits `delay` ms first.
export function flakyVerbs() {
  const f = {
    list: Number.POSITIVE_INFINITY,
    candidates: Number.POSITIVE_INFINITY,
    get: Number.POSITIVE_INFINITY,
    delay: 0,
    onRead: () => {},
  };
  const wait = () => {
    f.onRead();
    return f.delay ? new Promise((r) => setTimeout(r, f.delay)) : undefined;
  };
  const wrap = (v: VerbStore): VerbStore =>
    keepStrict(
      {
        atomicConditional: v.atomicConditional,
        async list(...a) {
          await wait();
          if (f.list-- <= 0) throw new Error("store down");
          return v.list(...a);
        },
        async candidates(...a) {
          await wait();
          if (f.candidates-- <= 0) throw new Error("store down");
          return v.candidates(...a);
        },
        async get(...a) {
          await wait();
          if (f.get-- <= 0) throw new Error("store down");
          return v.get(...a);
        },
        put: v.put?.bind(v) as VerbStore["put"],
        delete: v.delete?.bind(v) as VerbStore["delete"],
      },
      v,
    );
  return { f, wrap };
}

type RigOpts = NonNullable<Parameters<typeof rig>[0]>;
// The default is a runner that advertises composition (asyncImports and preempts, as the Node pool does).
export function composeRig(o: Omit<RigOpts, "runner"> & { flags?: Flags } = {}) {
  // A runner that reports httpFrames, as the shipped ones do, so the core accepts `httpVerbs`.
  const stub = Object.assign(composeStub(o.flags), o.httpVerbs ? { httpFrames: true } : {});
  const { flags: _, ...rest } = o;
  return { ...rig({ ...rest, runner: stub }), stub };
}
export type CRig = ReturnType<typeof composeRig>;

// `calls=` as the profile's query carries it: each route encoded, the separator a raw `,`.
export const calls = (...routes: string[]) => `calls=${routes.map(encodeURIComponent).join(",")}`;

// Deploys an action or function running `steps`, with the declared edges.
export const act = (r: CRig, route: string, steps: Step[], edges: string[] = [], query = "") =>
  put(r, route, {
    src: prog(...steps),
    query: [edges.length ? calls(...edges) : "", query].filter(Boolean).join("&"),
  });
export const fn = (r: CRig, route: string, steps: Step[], edges: string[] = [], query = "") =>
  putFn(r, route, {
    src: prog(...steps),
    query: [edges.length ? calls(...edges) : "", query].filter(Boolean).join("&"),
  });

// `act`, open for everyone to run: for a test whose caller is not alice.
export const actPublic = (
  r: CRig,
  route: string,
  steps: Step[],
  edges: string[] = [],
  query = "",
) => act(r, route, steps, edges, ["exec=public", query].filter(Boolean).join("&"));

// k0:v calls k1:v ... the last answers "leaf": `n` frames, so depth 0 to n-1.
export async function chain(r: CRig, n: number) {
  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    await act(
      r,
      `k${i}:v`,
      last ? [["out", "leaf"]] : [["call", `k${i + 1}:v`]],
      last ? [] : [`k${i + 1}:v`],
    );
  }
  return "k0:v";
}

export const post = (r: CRig, route: string, as: string | null = "alice", body = "x") =>
  r.call("POST", `/${route}`, { ...(as === null ? {} : { as }), body });

// A refused deploy: the problem, the parameter it names (errors[].source.parameter, l.969), and an empty registry afterwards.
export async function refusedDeploy(
  r: CRig,
  res: Response,
  status: number,
  code: string,
  param: string,
) {
  const b = await assertProblem(res, status, code);
  const errs = b.errors as { source?: { parameter?: string } }[] | undefined;
  assert.ok(
    Array.isArray(errs) && errs.some((e) => e.source?.parameter === param),
    `errors[].source.parameter names ${param}`,
  );
  assert.deepEqual(await stored(r), [], "nothing was deployed");
}
