// The wasm-runner pair's pin check, shared by transpile.ts and ensure-gen.ts so both refuse the same bytes:
// SHA256SUMS is hashed against the pin file first, and only then parsed; each listed file must hash to its line.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** The pinned sha256SUMS, or an error naming the first byte that is off its pin. */
export function checkPair(vendor: string): { pin: string; error?: string } {
  const pin = (
    JSON.parse(readFileSync(join(vendor, "wasm-runner.pin.json"), "utf8")) as {
      sha256SUMS: string;
    }
  ).sha256SUMS;
  const dir = join(vendor, "wasm-runner");
  const sums = readFileSync(join(dir, "SHA256SUMS"));
  if (sha256(sums) !== pin) {
    return {
      pin,
      error: `wasm-runner/SHA256SUMS sha256 ${sha256(sums)} does not match the pinned ${pin}`,
    };
  }
  const listed = new Set<string>();
  for (const line of sums.toString("utf8").split("\n").filter(Boolean)) {
    const [want, name] = line.split("  ") as [string, string];
    const got = sha256(readFileSync(join(dir, name)));
    if (got !== want) {
      return { pin, error: `wasm-runner/${name} sha256 ${got} does not match SHA256SUMS ${want}` };
    }
    listed.add(name);
  }
  // jco is handed these two names, so they must be among the verified lines.
  for (const n of ["wasm_compiler.wasm", "wasm_runner.wasm"]) {
    if (!listed.has(n)) {
      return { pin, error: `wasm-runner/${n} is not listed in SHA256SUMS (sha256)` };
    }
  }
  return { pin };
}
