// Fakes for the external front's tests (ADR 0042 slice X2b): a WebSocket as workerd hands it over, and a service
// binding that records every fetch.
import { flush } from "./scheduler-helpers.ts";

type Listener = (ev: { data?: unknown }) => void;

export class FakeSocket {
  binaryType = "blob";
  acceptCalls = 0;
  accepted = false;
  sent: Uint8Array[] = [];
  closes: { code?: number; reason?: string }[] = [];
  sendThrows = false;
  acceptThrows = false;
  #listeners = new Map<string, Listener[]>();
  #closed = false;
  accept(): void {
    if (this.acceptThrows) throw new Error("accept failed");
    this.acceptCalls++;
    this.accepted = true;
  }
  send(data: Uint8Array): void {
    if (this.#closed) throw new Error("send after close");
    if (this.sendThrows) throw new Error("send failed");
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    // workerd refuses close() on a socket that was never accepted, so a front must accept before it closes.
    if (!this.accepted)
      throw new Error("You must call one of accept() or addEventListener() before close()");
    this.#closed = true;
    this.closes.push({ code, reason });
  }
  addEventListener(type: string, fn: Listener): void {
    const l = this.#listeners.get(type) ?? [];
    l.push(fn);
    this.#listeners.set(type, l);
  }
  // Events arrive on a later turn, as they do in workerd, never inside the call that caused them.
  deliver(type: string, ev: { data?: unknown } = {}): Promise<void> {
    for (const fn of this.#listeners.get(type) ?? []) queueMicrotask(() => fn(ev));
    return flush();
  }
  message(bytes: Uint8Array | string): Promise<void> {
    const data = typeof bytes === "string" ? bytes : bytes.slice().buffer;
    return this.deliver("message", { data });
  }
  remoteClose(): Promise<void> {
    return this.deliver("close", {});
  }
}

export type FetchCall = { url: string; init: Record<string, unknown> };
export type FakeBinding = { fetch: (url: string, init: never) => unknown; calls: FetchCall[] };

// answer runs once per fetch and may throw, return a value or return a promise.
export function fakeBinding(answer: (init: { signal: AbortSignal }) => unknown): FakeBinding {
  const calls: FetchCall[] = [];
  return {
    calls,
    fetch(url: string, init: never) {
      calls.push({ url, init });
      return answer(init);
    },
  };
}

export const upgraded = (socket: unknown, headers: Record<string, string> = {}) => ({
  status: 101,
  webSocket: socket,
  headers: new Headers(headers),
});

export const statusOnly = (status: number) => ({ status, headers: new Headers() });

// A fetch that never answers, and rejects only when its signal aborts, as a real fetch does.
export const hangs = (init: { signal: AbortSignal }) =>
  new Promise((_, reject) =>
    init.signal.addEventListener("abort", () => reject(new Error("The operation was aborted."))),
  );

// A fetch that never answers and ignores its signal, to show the bound does not depend on the binding obeying it.
export const hangsDeaf = () => new Promise(() => {});
