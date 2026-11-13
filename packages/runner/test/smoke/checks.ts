// Shared by the Deno, Bun and workerd smokes. No node: imports and no test framework: it must run on each.
import type { Runner } from "../../src/index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const D = 30_000;
const verb = (body: string) => `function invoke(input) { ${body} }`;

export async function smoke(r: Runner): Promise<string[]> {
  const log: string[] = [];
  const check = (name: string, pass: boolean, detail: unknown) => {
    log.push(`${pass ? "ok" : "FAIL"} ${name}${pass ? "" : ` ${JSON.stringify(detail)}`}`);
  };

  const v = await r.validate(verb("return input"));
  check("validate", v.ok, v);

  const i = await r.invoke(verb("return 'hi ' + input"), enc.encode("there"), { deadlineMs: D });
  check("invoke round trip", i.ok && dec.decode(i.value) === "hi there", i);

  // Not a tail call: the guest must grow the wasm stack until the host reports exhaustion.
  const so = await r.invoke(
    "function f(n){return f(n+1)+1} function invoke(){return String(f(0))}",
    enc.encode(""),
    { deadlineMs: D },
  );
  check("stack overflow is memory-limit", !so.ok && so.error.code === "memory-limit", so);

  const after = await r.invoke(verb("return 'up'"), enc.encode(""), { deadlineMs: D });
  check("call after overflow works", after.ok && dec.decode(after.value) === "up", after);
  return log;
}
