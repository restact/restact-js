// The probe Worker of XW. Each route is one measurement; probe.ts drives them with fetch and reads the JSON. The same
// file runs under wrangler dev and under the Miniflare launcher, so it imports nothing.

// The workerd WebSocket and Fetcher shapes this file uses, declared here because the package has no workerd types.
interface Peer {
  binaryType: string;
  accept(): void;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, fn: (e: PeerEvent) => void): void;
}
interface PeerEvent {
  data?: unknown;
  code?: number;
}
interface Fetcher {
  fetch(url: string, init?: RequestInit): Promise<Response>;
}
interface Env {
  EXT?: Fetcher;
}

const MIB = 1024 * 1024;
const UP: RequestInit = { headers: { Upgrade: "websocket" }, redirect: "manual" };

const peerOf = (r: Response): Peer | null =>
  (r as unknown as { webSocket?: Peer | null }).webSocket ?? null;
const msg = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));
const kind = (d: unknown): { type: string; byteLength: number | null } => ({
  type: Object.prototype.toString.call(d),
  byteLength:
    d instanceof ArrayBuffer || ArrayBuffer.isView(d)
      ? d.byteLength
      : typeof d === "string"
        ? d.length
        : null,
});

async function open(fetcher: Fetcher | null, url: string): Promise<{ r: Response; peer: Peer }> {
  const init = { ...UP, signal: AbortSignal.timeout(5000) };
  const r = await (fetcher ? fetcher.fetch(url, init) : fetch(url, init));
  const peer = peerOf(r);
  if (!peer) throw new Error(`no webSocket on a ${r.status} response`);
  peer.accept();
  return { r, peer };
}

// Collects a peer's events so a route can wait for a count, a close, or a timeout.
function collect(peer: Peer): {
  got: unknown[];
  closed: { code: number | null } | null;
  until(cond: () => boolean, ms: number): Promise<void>;
} {
  const c = {
    got: [] as unknown[],
    closed: null as { code: number | null } | null,
    until(cond: () => boolean, ms: number): Promise<void> {
      return new Promise((resolve) => {
        const t0 = Date.now();
        const tick = (): void => {
          if (cond() || c.closed || Date.now() - t0 > ms) resolve();
          else setTimeout(tick, 20);
        };
        tick();
      });
    },
  };
  peer.addEventListener("message", (e) => c.got.push(e.data));
  peer.addEventListener("close", (e) => {
    c.closed = { code: e.code ?? null };
  });
  return c;
}

async function up(fetcher: Fetcher | null, url: string): Promise<unknown> {
  try {
    const init = { ...UP, signal: AbortSignal.timeout(5000) };
    const r = await (fetcher ? fetcher.fetch(url, init) : fetch(url, init));
    const peer = peerOf(r);
    const out = {
      status: r.status,
      webSocket: peer !== null,
      location: r.headers.get("location"),
      extensions: r.headers.get("sec-websocket-extensions"),
      protocol: r.headers.get("sec-websocket-protocol"),
    };
    if (peer) {
      peer.accept();
      peer.close(1000, "done");
    }
    return out;
  } catch (e) {
    return { threw: msg(e) };
  }
}

async function echo(url: string): Promise<unknown> {
  const { peer } = await open(null, url);
  let binaryType: string;
  try {
    peer.binaryType = "arraybuffer";
    binaryType = peer.binaryType;
  } catch (e) {
    binaryType = `set threw ${msg(e)}`;
  }
  const c = collect(peer);
  const sizes = [1, 1000, 65536];
  for (const n of sizes) peer.send(new Uint8Array(n).fill(7));
  await c.until(() => c.got.length >= 3, 5000);
  peer.close(1000, "done");
  return { binaryType, sent: sizes, received: c.got.map(kind), closed: c.closed };
}

async function recv(url: string): Promise<unknown> {
  const { peer } = await open(null, url);
  peer.binaryType = "arraybuffer";
  const c = collect(peer);
  await c.until(() => c.got.length >= 2, 15000);
  const out = { received: c.got.map(kind), closed: c.closed };
  if (!c.closed) peer.close(1000, "done");
  return out;
}

async function send(url: string): Promise<unknown> {
  const { peer } = await open(null, url);
  const c = collect(peer);
  const steps: unknown[] = [];
  for (const size of [31 * MIB, 33 * MIB]) {
    if (c.closed) {
      steps.push({ size, skipped: "closed" });
      continue;
    }
    const before = c.got.length;
    try {
      peer.send(new Uint8Array(size));
    } catch (e) {
      steps.push({ size, threw: msg(e) });
      continue;
    }
    await c.until(() => c.got.length > before, 15000);
    steps.push({
      size,
      ack: c.got.length > before ? c.got[c.got.length - 1] : null,
      closed: c.closed,
    });
  }
  if (!c.closed) peer.close(1000, "done");
  return { steps };
}

async function many(url: string): Promise<unknown> {
  const t0 = Date.now();
  const roundTrip = async (): Promise<Peer> => {
    const { peer } = await open(null, url);
    const c = collect(peer);
    peer.send("x");
    await c.until(() => c.got.length > 0, 5000);
    if (c.got.length === 0) throw new Error("no echo");
    return peer;
  };
  const held = await Promise.allSettled(Array.from({ length: 32 }, roundTrip));
  const heldOk = held.flatMap((h) => (h.status === "fulfilled" ? [h.value] : []));
  const heldErr = held.flatMap((h) => (h.status === "rejected" ? [msg(h.reason)] : []));
  const concurrentMs = Date.now() - t0;
  for (const p of heldOk) p.close(1000, "done");

  const t1 = Date.now();
  const stay: Peer[] = [];
  let stayErr: string | null = null;
  try {
    for (let i = 0; i < 8; i++) stay.push(await roundTrip());
  } catch (e) {
    stayErr = msg(e);
  }
  let turns = 0;
  let turnErr: string | null = null;
  try {
    for (; turns < 300; turns++) (await roundTrip()).close(1000, "done");
  } catch (e) {
    turnErr = msg(e);
  }
  for (const p of stay) p.close(1000, "done");
  return {
    concurrent: {
      opened: heldOk.length,
      failed: heldErr.length,
      firstError: heldErr[0] ?? null,
      ms: concurrentMs,
    },
    sequential: {
      kept: stay.length,
      keptError: stayErr,
      turns,
      turnError: turnErr,
      ms: Date.now() - t1,
    },
  };
}

async function ext(env: Env, url: string): Promise<unknown> {
  if (!env.EXT) return { threw: "no EXT binding" };
  try {
    const { r, peer } = await open(env.EXT, url);
    const c = collect(peer);
    peer.send("hello");
    await c.until(() => c.got.length > 0, 5000);
    peer.close(1000, "done");
    return { status: r.status, webSocket: true, reply: c.got[0] ?? null };
  } catch (e) {
    return { threw: msg(e) };
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const u = new URL(req.url);
    const target = u.searchParams.get("url") ?? "";
    const routes: Record<string, () => Promise<unknown>> = {
      "/up": () => up(null, target),
      "/echo": () => echo(target),
      "/recv": () => recv(target),
      "/send": () => send(target),
      "/many": () => many(target),
      "/ext": () => ext(env, target),
    };
    const route = routes[u.pathname];
    if (!route) return new Response("unknown route", { status: 404 });
    try {
      return Response.json(await route());
    } catch (e) {
      return Response.json({ threw: msg(e) });
    }
  },
};
