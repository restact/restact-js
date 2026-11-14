// The workerd side of the smoke. The three core modules arrive as WebAssembly.Module through the capnp
// config, which is the only way workerd takes wasm. createRunner rejects a set that differs from gen/integrity.js.

import c1 from "../../gen/js_runner.core.wasm";
import c2 from "../../gen/js_runner.core2.wasm";
import c3 from "../../gen/js_runner.core3.wasm";
import { createRunner } from "../../src/index.ts";
import { smoke } from "./checks.ts";

export default {
  async fetch() {
    const modules = {
      "js_runner.core.wasm": c1,
      "js_runner.core2.wasm": c2,
      "js_runner.core3.wasm": c3,
    };
    const r = createRunner({ wasm: { modules } });
    try {
      return new Response((await smoke(r)).join("\n"));
    } catch (e) {
      return new Response(`FAIL smoke threw ${e?.stack ?? e}`, { status: 500 });
    } finally {
      r.close();
    }
  },
};
