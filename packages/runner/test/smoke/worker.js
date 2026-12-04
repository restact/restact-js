// The workerd side of the smoke. The three core modules arrive as WebAssembly.Module through the capnp
// config, which is the only way workerd takes wasm. createRunner rejects a set that differs from gen/integrity.js.

import c1 from "../../gen/js_runner.core.wasm";
import c2 from "../../gen/js_runner.core2.wasm";
import c3 from "../../gen/js_runner.core3.wasm";
import compiler_1 from "../../gen/wasm_compiler/wasm_compiler.core.wasm";
import compiler_2 from "../../gen/wasm_compiler/wasm_compiler.core2.wasm";
import compiler_3 from "../../gen/wasm_compiler/wasm_compiler.core3.wasm";
import runner_1 from "../../gen/wasm_runner/wasm_runner.core.wasm";
import runner_2 from "../../gen/wasm_runner/wasm_runner.core2.wasm";
import runner_3 from "../../gen/wasm_runner/wasm_runner.core3.wasm";
import { createRunner } from "../../src/index.ts";
import artifacts from "../fixtures/wasm/artifacts.json";
import handler from "../fixtures/wasm/http-handler.wasm";
import probe from "../fixtures/wasm/probe.wasm";
import { smoke } from "./checks.ts";

export default {
  async fetch() {
    const modules = {
      "js_runner.core.wasm": c1,
      "js_runner.core2.wasm": c2,
      "js_runner.core3.wasm": c3,
      // Keyed by gen-relative name, in the same map: the runner accepts a superset.
      "wasm_compiler/wasm_compiler.core.wasm": compiler_1,
      "wasm_compiler/wasm_compiler.core2.wasm": compiler_2,
      "wasm_compiler/wasm_compiler.core3.wasm": compiler_3,
      "wasm_runner/wasm_runner.core.wasm": runner_1,
      "wasm_runner/wasm_runner.core2.wasm": runner_2,
      "wasm_runner/wasm_runner.core3.wasm": runner_3,
    };
    const r = createRunner({ wasm: { modules } });
    try {
      return new Response(
        (
          await smoke(
            r,
            new Uint8Array(probe),
            artifacts.probe,
            new Uint8Array(handler),
            artifacts["http-handler"],
            true,
          )
        ).join("\n"),
      );
    } catch (e) {
      return new Response(`FAIL smoke threw ${e?.stack ?? e}`, { status: 500 });
    } finally {
      r.close();
    }
  },
};
