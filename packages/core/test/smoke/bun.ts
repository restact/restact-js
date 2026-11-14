// bun test/smoke/bun.ts
import { checks } from "./checks.ts";
import { handler } from "./serve.ts";

type BunServe = (o: {
  port: number;
  hostname: string;
  fetch: (req: Request) => Promise<Response>;
}) => { port: number; stop(close?: boolean): void };
const serve = (globalThis as unknown as { Bun: { serve: BunServe } }).Bun.serve;

const h = handler();
const seen: string[] = [];
const server = serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    seen.push(req.url);
    return h(req);
  },
});
const log = await checks("bun", server.port, seen);
server.stop(true);
console.log(log.join("\n"));
process.exit(log.some((l) => l.startsWith("FAIL")) ? 1 : 0);
