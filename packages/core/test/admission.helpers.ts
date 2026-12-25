// Shared rig for the admission tests (ADR 0036): a runner that holds every call it has run until the test lets go, so
// a test counts the calls a caller holds at once without a clock.
import assert from "node:assert/strict";
import { MAY_HAVE_WRITTEN, NOTHING_RAN } from "./clientTexts.helpers.ts";
import { act, actPublic, type CRig, composeStub, type Flags } from "./compose.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { streamRequest } from "./deadline.helpers.ts";
import { BASE, outErr } from "./helpers.ts";
import { verbProblem } from "./invoke.helpers.ts";

export { chain, prog } from "./compose.helpers.ts";
export { until } from "./deadline.helpers.ts";
export const MiB = 1024 * 1024;
export const enc = (s: string) => new TextEncoder().encode(s);

export type Limits = {
  maxBytes: number;
  caller: { calls: number; bytes: number };
  anonymous: { calls: number; bytes: number };
};
// A whole option object: what a test leaves out is the ruled default, so a figure a test does not name never decides it.
export const adm = (
  o: {
    maxBytes?: number;
    calls?: number;
    bytes?: number;
    anonCalls?: number;
    anonBytes?: number;
  } = {},
): Limits => ({
  maxBytes: o.maxBytes ?? 256 * MiB,
  caller: { calls: o.calls ?? 8, bytes: o.bytes ?? 64 * MiB },
  anonymous: { calls: o.anonCalls ?? o.calls ?? 8, bytes: o.anonBytes ?? o.bytes ?? 64 * MiB },
});

// Every call the runner takes runs its program and then, while `holding`, waits for release(). `when` picks which
// calls wait; `entered` is how many have reached the runner.
export function holdingStub(flags?: Flags) {
  const stub = composeStub(flags);
  const raw = stub.invoke.bind(stub);
  let open: () => void = () => {};
  let gate: Promise<void> = Promise.resolve();
  const h = {
    entered: 0,
    holding: false,
    when: (_source: string, _input: Uint8Array): boolean => true,
    // A call that should have been refused would otherwise wait for a release that comes after its own assertion.
    valveMs: 3000,
    // A runner that preempts answers its own deadline: with this set, a call whose valve fired ends as a timeout.
    expire: false,
    hold() {
      h.holding = true;
      gate = new Promise<void>((r) => {
        open = r;
      });
    },
    release() {
      h.holding = false;
      open();
    },
  };
  stub.invoke = async (source, input, opts) => {
    h.entered++;
    const out = await raw(source, input, opts);
    if (h.holding && h.when(source, input)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let fired = false;
      const valve = new Promise<void>((f) => {
        timer = setTimeout(() => {
          fired = true;
          f();
        }, h.valveMs);
      });
      await Promise.race([gate, valve]).finally(() => clearTimeout(timer));
      if (fired && h.expire) return outErr("timeout", "the call ran past its deadline", true);
    }
    return out;
  };
  return Object.assign(stub, { h });
}

type RigOver = NonNullable<Parameters<typeof rig>[0]>;
// A composition-capable core on a holding runner. `hold` false lets every call through until a test calls h.hold().
export function arig(over: Omit<RigOver, "runner"> & { flags?: Flags; hold?: boolean } = {}) {
  const { flags, hold = true, ...rest } = over;
  const stub = holdingStub(flags);
  if (hold) stub.h.hold();
  return { ...rig({ ...rest, runner: stub }), stub };
}
export type ARig = ReturnType<typeof arig>;

// A verb at `route` that answers "ok": `okVerb` for alice alone, `okVerbPublic` for every caller.
export const okVerb = (r: ARig, route = "k:v") => act(r as unknown as CRig, route, [["out", "ok"]]);
export const okVerbPublic = (r: ARig, route = "k:v") =>
  actPublic(r as unknown as CRig, route, [["out", "ok"]]);

export const post = (
  r: ARig,
  route: string,
  as: string | null = "alice",
  body: string | Uint8Array = "x",
) => r.call("POST", `/${route}`, { ...(as === null ? {} : { as }), body });

// A request whose body stream records how often it was asked for bytes. highWaterMark 0, so a stream nobody reads is
// never pulled and `pulls` is a count of the core's own reads.
export function spyBody(chunks: Uint8Array[]) {
  let i = 0;
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        pulls++;
        if (i < chunks.length) c.enqueue(chunks[i++] as Uint8Array);
        else c.close();
      },
    },
    { highWaterMark: 0 },
  );
  return {
    body,
    get pulls() {
      return pulls;
    },
  };
}

// A POST of `body` to a verb as alice (or the `x-as` named in `headers`), handed straight to the core.
export function send(
  r: ARig,
  route: string,
  body: ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
) {
  const target = `${BASE}/act/${route}`;
  return r.core.fetch(streamRequest("POST", target, body, headers), {}, target);
}

// The root's refusal of ADR 0036 section 11: the status and code, "nothing ran", Retry-After 1, and nothing that names a
// principal or a figure.
export async function refusedRoot(
  res: Response,
  status: 429 | 503,
  code: "quota" | "unavailable",
  verb = ":v",
) {
  const b = await verbProblem(res, status, code, verb);
  assert.equal(res.headers.get("retry-after"), "1", "Retry-After: 1");
  const detail = String(b.detail);
  assert.ok(detail.includes(NOTHING_RAN), `detail says nothing ran: ${detail}`);
  assert.ok(!detail.includes(MAY_HAVE_WRITTEN), detail);
  assert.doesNotMatch(detail, /alice|bob|carol|\d/, "the detail names no principal and no figure");
  assert.equal(b.errors, undefined, "no errors member");
  return b;
}

// A refusal of a child that its parent passed up (ADR 0036 section 10): the verb may have written, and no Retry-After.
export async function passedUp(res: Response, status: 429 | 503, code: "quota" | "unavailable") {
  const b = await verbProblem(res, status, code);
  assert.equal(res.headers.get("retry-after"), null, "a passed-up refusal carries no Retry-After");
  assert.ok(String(b.detail).includes(MAY_HAVE_WRITTEN), String(b.detail));
  return b;
}

// Keeps asking until the answer is not a 429 or `ms` pass: a slot that frees on a deadline, not on a callback.
export async function eventually(ask: () => Promise<Response>, ms = 8000): Promise<Response> {
  const end = Date.now() + ms;
  let last = await ask();
  while (last.status === 429 && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 50));
    last = await ask();
  }
  return last;
}
