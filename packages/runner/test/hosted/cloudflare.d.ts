// The one platform module the hosted front imports, declared by hand so the kit needs no workers-types package.
declare module "cloudflare:workers" {
  export class RpcTarget {}
  export class DurableObject {
    constructor(ctx: unknown, env: unknown);
  }
}
