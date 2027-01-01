import integrity, {
  jspiRunner,
  wasmCompiler,
  wasmRunner,
  wasmRunnerJspi,
} from "../gen/integrity.js";
import { instantiate, type Root } from "../gen/js_runner.js";
import { jspiCoreFile } from "./coreNames.ts";
import { RunnerIntegrityError } from "./integrityError.ts";
import { pluginFunctions } from "./plugin.ts";
import { createWasiStubs, type LogEntry, withHost } from "./stubs.ts";
import { readOptions } from "./tree.ts";

export { RunnerIntegrityError };

export type Digest = (bytes: Uint8Array) => string | Promise<string>;

type Bytes = (name: string) => Promise<Uint8Array>;
type Modules = Record<string, WebAssembly.Module>;

// QuickJS interrupt accounting depends on the pinned core's layout. A caller's precompiled
// module has no bytes we can verify. Worker threads receive the main thread's verification bit.
const SCRIPT = "js_runner.core.wasm";
const METERED_HASH = "510210b9e0ae4454fbf81a3b63ca4bb5072b5000c8c6f77fa22fbbb1a29b3f2d";
export const verifiedScripts = new WeakSet<WebAssembly.Module>();

export function measuresScripts(source?: RunnerSource): boolean {
  if (integrity[SCRIPT] !== METERED_HASH) return false;
  // Check the source shape without evaluating a loader getter before the first call.
  try {
    let at: object | null = source ?? null;
    while (at !== null && at !== Object.prototype) {
      if (Object.hasOwn(at, "modules")) return false;
      at = Object.getPrototypeOf(at);
    }
    return true;
  } catch {
    return false;
  }
}

export type RunnerSource =
  | { bytes(name: string): Promise<Uint8Array> }
  | { modules: Record<string, WebAssembly.Module> };

// A source's members by the rule for options, so an inherited `modules` never skips the hash check. `modules` is a key of
// the result only where the source has it.
export const readSource = (source: RunnerSource) =>
  readOptions(source as Partial<{ bytes: Bytes; modules: Modules }>, "modules", "bytes");

export type RunnerComponent = {
  instantiate(opts?: {
    onLog?: (e: LogEntry) => void;
    deadline?: () => void;
    wanted?: () => boolean;
    raw?: boolean;
    env?: readonly (readonly [string, string])[];
    plugin?: PluginImports;
  }): Promise<Root & { end(): void }>; // end(): the invocation is over; flushes a trailing partial stderr line
  // Same instance, built synchronously from the already-compiled modules (see loadRunner).
  instantiateSync(opts?: Parameters<RunnerComponent["instantiate"]>[0]): Root & { end(): void };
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

export { pluginFunctions };

export type PluginImports = Record<string, Record<string, (...args: never[]) => unknown>>;

// Until the embedder supplies the rest-act:plugin imports, every call is refused. jco lowers a thrown plain
// object to `err` only for functions whose WIT type has a result (compose.invoke/invokeLimited, event.publish,
// llm.complete, object.set/setAt/setAtIf/updateAt/updateAtIf/setSubject/setSubjectAt/setBytes/setBytesAt/remove/removeAt/
// removeBytes/removeBytesAt/delete/deleteAt, request.header/query/queryAll, response.set*); in the others (request.method and host.apiRoot among them) the
// throw aborts the invocation.
const refuse = (fn: string) => () => {
  throw { code: "unsupported-feature", message: `${fn} is not supplied` };
};
const pluginStandIns: PluginImports = Object.fromEntries(
  Object.entries(pluginFunctions).map(([iface, fns]) => [
    `rest-act:plugin/${iface}`,
    Object.fromEntries(fns.map((f) => [f, refuse(f)])),
  ]),
);

// Hash-checks (or name-checks) and compiles the core modules; the pool does this once and posts them to workers.
export async function compileModules(
  source: RunnerSource = { bytes: fetchBytes },
  integrityMap: Record<string, string> = integrity,
  // Lowercase hex SHA-256 of a module's bytes. Absent: crypto.subtle, which starts libuv threads where there are any; the
  // process child passes a synchronous one through the runner's internal seam.
  o: { digest?: Digest } = {},
): Promise<Record<string, WebAssembly.Module>> {
  const names = Object.keys(integrityMap).sort();
  let modules: Record<string, WebAssembly.Module>;
  const read = readSource(source);
  if ("modules" in read) {
    const given = read.modules as Modules;
    // Precompiled modules cannot be hashed, so one source may hold several builds: each build needs every one of
    // its names (a JSPI build shares its .core names with the sync build), and a key that belongs to no build is refused.
    const known = new Set([
      ...Object.keys(integrity),
      ...Object.keys(wasmCompiler),
      ...Object.keys(wasmRunner),
      ...Object.keys(jspiRunner),
      ...Object.keys(wasmRunnerJspi),
    ]);
    const have = (n: string) => Object.hasOwn(given, n);
    if (!Object.keys(given).every((n) => known.has(n)) || !names.every(have)) {
      throw new RunnerIntegrityError("modules do not match the core modules in gen/integrity.js");
    }
    // Exactly this build's names: the map is used as given; a map that also holds other builds is narrowed to it.
    modules =
      Object.keys(given).length === names.length
        ? given
        : Object.fromEntries(names.map((n) => [n, given[n] as WebAssembly.Module]));
  } else {
    const bytes = read.bytes as Bytes;
    const digest = o.digest;
    const entries = await Promise.all(
      names.map(async (name) => {
        // Copy first: a source that keeps its buffer could swap the bytes between the hash and the compile.
        // A fresh copy: Buffer.slice() would share memory with the source.
        const b = new Uint8Array(await bytes.call(source, name));
        // Hash before compile: refused bytes never reach the WebAssembly compiler.
        const got = digest
          ? await digest(b)
          : hex(await crypto.subtle.digest("SHA-256", b as BufferSource));
        if (got !== integrityMap[name]) {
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
    const script = modules[SCRIPT];
    if (script && integrityMap[SCRIPT] === METERED_HASH) verifiedScripts.add(script);
  }
  return modules;
}

// Tampered bytes never improve on retry, so that is permanent (host-error); anything else is a 503.
// Only the class name, never the text: a source's error must not inject into the response.
export function loadFailure(e: unknown): { code: string; message: string } {
  const name: unknown = e instanceof Error ? e.name : undefined;
  const n = typeof name === "string" && /^\w{1,64}$/.test(name) ? name : "Error";
  return e instanceof RunnerIntegrityError
    ? { code: "host-error", message: `the runner failed its integrity check (${n})` }
    : { code: "unavailable", message: `the runner could not be built (${n})` };
}

// Capture the script instance only. Read POLL.ticks after a successful return, from the
// current buffer (memory can grow). Never retain a view across an import or expose it to a verb.
function scriptInstance(sync: boolean) {
  let memory: WebAssembly.Memory | undefined;
  const capture = (module: WebAssembly.Module, inst: WebAssembly.Instance) => {
    if (verifiedScripts.has(module)) {
      memory = inst.exports.memory as WebAssembly.Memory;
    }
    return inst;
  };
  return {
    instantiateCore: (m: WebAssembly.Module, imports: WebAssembly.Imports) =>
      sync
        ? capture(m, new WebAssembly.Instance(m, imports))
        : WebAssembly.instantiate(m, imports).then((inst) => capture(m, inst)),
    ticks: () => {
      // In this build poll_tick (core function 210) increments the first u32 of
      // PollState at 1201492. The following three words are max, after_trip, after_overflow.
      if (!memory) return undefined;
      const state = new DataView(memory.buffer, 1201492, 16);
      const n = state.getUint32(0, true);
      const cap = state.getUint32(4, true);
      return n <= cap && cap > 0 && cap <= 4_000_000 && state.getBigUint64(8, true) === 0n
        ? n
        : undefined;
    },
  };
}

// The JSPI build (ADR 0003, amendment of 2026-11-29): invoke returns a promise, and an import may return one. Its
// glue is loaded on demand, so a runtime without JSPI never parses it.
export type JspiRunnerComponent = {
  instantiate(
    opts?: Parameters<RunnerComponent["instantiate"]>[0],
  ): Promise<{ invoke(input: Uint8Array): Promise<Uint8Array>; end(): void }>;
};

export async function loadJspiRunner(
  source?: RunnerSource,
  digest?: Digest,
): Promise<JspiRunnerComponent> {
  const [modules, glue] = await Promise.all([
    compileModules(source, jspiRunner, { digest }),
    import("../gen/js_runner_jspi/js_runner_jspi.js"),
  ]);
  return {
    instantiate: async (opts) => {
      const stubs = createWasiStubs(opts);
      const { instantiateCore, ticks } = scriptInstance(false);
      const root = await glue.instantiate(
        (name) => {
          const m = modules[jspiCoreFile("js_runner_jspi", name)];
          if (!m) throw new Error(`missing core module ${name}`);
          return m;
        },
        withHost(stubs, opts?.plugin ?? pluginStandIns) as never,
        instantiateCore,
      );
      return Object.assign(root, { end: stubs.end, ticks });
    },
  };
}

export async function loadRunner(source?: RunnerSource, digest?: Digest): Promise<RunnerComponent> {
  const modules = await compileModules(source, undefined, { digest });
  // jco's instantiate is a generator driven by runNext: when getCoreModule and instantiateCore return plain
  // values (not promises) it finishes in one turn and returns the root synchronously. The default
  // instantiateCore is the async WebAssembly.instantiate, so the sync path passes new WebAssembly.Instance.
  const build = (opts: Parameters<RunnerComponent["instantiate"]>[0], sync: boolean) => {
    const stubs = createWasiStubs(opts);
    const { instantiateCore, ticks } = scriptInstance(sync);
    const root = instantiate(
      (name) => {
        const m = modules[name];
        if (!m) throw new Error(`missing core module ${name}`);
        return m;
      },
      withHost(stubs, opts?.plugin ?? pluginStandIns) as never,
      instantiateCore,
    ) as Root | Promise<Root>;
    return { root, end: stubs.end, ticks };
  };
  return {
    instantiate: async (opts) => {
      const { root, end, ticks } = build(opts, false);
      return Object.assign(await root, { end, ticks });
    },
    instantiateSync: (opts) => {
      const { root, end, ticks } = build(opts, true);
      if (root instanceof Promise) {
        root.then(undefined, () => {}); // abandoned: a later rejection must not be unhandled
        throw new Error("instantiation did not complete synchronously");
      }
      return Object.assign(root, { end, ticks });
    },
  };
}
