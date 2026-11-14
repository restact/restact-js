// deno run --allow-net=127.0.0.1 test/smoke/deno.ts
import { checks } from "./checks.ts";
import { handler } from "./serve.ts";

type DenoServe = (
  o: { port: number; hostname: string; onListen: () => void },
  h: (req: Request) => Promise<Response>,
) => { addr: { port: number }; shutdown(): Promise<void> };
const serve = (globalThis as unknown as { Deno: { serve: DenoServe } }).Deno.serve;

const h = handler();
const seen: string[] = [];
const server = serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, (req) => {
  seen.push(req.url);
  return h(req);
});
const log = await checks("deno", server.addr.port, seen);
await server.shutdown();
console.log(log.join("\n"));
process.exit(log.some((l) => l.startsWith("FAIL")) ? 1 : 0);
