// One table of how a bridge request is served (scheduler.ts bridge(), W5 decisions section 2). The scheduler's tests and
// the FrameBridge's tests both run these rows, so the two cannot drift: scheduler.ts is fenced and the bridge copies its
// rules. Each row builds fresh imports, and says the Reply the child must get and what the import saw.
import assert from "node:assert/strict";
import { pv } from "./dispatch-helpers.ts";

export type Reply =
  | { k: "ok"; v: unknown }
  | { k: "refuse"; code: string; message: string }
  | { k: "unsupported" }
  | { k: "host" };

export type Imp = Record<string, Record<string, unknown>> | undefined;
export type ServeCase = {
  name: string;
  iface: string;
  fn: string;
  args: unknown[];
  make(): { imports: Imp; calls: unknown[][] };
  reply: Reply;
  // What the import saw, checked after the reply.
  saw?: unknown[][];
};

// The call is made this long after the frame's start, with this limit, so compose's time left is the difference.
export const LIMIT_MS = 60_000;
export const ELAPSED_MS = 1000;

const spy = (result: () => unknown) => {
  const calls: unknown[][] = [];
  return {
    calls,
    fn: (...a: unknown[]) => {
      calls.push(a);
      return result();
    },
  };
};
const one = (iface: string, fn: string, result: () => unknown) => () => {
  const s = spy(result);
  return { imports: { [iface]: { [fn]: s.fn } } as Imp, calls: s.calls };
};

// Compose's third argument without its signal, which must be there.
export const timeLeft = (call: unknown) => {
  const { signal, ...rest } = call as { signal?: unknown };
  assert.ok(signal instanceof AbortSignal, "compose was given no signal");
  return rest;
};

export const SERVE_CASES: ServeCase[] = [
  {
    name: "an import's value comes back as ok",
    iface: "object",
    fn: "get",
    args: ["k"],
    make: one("object", "get", () => pv()),
    reply: { k: "ok", v: pv() },
    saw: [["k"]],
  },
  {
    name: "an async import is awaited",
    iface: "object",
    fn: "get",
    args: ["k"],
    make: one("object", "get", () => Promise.resolve(pv("later"))),
    reply: { k: "ok", v: pv("later") },
    saw: [["k"]],
  },
  {
    name: "a returned view is copied to exactly its own bytes",
    iface: "object",
    fn: "getBytes",
    args: [],
    make: one(
      "object",
      "getBytes",
      () => new Uint8Array(new Uint8Array([9, 1, 2, 3, 9]).buffer, 1, 3),
    ),
    reply: { k: "ok", v: new Uint8Array([1, 2, 3]) },
    saw: [[]],
  },
  {
    name: "a thrown {code, message} is a refusal with its own text",
    iface: "object",
    fn: "get",
    args: ["k"],
    make: one("object", "get", () => {
      throw { code: "not-found", message: "no such object" };
    }),
    reply: { k: "refuse", code: "not-found", message: "no such object" },
  },
  {
    name: "a thrown Error is a host failure and its text never crosses",
    iface: "object",
    fn: "get",
    args: ["k"],
    make: one("object", "get", () => {
      throw new Error("SECRET host detail");
    }),
    reply: { k: "host" },
  },
  {
    name: "a rejection that is not a refusal is a host failure",
    iface: "object",
    fn: "get",
    args: ["k"],
    make: one("object", "get", () => Promise.reject({ code: 7, message: "not a string code" })),
    reply: { k: "host" },
  },
  {
    name: "a missing function is unsupported",
    iface: "object",
    fn: "get",
    args: ["k"],
    make: () => ({ imports: { object: {} } as Imp, calls: [] }),
    reply: { k: "unsupported" },
  },
  {
    name: "a missing interface is unsupported",
    iface: "object",
    fn: "get",
    args: ["k"],
    make: () => ({ imports: {} as Imp, calls: [] }),
    reply: { k: "unsupported" },
  },
  {
    name: "a call with no imports at all is unsupported",
    iface: "object",
    fn: "get",
    args: ["k"],
    make: () => ({ imports: undefined, calls: [] }),
    reply: { k: "unsupported" },
  },
  {
    name: "a property that is not a function is unsupported",
    iface: "object",
    fn: "get",
    args: ["k"],
    make: () => ({ imports: { object: { get: "not callable" } } as Imp, calls: [] }),
    reply: { k: "unsupported" },
  },
  {
    name: "compose gets the time left on the frame's own deadline as a trailing {remainingMs}",
    iface: "compose",
    fn: "invoke",
    args: ["child", new Uint8Array([1, 2])],
    make: () => {
      const calls: unknown[][] = [];
      const invoke = (verb: unknown, input: unknown, call: unknown, ...more: unknown[]) => {
        calls.push([verb, input, timeLeft(call), ...more]);
        return new Uint8Array([7]);
      };
      return { imports: { compose: { invoke } } as Imp, calls };
    },
    reply: { k: "ok", v: new Uint8Array([7]) },
    saw: [["child", new Uint8Array([1, 2]), { remainingMs: LIMIT_MS - ELAPSED_MS }]],
  },
  {
    name: "another interface gets no trailing argument",
    iface: "response",
    fn: "setStatus",
    args: [201],
    make: one("response", "setStatus", () => undefined),
    reply: { k: "ok", v: undefined },
    saw: [[201]],
  },
];
