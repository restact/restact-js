// The Durable Object class of the executor script (ADR 0026 sections 1, 2 and 7). The platform base classes are
// injected, so this module imports nothing from cloudflare: and loads on Node for tests; the shipped main module passes
// DurableObject and RpcTarget. One object is one slot: the first admit fixes its slot name and level, and the Executor is
// built then.
import type { AdmitReason } from "./diagnostics.ts";
import {
  BACKOFF_MESSAGE,
  BUNDLE_REFUSAL,
  type BundleCheck,
  type ChildKind,
  checkExecutorEnv,
  createBundleCheck,
  ENV_REFUSAL,
  Executor,
  type ExecutorSession,
  isChildKind,
  type RunResult,
} from "./executor.ts";
import { createRetire } from "./retire.ts";
import { WIRE_VERSION } from "./wireVersion.ts";

/** Tickets waiting in admit, by the front's ticket. The Executor's own queue cap is the same number. */
const MAX_TICKETS = 16;
const MAX_NAME = 200;
const WIRE_FIX = "deploy the front and the executor script from one @restact/runner version";

type Unavailable = {
  status: "unavailable";
  message: string;
  reason?: "wire-mismatch" | "backoff" | AdmitReason;
};
const refuse = (message: string): Unavailable => ({ status: "unavailable", message });

type Level = "L1" | "L2";
type Rpc = new () => object;
type Base = new (ctx: unknown, env: unknown) => object;

export function defineExecutor(
  DurableObjectBase: Base,
  RpcTarget: Rpc,
  o: {
    build: string;
    code(kind: string): unknown;
    /**
     * One kind's bundle check, called once per kind, before the kind is first admitted or run. After a rejection every
     * use of that kind is unavailable.
     */
    verify?: (kind: ChildKind) => Promise<void>;
  },
): new (
  ctx: unknown,
  env: unknown,
) => object {
  // What the front holds for a granted tree. Methods only on the prototype; the session lives in a # field.
  class Session extends RpcTarget {
    readonly #s: ExecutorSession;
    constructor(s: ExecutorSession) {
      super();
      this.#s = s;
    }
    run(
      frame: Uint8Array,
      bridge: Parameters<ExecutorSession["run"]>[1],
      cpuMs: unknown,
      kind: unknown,
      opts?: unknown,
    ): Promise<RunResult> {
      return this.#s.run(frame, bridge, cpuMs, kind, opts);
    }
    cancel(token: unknown): void {
      this.#s.cancel(token);
    }
    release(): void {
      this.#s.release();
    }
    // The backstop when the front's request ends before it releases: stubs die with their request.
    [Symbol.dispose](): void {
      this.#s.release();
    }
  }

  return class ExecutorObject extends DurableObjectBase {
    readonly #env: { LOADER: unknown };
    #exec: Executor | undefined;
    #slot = "";
    #level: Level = "L2";
    readonly #tickets = new Map<string, AbortController>();
    // Shared by admit and the executor's frames: one verdict per kind for the life of the object.
    readonly #checked: BundleCheck = createBundleCheck(o.verify);

    constructor(ctx: unknown, env: unknown) {
      checkExecutorEnv(env);
      // The Durable Object has no use for an env without the loader, so it refuses one now, not at the first admit.
      if (!Object.hasOwn(env as object, "LOADER")) throw new Error(ENV_REFUSAL);
      super(ctx, env);
      this.#env = env as { LOADER: unknown };
    }

    // Validates the request without fixing anything.
    #check(a: unknown): { slot: string; level: Level; kind: ChildKind } | Unavailable {
      if (typeof a !== "object" || a === null) return refuse("bad admit request");
      const { slot, level, wire } = a as Record<string, unknown>;
      if (wire !== WIRE_VERSION) return { ...refuse(`${WIRE_FIX}.`), reason: "wire-mismatch" };
      if (
        typeof slot !== "string" ||
        slot === "" ||
        slot.length > MAX_NAME ||
        (level !== "L1" && level !== "L2")
      ) {
        return refuse("bad admit request");
      }
      // Read after the wire version: another version's request may not have a kind.
      const { kind } = a as Record<string, unknown>;
      if (!isChildKind(kind)) return refuse("bad admit request");
      return { slot, level, kind };
    }

    // Builds the Executor on the first good request. Called only after every check has passed, so a refused admit fixes
    // nothing.
    #executor(slot: string, level: Level): Executor | Unavailable {
      if (this.#exec) {
        // The object cannot read its own name, so the first admit's is the only one it can hold to.
        if (slot !== this.#slot || level !== this.#level)
          return refuse("executor is fixed to another slot");
        return this.#exec;
      }
      const loader = this.#env.LOADER as Parameters<typeof createRetire>[0]["loader"];
      this.#exec = new Executor(null, this.#env, {
        build: o.build,
        slot,
        code: o.code,
        check: this.#checked,
        RpcTarget,
        reuse: level,
        ...(level === "L1" ? { retire: createRetire({ loader, code: o.code }) } : {}),
      });
      this.#slot = slot;
      this.#level = level;
      return this.#exec;
    }

    async tryAdmit(
      a: unknown,
    ): Promise<{ status: "admitted"; session: Session } | { status: "busy" } | Unavailable> {
      const c = this.#check(a);
      if ("status" in c) return c;
      if (!(await this.#checked(c.kind))) return refuse(BUNDLE_REFUSAL);
      const x = this.#executor(c.slot, c.level);
      if (!(x instanceof Executor)) return x;
      const r = await x.tryAdmit();
      if (r.status === "backoff") return { ...refuse(BACKOFF_MESSAGE), reason: "backoff" };
      return r.status === "admitted" ? { status: "admitted", session: new Session(r.session) } : r;
    }

    async admit(a: unknown): Promise<{ status: "admitted"; session: Session } | Unavailable> {
      const c = this.#check(a);
      if ("status" in c) return c;
      // After the await, so the ticket checks and the map insert below run with no gap between them.
      if (!(await this.#checked(c.kind))) return refuse(BUNDLE_REFUSAL);
      // The ticket is checked before the executor is built: a refused admit must not fix the slot or level.
      const ticket = (a as { ticket?: unknown }).ticket;
      if (typeof ticket !== "string" || ticket === "") return refuse("no admit ticket");
      if (this.#tickets.has(ticket)) return refuse("admit ticket in use");
      if (this.#tickets.size >= MAX_TICKETS)
        return { ...refuse("too many waiting admits"), reason: "queue-full" };
      const x = this.#executor(c.slot, c.level);
      if (!(x instanceof Executor)) return x;
      // No AbortSignal crosses RPC, so the front ends a waiting admit with cancelAdmit(ticket).
      const ac = new AbortController();
      this.#tickets.set(ticket, ac);
      try {
        const r = await x.admit({ signal: ac.signal });
        return r.status === "admitted"
          ? { status: "admitted", session: new Session(r.session) }
          : r;
      } finally {
        this.#tickets.delete(ticket);
      }
    }

    cancelAdmit(ticket: unknown): void {
      if (typeof ticket === "string") this.#tickets.get(ticket)?.abort();
    }
  };
}
