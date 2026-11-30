// A reverse proxy that removes a path prefix before forwarding, as the #37 deployments do (nginx proxy_pass with a
// trailing slash, a gateway route). It records what it forwarded, so a test can assert the proxy was in the path.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const HOP = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive"]);

export async function stripProxy(upstream: string, prefix: string) {
  const forwarded: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const url = req.url ?? "";
      if (!url.startsWith(`${prefix}/`)) {
        res.writeHead(404).end("proxy: outside the prefix");
        return;
      }
      const path = url.slice(prefix.length);
      forwarded.push(path);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (HOP.has(k) || v === undefined) continue;
        for (const x of Array.isArray(v) ? v : [v]) headers.append(k, x);
      }
      const body = chunks.length > 0 && req.method !== "GET" && req.method !== "HEAD";
      try {
        const up = await fetch(`${upstream}${path}`, {
          method: req.method,
          headers,
          body: body ? Buffer.concat(chunks) : undefined,
          redirect: "manual",
        });
        const out: Record<string, string> = {};
        for (const [k, v] of up.headers) if (!HOP.has(k) && k !== "content-encoding") out[k] = v;
        res.writeHead(up.status, out).end(Buffer.from(await up.arrayBuffer()));
      } catch (e) {
        res.writeHead(502).end(String(e));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    forwarded,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}
