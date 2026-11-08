import { instantiate, type Root } from "../gen/js_runner.js";
import { createWasiStubs, type LogEntry } from "./stubs.ts";

export class RunnerIntegrityError extends Error {}

export type RunnerSource =
  | { bytes(name: string): Promise<Uint8Array> }
  | { modules: Record<string, WebAssembly.Module> };

export type RunnerComponent = {
  instantiate(opts?: { onLog?: (e: LogEntry) => void }): Promise<Root>;
};

const hex = (b: ArrayBuffer) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

// Default: fetch next to the package, which works wherever fetch does. Node's fetch refuses file: URLs,
// so Node callers pass {bytes} over fs.
const fetchBytes = async (name: string) => {
  const res = await fetch(new URL(`../gen/${name}`, import.meta.url));
  if (!res.ok) throw new Error(`cannot load ${name}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
};

// Until the embedder supplies the rest-act:plugin imports (T2b), every call is refused with a
// structured error. A thrown plain object is how jco lowers `err`.
const refuse = (fn: string) => () => {
  throw { code: "unsupported-feature", message: `${fn} is not supplied` };
};
const standIn = (...fns: string[]) => Object.fromEntries(fns.map((f) => [f, refuse(f)]));
const pluginStandIns = {
  "rest-act:plugin/compose": standIn("invoke"),
  "rest-act:plugin/event": standIn("publish"),
  "rest-act:plugin/host": standIn("log"),
  "rest-act:plugin/identity": standIn(
    "actor",
    "claim",
    "groups",
    "invoker",
    "isAnonymous",
    "roles",
    "scopes",
    "subject",
  ),
  "rest-act:plugin/llm": standIn("complete"),
  "rest-act:plugin/object": standIn(
    "get",
    "getAt",
    "getBytes",
    "getBytesAt",
    "path",
    "query",
    "remove",
    "removeAt",
    "set",
    "setAt",
    "setAtIf",
    "shape",
    "shapeAt",
  ),
};

export async function loadRunner(
  source: RunnerSource = { bytes: fetchBytes },
): Promise<RunnerComponent> {
  let modules: Record<string, WebAssembly.Module>;
  if ("modules" in source) {
    // Precompiled modules (workerd) cannot be hashed; the embedder vouches for them.
    modules = source.modules;
  } else {
    const integrity = JSON.parse(
      new TextDecoder().decode(await source.bytes("integrity.json")),
    ) as Record<string, string>;
    const fetched = await Promise.all(
      Object.entries(integrity).map(async ([name, want]) => {
        const bytes = await source.bytes(name);
        // Hash before compile: refused bytes never reach the WebAssembly compiler.
        if (hex(await crypto.subtle.digest("SHA-256", bytes as BufferSource)) !== want) {
          throw new RunnerIntegrityError(`${name} does not match gen/integrity.json`);
        }
        return [name, bytes] as const;
      }),
    );
    modules = Object.fromEntries(
      await Promise.all(
        fetched.map(async ([n, b]) => [n, await WebAssembly.compile(b as BufferSource)]),
      ),
    );
  }
  return {
    instantiate: (opts) =>
      Promise.resolve(
        instantiate(
          (name) => {
            const m = modules[name];
            if (!m) throw new Error(`missing core module ${name}`);
            return m;
          },
          { ...createWasiStubs(opts), ...pluginStandIns } as never, // jco's ImportObject keys carry @version suffixes it does not read
        ),
      ),
  };
}
