// The one platform module the hosted front imports, declared by hand so the kit needs no workers-types package.
// wrangler's default rules load a .bin file as its bytes.
declare module "*.bin" {
  const bytes: ArrayBuffer;
  export default bytes;
}

declare module "cloudflare:workers" {
  export class RpcTarget {}
  export function waitUntil(promise: Promise<unknown>): void;
  export class DurableObject {
    constructor(ctx: unknown, env: unknown);
  }
}
