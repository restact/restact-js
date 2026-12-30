// A component that grows its memory until a growth is refused, built in memory with the installed jco (ADR 0024 slice 9,
// 9d.L05). The answer is "refused". It gives up at 96 MiB and answers "grew!!!", so a missing cap cannot take more.
import { readFileSync } from "node:fs";
import { componentEmbed, componentNew, parse } from "@bytecodealliance/jco";

const WAT = `(module
  (memory (export "memory") 2)
  (data (i32.const 16) "refused")
  (data (i32.const 32) "grew!!!")
  (func (export "cabi_realloc") (param i32 i32 i32 i32) (result i32) (i32.const 1024))
  (func (export "invoke") (param i32 i32) (result i32)
    (local $answer i32)
    (local.set $answer (i32.const 16))
    (block $done
      (loop $more
        (br_if $done (i32.eq (memory.grow (i32.const 16)) (i32.const -1)))
        (br_if $more (i32.lt_u (memory.size) (i32.const 1536))))
      (local.set $answer (i32.const 32)))
    (i32.store8 (i32.const 64) (i32.const 0))
    (i32.store (i32.const 68) (local.get $answer))
    (i32.store (i32.const 72) (i32.const 7))
    (i32.const 64)))`;

const WORLD = `world grower {
    use types.{payload, invocation-error};
    export invoke: func(input: payload) -> result<payload, invocation-error>;
}`;

export async function buildGrowComponent(): Promise<Uint8Array> {
  const wit = readFileSync(new URL("./fixtures/wasm/wit/rest-act.wit", import.meta.url), "utf8");
  const embedded = await componentEmbed({
    binary: await parse(WAT),
    witSource: `${wit}\n${WORLD}`,
    world: "grower",
  });
  return componentNew(embedded);
}
