// The workerd side of the smoke. The three core modules arrive as WebAssembly.Module through the capnp
// config, which is the only way workerd takes wasm. createRunner rejects a set that differs from gen/integrity.js.

import c1 from "../../gen/js_runner.core.wasm";
import c2 from "../../gen/js_runner.core2.wasm";
import c3 from "../../gen/js_runner.core3.wasm";
import jspi_0 from "../../gen/js_runner_jspi/js_runner_jspi.conditional-host-import-0.wasm";
import jspi_1 from "../../gen/js_runner_jspi/js_runner_jspi.conditional-host-import-1.wasm";
import jspi_2 from "../../gen/js_runner_jspi/js_runner_jspi.conditional-host-import-2.wasm";
import jspi_3 from "../../gen/js_runner_jspi/js_runner_jspi.conditional-host-import-3.wasm";
import jspi_4 from "../../gen/js_runner_jspi/js_runner_jspi.conditional-host-import-4.wasm";
import jspi_5 from "../../gen/js_runner_jspi/js_runner_jspi.conditional-host-import-5.wasm";
import jspi_6 from "../../gen/js_runner_jspi/js_runner_jspi.conditional-host-import-6.wasm";
import jspi_7 from "../../gen/js_runner_jspi/js_runner_jspi.conditional-host-import-7.wasm";
import jspi_8 from "../../gen/js_runner_jspi/js_runner_jspi.conditional-host-import-8.wasm";
import jspi_9 from "../../gen/js_runner_jspi/js_runner_jspi.conditional-host-import-9.wasm";
import jspi_10 from "../../gen/js_runner_jspi/js_runner_jspi.conditional-host-import-10.wasm";
import jspi_11 from "../../gen/js_runner_jspi/js_runner_jspi.core.wasm";
import jspi_12 from "../../gen/js_runner_jspi/js_runner_jspi.core2.wasm";
import jspi_13 from "../../gen/js_runner_jspi/js_runner_jspi.core3.wasm";
import compiler_1 from "../../gen/wasm_compiler/wasm_compiler.core.wasm";
import compiler_2 from "../../gen/wasm_compiler/wasm_compiler.core2.wasm";
import compiler_3 from "../../gen/wasm_compiler/wasm_compiler.core3.wasm";
import runner_1 from "../../gen/wasm_runner/wasm_runner.core.wasm";
import runner_2 from "../../gen/wasm_runner/wasm_runner.core2.wasm";
import runner_3 from "../../gen/wasm_runner/wasm_runner.core3.wasm";
import wrjspi_0 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-0.wasm";
import wrjspi_1 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-1.wasm";
import wrjspi_2 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-2.wasm";
import wrjspi_3 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-3.wasm";
import wrjspi_4 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-4.wasm";
import wrjspi_5 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-5.wasm";
import wrjspi_6 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-6.wasm";
import wrjspi_7 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-7.wasm";
import wrjspi_8 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-8.wasm";
import wrjspi_9 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-9.wasm";
import wrjspi_10 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-10.wasm";
import wrjspi_11 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.core.wasm";
import wrjspi_12 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.core2.wasm";
import wrjspi_13 from "../../gen/wasm_runner_jspi/wasm_runner_jspi.core3.wasm";
import { createRunner } from "../../src/index.ts";
import artifacts from "../fixtures/wasm/artifacts.json";
import handler from "../fixtures/wasm/http-handler.wasm";
import probe from "../fixtures/wasm/probe.wasm";
import { smoke } from "./checks.ts";
import { ASYNC_IMPORTS } from "./expect.ts";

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
  // The JSPI builds, which workerd selects: the check for a modules source is exact per build.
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
  "wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-0.wasm": wrjspi_0,
  "wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-1.wasm": wrjspi_1,
  "wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-2.wasm": wrjspi_2,
  "wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-3.wasm": wrjspi_3,
  "wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-4.wasm": wrjspi_4,
  "wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-5.wasm": wrjspi_5,
  "wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-6.wasm": wrjspi_6,
  "wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-7.wasm": wrjspi_7,
  "wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-8.wasm": wrjspi_8,
  "wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-9.wasm": wrjspi_9,
  "wasm_runner_jspi/wasm_runner_jspi.conditional-host-import-10.wasm": wrjspi_10,
  "wasm_runner_jspi/wasm_runner_jspi.core.wasm": wrjspi_11,
  "wasm_runner_jspi/wasm_runner_jspi.core2.wasm": wrjspi_12,
  "wasm_runner_jspi/wasm_runner_jspi.core3.wasm": wrjspi_13,
};

// One runner for every /queue request, so a call that waits for a place is woken by another request's call finishing.
let shared;
let active = 0;
let peak = 0;
const queued = async (id) => {
  shared ??= createRunner({ wasm: { modules }, maxSuspended: 1 });
  const wait = () => new Promise((res) => setTimeout(res, 300));
  const o = await shared.invoke(
    "function invoke(i){ return 'done:' + caller.subject() }",
    new TextEncoder().encode(""),
    {
      deadlineMs: 20_000,
      imports: {
        identity: {
          // Calls inside an import at once: with one place the peak is 1 only if the cap held.
          subject: async () => {
            peak = Math.max(peak, ++active);
            await wait();
            active--;
            return `${id}:${peak}`;
          },
        },
      },
    },
  );
  return o.ok ? new TextDecoder().decode(o.value) : `FAIL ${JSON.stringify(o)}`;
};

export default {
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/queue") return new Response(await queued(url.searchParams.get("id")));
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
            ASYNC_IMPORTS.workerd,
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
