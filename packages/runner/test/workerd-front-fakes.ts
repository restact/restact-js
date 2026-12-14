// The in-process stand-ins W5c built for the front tests, shared so the hosted test front's tests drive the same fakes.
// Not a test file: the test glob is *.test.ts. Every value between the front and the executor, and between the
// executor and a child, crosses structuredClone, as RPC does. The children are the real js, wr and cc runners. Needs
// JSPI (Node 24+) to run a child.
import assert from "node:assert/strict";
import { Executor, type ExecutorSession, type FrontBridge } from "../src/workerd/executor.ts";
import { loadCc, loadCompileChild, loadWasmChild, loadWr } from "./wasm-child-helpers.ts";
import { createChild, loadJspi } from "./workerd-child-helpers.ts";
import { type AdmitArg, FakeRpcTarget } from "./workerd-front-helpers.ts";

export type Kind = "js" | "wr" | "cc";
type ChildLike = { run(frame: Uint8Array, fwd: unknown, opts: unknown): Promise<unknown> };
export const ran: Record<Kind, number> = { js: 0, wr: 0, cc: 0 };

let kids: Promise<Record<Kind, ChildLike>> | undefined;
export const children = () =>
  (kids ??= (async () => ({
    js: (await createChild(await loadJspi())) as unknown as ChildLike,
    wr: (await loadWasmChild(await loadWr())) as unknown as ChildLike,
    cc: (await loadCompileChild(await loadCc())) as unknown as ChildLike,
  }))());

export const cloned = <T>(v: T): T => structuredClone(v);
const settleClone = async (v: unknown) => cloned(await v);

// The forwarder as the child holds it: an RPC stub, so arguments and answers are clones.
function boundary(fwd: {
  call(i: string, f: string, a: unknown): unknown;
  log(l: unknown): unknown;
  poll(s: unknown): unknown;
}) {
  return {
    call: async (i: string, f: string, a: unknown) => cloned(await fwd.call(i, f, cloned(a))),
    log: (line: unknown) => {
      const r = fwd.log(cloned(line));
      return r && typeof (r as PromiseLike<unknown>).then === "function"
        ? (r as PromiseLike<unknown>).then(cloned)
        : cloned(r);
    },
    // An RPC round trip is a macrotask turn. A microtask-only hop lets a verb that polls in a loop starve every timer in
    // this process, which no hosted call can do to another, and the queue checks then never see their own timers fire.
    poll: async (s: unknown) => {
      await new Promise<void>((r) => setTimeout(r, 0));
      return cloned(await fwd.poll(s));
    },
  };
}

// A gate holds every child start, as a cold load would, until the suite opens it.
export function loader(gate?: Promise<void>) {
  return {
    get(id: string, _code: unknown) {
      const kind = id.slice(0, id.indexOf(":")) as Kind;
      return {
        getEntrypoint(name: string, o: { limits: { cpuMs: number } }) {
          assert.equal(name, "Runner");
          assert.ok(
            Number.isSafeInteger(o.limits.cpuMs) && o.limits.cpuMs >= 1,
            "cpuMs " + o.limits.cpuMs,
          );
          return {
            async run(frame: Uint8Array, fwd: Parameters<typeof boundary>[0], opts: unknown) {
              const f = cloned(frame);
              const op = cloned(opts);
              await gate;
              ran[kind]++;
              const kid = (await children())[kind];
              return settleClone(kid.run(f, boundary(fwd), op));
            },
          };
        },
      };
    },
  };
}

function wrapSession(s: ExecutorSession) {
  class Session extends FakeRpcTarget {
    run(frame: unknown, bridge: FrontBridge, cpuMs: unknown, kind: unknown, opts: unknown) {
      return s
        .run(cloned(frame) as Uint8Array, bridge, cloned(cpuMs), cloned(kind), cloned(opts))
        .then(cloned);
    }
    cancel(t: unknown) {
      s.cancel(cloned(t));
    }
    release() {
      s.release();
    }
    [Symbol.dispose]() {
      s.release();
    }
  }
  return new Session();
}

// The executor namespace: one real Executor per slot object, built at the first admit with that slot and level.
export function executorNamespace(gate?: Promise<void>) {
  const execs = new Map<string, Executor>();
  const aborts = new Map<string, AbortController>();
  const exec = (name: string, arg: AdmitArg) => {
    let e = execs.get(name);
    if (!e) {
      // Anonymous slots reuse at L1: it stands in for the hosted level, so the run still covers the setup that can report preempts: true.
      const level = arg.level === "L1" || name.startsWith("anon:") ? "L1" : "L2";
      e = new Executor(
        {},
        { LOADER: loader(gate) },
        {
          build: "test",
          slot: String(arg.slot),
          code: () => "code",
          reuse: level,
          // The platform's abort ends the isolate and rejects with this text; the executor reads it as an observed end.
          retire: async () => {
            throw new Error("abortIsolate() was called.");
          },
        },
      );
      execs.set(name, e);
    }
    return e;
  };
  const granted = (r: { status: string; session?: ExecutorSession }) =>
    r.status === "admitted" && r.session
      ? { status: "admitted", session: wrapSession(r.session) }
      : cloned(r);
  return {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      async tryAdmit(arg: unknown) {
        return granted(await exec(id.name, cloned(arg) as AdmitArg).tryAdmit());
      },
      async admit(arg: unknown) {
        const a = cloned(arg) as AdmitArg;
        const ac = new AbortController();
        const key = JSON.stringify(a.ticket);
        aborts.set(key, ac);
        try {
          return granted(await exec(id.name, a).admit({ signal: ac.signal }));
        } finally {
          aborts.delete(key);
        }
      },
      cancelAdmit(ticket: unknown) {
        aborts.get(JSON.stringify(cloned(ticket)))?.abort();
      },
    }),
  };
}

// Adds a root tree to options that are an object without one; anything else reaches the front unchanged.
export const addTree = (o: unknown) =>
  typeof o === "object" && o !== null && !("tree" in o)
    ? { ...o, tree: { token: crypto.randomUUID() } }
    : o;
