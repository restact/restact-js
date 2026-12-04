// The workerd side of the core smoke. The runner's wasm cores (both builds of the js runner) arrive as
// WebAssembly.Module through the capnp config; createRunner rejects a set that differs from gen/integrity.js. Built
// once, at module scope.
import c1 from "../../../runner/gen/js_runner.core.wasm";
import c2 from "../../../runner/gen/js_runner.core2.wasm";
import c3 from "../../../runner/gen/js_runner.core3.wasm";
import jspi_0 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.conditional-host-import-0.wasm";
import jspi_1 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.conditional-host-import-1.wasm";
import jspi_2 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.conditional-host-import-2.wasm";
import jspi_3 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.conditional-host-import-3.wasm";
import jspi_4 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.conditional-host-import-4.wasm";
import jspi_5 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.conditional-host-import-5.wasm";
import jspi_6 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.conditional-host-import-6.wasm";
import jspi_7 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.conditional-host-import-7.wasm";
import jspi_8 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.conditional-host-import-8.wasm";
import jspi_9 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.conditional-host-import-9.wasm";
import jspi_10 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.conditional-host-import-10.wasm";
import jspi_11 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.core.wasm";
import jspi_12 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.core2.wasm";
import jspi_13 from "../../../runner/gen/js_runner_jspi/js_runner_jspi.core3.wasm";
import { handler } from "./serve.ts";

const h = handler({
  modules: {
    "js_runner.core.wasm": c1,
    "js_runner.core2.wasm": c2,
    "js_runner.core3.wasm": c3,
    // The JSPI build, which workerd selects: a modules source must hold the chosen build's modules.
    "js_runner_jspi/js_runner_jspi.conditional-host-import-0.wasm": jspi_0,
    "js_runner_jspi/js_runner_jspi.conditional-host-import-1.wasm": jspi_1,
    "js_runner_jspi/js_runner_jspi.conditional-host-import-2.wasm": jspi_2,
    "js_runner_jspi/js_runner_jspi.conditional-host-import-3.wasm": jspi_3,
    "js_runner_jspi/js_runner_jspi.conditional-host-import-4.wasm": jspi_4,
    "js_runner_jspi/js_runner_jspi.conditional-host-import-5.wasm": jspi_5,
    "js_runner_jspi/js_runner_jspi.conditional-host-import-6.wasm": jspi_6,
    "js_runner_jspi/js_runner_jspi.conditional-host-import-7.wasm": jspi_7,
    "js_runner_jspi/js_runner_jspi.conditional-host-import-8.wasm": jspi_8,
    "js_runner_jspi/js_runner_jspi.conditional-host-import-9.wasm": jspi_9,
    "js_runner_jspi/js_runner_jspi.conditional-host-import-10.wasm": jspi_10,
    "js_runner_jspi/js_runner_jspi.core.wasm": jspi_11,
    "js_runner_jspi/js_runner_jspi.core2.wasm": jspi_12,
    "js_runner_jspi/js_runner_jspi.core3.wasm": jspi_13,
  },
});
export default { fetch: (req) => h(req) };
