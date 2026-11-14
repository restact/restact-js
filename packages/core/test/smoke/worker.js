// The workerd side of the core smoke. The runner's wasm cores arrive as WebAssembly.Module through the capnp
// config; createRunner rejects a set that differs from gen/integrity.js. Built once, at module scope.
import c1 from "../../../runner/gen/js_runner.core.wasm";
import c2 from "../../../runner/gen/js_runner.core2.wasm";
import c3 from "../../../runner/gen/js_runner.core3.wasm";
import { handler } from "./serve.ts";

const h = handler({
  modules: {
    "js_runner.core.wasm": c1,
    "js_runner.core2.wasm": c2,
    "js_runner.core3.wasm": c3,
  },
});
export default { fetch: (req) => h(req) };
