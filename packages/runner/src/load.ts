import integrity from "../gen/integrity.js";
import { instantiate, type Root } from "../gen/js_runner.js";
import { createWasiStubs, type LogEntry } from "./stubs.ts";

export class RunnerIntegrityError extends Error {
  override name = "RunnerIntegrityError";
}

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

// Until the embedder supplies the rest-act:plugin imports, every call is refused. jco lowers a thrown plain
// object to `err` only for functions whose WIT type has a result (compose.invoke, event.publish,
// llm.complete, object.set/setAt/setAtIf/remove/removeAt); in the other 17 the throw aborts the invocation.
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
  const names = Object.keys(integrity).sort();
  let modules: Record<string, WebAssembly.Module>;
  if ("modules" in source) {
    // Precompiled modules cannot be hashed; the names must at least be exactly the shipped set.
    if (Object.keys(source.modules).sort().join() !== names.join()) {
      throw new RunnerIntegrityError("modules do not match the core modules in gen/integrity.js");
    }
    modules = source.modules;
  } else {
    const { bytes } = source;
    const entries = await Promise.all(
      names.map(async (name) => {
        // Copy first: a source that keeps its buffer could swap the bytes between the hash and the compile.
        // A fresh copy: Buffer.slice() would share memory with the source.
        const b = new Uint8Array(await bytes(name));
        // Hash before compile: refused bytes never reach the WebAssembly compiler.
        const got = hex(await crypto.subtle.digest("SHA-256", b as BufferSource));
        if (got !== integrity[name]) {
          throw new RunnerIntegrityError(`${name} does not match gen/integrity.js`);
        }
        return [name, b] as const;
      }),
    );
    modules = Object.fromEntries(
      await Promise.all(
        entries.map(async ([n, b]) => [n, await WebAssembly.compile(b as BufferSource)]),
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
