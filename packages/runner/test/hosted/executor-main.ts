// The executor script of the packaged README: the loader and nothing else. It has no route, variable, secret or other
// binding, so what a verb escapes into holds no more than LOADER.
import { DurableObject, RpcTarget } from "cloudflare:workers";
import * as cc from "@restact/runner/workerd/cc-child";
import { defineExecutor } from "@restact/runner/workerd/executor";
import * as js from "@restact/runner/workerd/js-child";
import * as wr from "@restact/runner/workerd/wr-child";

export const Executor = defineExecutor({ DurableObject, RpcTarget, bundles: { js, wr, cc } });
export default { fetch: () => new Response(null, { status: 404 }) };
