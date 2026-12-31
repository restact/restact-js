// Builds every fixture from src/*.wat and wit/ with the installed jco. `not-a-component` stays a core module.
// Shared by the committed build (`node build.ts`) and test/wasm-fixtures.test.ts, which rebuilds into a temp dir.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const jco = join(here, "..", "..", "..", "node_modules", ".bin", "jco");

// fixture name -> its world in src/<world>.wit (none for the core module)
export const FIXTURES: Record<string, string | null> = {
  probe: "probe",
  objects: "objects",
  bytes: "bytes",
  "subject-writer": "subject-writer",
  "byte-writer": "byte-writer",
  identity: "identity-reader",
  sockets: "sockets",
  http: "http",
  "http-handler": "http-handler",
  "api-root": "api-root",
  "not-a-component": null,
};

function run(...args: string[]): void {
  const r = spawnSync(jco, args, { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`jco ${args.join(" ")} failed: ${r.stderr}`);
  }
}

export function build(out: string): void {
  mkdirSync(out, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), "wasm-fixtures-"));
  try {
    for (const [name, world] of Object.entries(FIXTURES)) {
      // identity's source is identity-reader.wat: the world name avoids clashing with the interface name.
      const src = join(here, "src", `${world ?? name}.wat`);
      const core = join(tmp, `${name}.core.wasm`);
      run("parse", src, "-o", core);
      if (world === null) {
        copyFileSync(core, join(out, `${name}.wasm`));
        continue;
      }
      // jco embed ignores -n, so each build sees one world: the shared interfaces plus this fixture's world file.
      const wit = join(tmp, `${name}.wit`);
      cpSync(join(here, "wit"), wit, { recursive: true });
      copyFileSync(join(here, "src", `${world}.wit`), join(wit, `${world}.wit`));
      const embedded = join(tmp, `${name}.embed.wasm`);
      run("embed", core, "--wit", wit, "-o", embedded);
      run("new", embedded, "-o", join(out, `${name}.wasm`));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  build(here);
}
