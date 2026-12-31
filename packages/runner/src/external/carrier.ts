// The external front's WebSocket carrier (ADR 0042 sections 3 and 8). The upgrade is one fetch through the service
// binding, bounded, never redirected and never rejecting; the socket's messages are cut to 1 MiB on the way out and
// classified on the way in. Every read of the binding's answer sits in a try, because the binding is not trusted to be
// well formed. No node: or cloudflare: import.
import { cutMessages, type MessageBreach, messageBytes } from "./stream.ts";

export const UPGRADE_URL = "http://restact-executor/restact-executor";
export const BOUND_MS = 5_000;
const MESSAGE_CUT = 256;

export type CallClock = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
};
export type UpgradeInit = {
  headers: { Upgrade: "websocket" };
  redirect: "manual";
  signal: AbortSignal;
};
export type Upgrade = (init: UpgradeInit) => unknown; // may throw, may return anything

export function bindingUpgrade(binding: {
  fetch: (url: string, init: UpgradeInit) => unknown;
}): Upgrade {
  return (init) => binding.fetch(UPGRADE_URL, init);
}

// The development URL form (wrangler dev). The base is checked by the options rule; the fetch is the global one, read
// by the caller at construction, and redirect: "manual" in the init keeps a 3xx a failed status, never a followed hop.
export function urlUpgrade(url: string, fetchFn: typeof fetch): Upgrade {
  const base = url.endsWith("/") ? url.slice(0, -1) : url;
  return (init) => fetchFn(base + "/restact-executor", init);
}

export type SocketLike = {
  accept(): void;
  binaryType: string;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, fn: (ev: { data?: unknown }) => void): void;
};

export type UpgradeResult =
  | { k: "socket"; socket: SocketLike }
  | { k: "server-full" }
  | {
      k: "failed";
      why: "rejected" | "bound" | "status" | "no-socket" | "extension";
      status?: number;
      message?: string;
      reference?: string;
    }
  | { k: "deadline" };

const quietly = (fn: () => void): void => {
  try {
    fn();
  } catch {
    // A socket that cannot close is already gone.
  }
};

// workerd throws on close() of a socket that was never accepted, so a refused socket is accepted, then closed.
function discard(socket: SocketLike): void {
  quietly(() => socket.accept());
  quietly(() => socket.close(1000));
}

// Cut on a character boundary so the text stays valid UTF-8.
function cutText(s: string): string {
  const bytes = new TextEncoder().encode(s);
  if (bytes.length <= MESSAGE_CUT) return s;
  let end = MESSAGE_CUT;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

function rejection(e: unknown): UpgradeResult {
  let text = "";
  try {
    const m = (e as { message?: unknown } | null)?.message;
    text = typeof m === "string" ? m : "";
  } catch {
    // A hostile message getter gives no text.
  }
  const reference = /reference = ([0-9A-Za-z]{1,64})/.exec(text)?.[1];
  const out: UpgradeResult = { k: "failed", why: "rejected", message: cutText(text) };
  if (reference !== undefined) out.reference = reference;
  return out;
}

// Reads the answer and hands the socket on only when every check passes.
function judge(res: unknown): UpgradeResult {
  try {
    if (typeof res !== "object" || res === null) return { k: "failed", why: "status" };
    const r = res as {
      status?: unknown;
      webSocket?: SocketLike | null;
      headers?: { get(n: string): string | null };
    };
    const status = r.status;
    if (status === 503) return { k: "server-full" };
    if (status !== 101)
      return typeof status === "number"
        ? { k: "failed", why: "status", status }
        : { k: "failed", why: "status" };
    const socket = r.webSocket;
    if (!socket) return { k: "failed", why: "no-socket" };
    // Unreadable headers fail closed: the socket in hand is refused, never used.
    let clean = false;
    try {
      const get = r.headers?.get;
      if (typeof get === "function")
        clean =
          !get.call(r.headers, "Sec-WebSocket-Extensions") &&
          !get.call(r.headers, "Sec-WebSocket-Protocol");
    } catch {
      clean = false;
    }
    if (!clean) {
      discard(socket);
      return { k: "failed", why: "extension" };
    }
    try {
      socket.accept();
      socket.binaryType = "arraybuffer";
    } catch {
      discard(socket);
      return { k: "failed", why: "no-socket" };
    }
    return { k: "socket", socket };
  } catch {
    return { k: "failed", why: "status" };
  }
}

// Never rejects. The bound is the smaller of BOUND_MS and the call's time left; one controller carries it, the call's
// signal and the bound to the binding, and the timer settles the result even when the binding ignores the signal.
export function upgrade(
  open: Upgrade,
  o: { deadlineAt: number; signal?: AbortSignal; clock: CallClock },
): Promise<UpgradeResult> {
  const { clock } = o;
  const left = o.deadlineAt - clock.now();
  if (left <= 0 || o.signal?.aborted) return Promise.resolve({ k: "deadline" });
  const bound = Math.min(BOUND_MS, left);
  const bySignal = bound === left;
  const ctl = new AbortController();
  return new Promise<UpgradeResult>((resolve) => {
    let settled = false;
    let timer: unknown;
    const onAbort = (): void => finish({ k: "deadline" }, true);
    const finish = (r: UpgradeResult, abort: boolean): void => {
      if (settled) return;
      settled = true;
      clock.clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      if (abort) ctl.abort();
      resolve(r);
    };
    timer = clock.setTimeout(
      () => finish(bySignal ? { k: "deadline" } : { k: "failed", why: "bound" }, true),
      bound,
    );
    o.signal?.addEventListener("abort", onAbort, { once: true });
    let answer: Promise<unknown>;
    try {
      answer = Promise.resolve(
        open({ headers: { Upgrade: "websocket" }, redirect: "manual", signal: ctl.signal }),
      );
    } catch (e) {
      finish(rejection(e), false);
      return;
    }
    answer.then(
      (res) => {
        if (settled) {
          // Too late for this call: take the socket only to close it, so nothing is left open.
          const late = judge(res);
          if (late.k === "socket") quietly(() => late.socket.close(1000));
          return;
        }
        finish(judge(res), false);
      },
      (e) => finish(rejection(e), false),
    );
  });
}

export type CarrierEvent =
  | { k: "bytes"; bytes: Uint8Array }
  | { k: "breach"; why: MessageBreach }
  | { k: "end" };
export type Carrier = {
  send(bytes: Uint8Array): boolean;
  close(): void;
  readonly closed: boolean;
};

export function wireSocket(socket: SocketLike, on: (e: CarrierEvent) => void): Carrier {
  let closed = false;
  let ended = false;
  const end = (): void => {
    if (closed || ended) return;
    ended = true;
    on({ k: "end" });
  };
  socket.addEventListener("message", (ev) => {
    if (closed || ended) return;
    on(messageBytes(ev.data));
  });
  socket.addEventListener("close", end);
  socket.addEventListener("error", end);
  return {
    send(bytes) {
      if (closed || ended) return false;
      try {
        for (const part of cutMessages(bytes)) socket.send(part);
        return true;
      } catch {
        return false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      quietly(() => socket.close(1000));
    },
    get closed() {
      return closed;
    },
  };
}
