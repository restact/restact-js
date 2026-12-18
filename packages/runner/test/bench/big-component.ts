// Builds the 2 MiB component the measurements compile (ADR 0024 slice 7, task 11), in memory: nothing is written and no
// program is looked up. It is code-heavy on purpose: many functions of one fixed body, so compiling it costs what a large real
// component costs and the size is known. Built with the installed jco's own API from identity-reader.wat plus filler functions.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { componentEmbed, componentNew, parse } from "@bytecodealliance/jco";

const fixtures = new URL("../fixtures/wasm/", import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, fixtures), "utf8");

// The component's size must land in this window: at most wasmVerbs.maxComponentBytes (2 MiB), and close to it.
const MIN_BYTES = 2_000_000;
const MAX_BYTES = 2_097_152;
const TARGET_BYTES = 2_050_000; // the middle of the window
const FIRST_COUNT = 2_000; // the first guess of filler functions; the size is then fitted from two builds
const FITS = 6; // builds at most before the generator gives up
// One filler body: a straight-line chain of integer arithmetic, FILLER_STEPS steps long. Every function has this body, so
// the compiler's work per function is the same and the count sets the size.
const FILLER_STEPS = 60;
const FILLER_BODY =
  "local.get 0 " +
  "i32.const 7 i32.xor i32.const 3 i32.add i32.const 5 i32.mul ".repeat(FILLER_STEPS);

export type BigComponent = { bytes: Uint8Array; size: number; sha256: string; functions: number };

// One build with `count` filler functions. The world and the interfaces it uses are one WIT source: the rest-act package
// file and the world file, whose package line the first already carries.
async function build(count: number): Promise<Uint8Array> {
  const base = read("src/identity-reader.wat");
  const filler = Array.from(
    { length: count },
    () => "(func (param i32) (result i32) " + FILLER_BODY + ")\n",
  ).join("");
  const core = await parse(base.slice(0, base.lastIndexOf(")")) + filler + ")\n");
  const world = read("src/identity-reader.wit").replace(/^package [^\n]*\n/m, "");
  const embedded = await componentEmbed({
    binary: core,
    witSource: read("wit/rest-act.wit") + "\n" + world,
    world: "identity-reader",
  });
  return componentNew(embedded);
}

// Fits the filler count to the size window from two builds (the size is linear in the count), then checks the window.
export async function buildBigComponent(): Promise<BigComponent> {
  let a = { count: FIRST_COUNT, size: (await build(FIRST_COUNT)).length };
  let b = { count: FIRST_COUNT * 2, size: (await build(FIRST_COUNT * 2)).length };
  for (let n = 0; n < FITS; n++) {
    const perFunction = (b.size - a.size) / (b.count - a.count);
    const count = Math.round(b.count + (TARGET_BYTES - b.size) / perFunction);
    const bytes = await build(count);
    if (bytes.length >= MIN_BYTES && bytes.length <= MAX_BYTES) {
      return {
        bytes,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        functions: count,
      };
    }
    a = b;
    b = { count, size: bytes.length };
  }
  throw new Error("the generator did not fit the size window");
}
