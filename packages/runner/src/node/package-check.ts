// The check both process entries run before anything is read from the host: the package's own files are beside its code,
// and the package is this one (#991).
import { fileURLToPath } from "node:url";
import { own } from "../own.ts";
import { bundlerError, checkPackageFiles } from "./located.ts";
import { readBounded } from "./process/readings.ts";

export function checkProcessPackage(): void {
  checkPackageFiles({ worker: false, wasm: true, process: true });
  checkPackageName();
}

// A child may read the whole package root, so an application's directory that holds copies of these files must not pass
// for it. The read is bounded, and every failure to read or parse refuses.
function checkPackageName(): void {
  const manifest = fileURLToPath(new URL("../../package.json", import.meta.url));
  let name: unknown;
  try {
    name = own(JSON.parse(readBounded(manifest)) as object, "name");
  } catch {
    name = undefined;
  }
  if (name !== "@restact/runner")
    throw bundlerError(`${manifest} is not the package.json of @restact/runner`);
}
