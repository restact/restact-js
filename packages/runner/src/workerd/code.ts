// The getCode callback of ADR 0026 section 1: childCode(bundles).code(kind) is what LOADER.get takes. Each bundle is
// checked against gen/integrity.js, never against its own claims (ADR 0002), once, before any isolate loads it.
// No node: imports.
import {
  ccChild,
  childBuild,
  jsChild,
  jspiRunner,
  jspiRunnerGlue,
  wasmCompiler,
  wasmCompilerGlue,
  wasmRunnerJspi,
  wasmRunnerJspiGlue,
  wrChild,
} from "../../gen/integrity.js";
import { RunnerIntegrityError } from "../integrityError.ts";
import { bundleDigest, type DigestBundle, sha256Hex } from "./digest.ts";

export type ChildBundle = DigestBundle & {
  /** path under the package to base64 bytes */
  cores: Readonly<Record<string, string>>;
};

export type WorkerCode = {
  compatibilityDate: string;
  mainModule: string;
  modules: Record<string, string | { wasm: Uint8Array }>;
  env: Record<string, never>;
  globalOutbound: null;
};

const gen = (map: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(map).map(([k, v]) => [`gen/${k}`, v]));
// Each kind is checked against its own digest, cores and glue; a kind with no entry here, or no bundle, is refused
// before anything runs. cc ships the sync compiler build, so its glue is the in-process driver's.
const EXPECTED: Readonly<
  Record<
    string,
    { digest: string; cores: Readonly<Record<string, string>>; glue: string; gluePath: string }
  >
> = {
  js: {
    digest: jsChild,
    cores: gen(jspiRunner),
    glue: jspiRunnerGlue,
    gluePath: "gen/js_runner_jspi/js_runner_jspi.js",
  },
  wr: {
    digest: wrChild,
    cores: gen(wasmRunnerJspi),
    glue: wasmRunnerJspiGlue,
    gluePath: "gen/wasm_runner_jspi/wasm_runner_jspi.js",
  },
  cc: {
    digest: ccChild,
    cores: gen(wasmCompiler),
    glue: wasmCompilerGlue,
    gluePath: "gen/wasm_compiler/wasm_compiler.js",
  },
};

type Verified = {
  compatibilityDate: string;
  mainModule: string;
  modules: Record<string, string>;
  cores: Record<string, Uint8Array>;
};

// The text is fixed and carries nothing from the bundle: a refused bundle must not leak into a message.
const refuse = (): never => {
  throw new RunnerIntegrityError("the child bundle does not match gen/integrity.js");
};

async function verifyBundle(kind: string, source: ChildBundle): Promise<Verified> {
  const want = EXPECTED[kind];
  if (!want) return refuse();
  try {
    // One synchronous snapshot: what is hashed below is what is handed out, whatever the caller does to the bundle later.
    // Inside the try so a missing bundle or a throwing getter is the same fixed refusal.
    const modules: Record<string, string> = { ...source.modules };
    const encoded: Record<string, string> = { ...source.cores };
    const { mainModule, compatibilityDate } = source;
    // Strings only, checked on the snapshot: a non-string would hash under its coerced form but be handed out as itself.
    if (typeof mainModule !== "string" || typeof compatibilityDate !== "string") return refuse();
    if (!Object.values(modules).every((m) => typeof m === "string")) return refuse();
    // Own keys, exact, before any decode: an extra core named __proto__ or constructor is refused like any other extra.
    const names = Object.keys(encoded);
    const wanted = Object.keys(want.cores);
    if (names.length !== wanted.length || !wanted.every((k) => Object.hasOwn(encoded, k)))
      return refuse();
    // Null-prototype maps: a core's name can never reach Object.prototype.
    const decoded: Record<string, Uint8Array> = Object.create(null);
    const hashes: Record<string, string> = Object.create(null);
    for (const name of names) {
      // Filled by index: Uint8Array.from would first list every character, and the check would then need about 100 MB of
      // heap for the shipped bundles.
      const binary = atob(encoded[name] as string);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      decoded[name] = bytes;
      hashes[name] = await sha256Hex(bytes);
    }
    if (!wanted.every((k) => hashes[k] === want.cores[k])) return refuse();
    const glue = modules[want.gluePath];
    if (typeof glue !== "string" || (await sha256Hex(glue)) !== want.glue) return refuse();
    if ((await bundleDigest({ mainModule, compatibilityDate, modules }, hashes)) !== want.digest)
      return refuse();
    return { compatibilityDate, mainModule, modules, cores: decoded };
  } catch (e) {
    if (e instanceof RunnerIntegrityError) throw e;
    return refuse();
  }
}

export function childCode(bundles: Readonly<Record<string, ChildBundle>>) {
  const verified = new Map<string, Promise<Verified>>();
  // Memoized with its failure: a bundle that failed once is refused for the life of this object.
  const verifyKind = (kind: string) => {
    let p = verified.get(kind);
    if (!p) {
      p = verifyBundle(kind, bundles[kind] as ChildBundle);
      verified.set(kind, p);
      p.catch(() => {}); // surfaced to each caller below; this stops an unhandled rejection when none is waiting
    }
    return p;
  };
  const shipped = (kind: string) => Object.hasOwn(EXPECTED, kind) && Object.hasOwn(bundles, kind);
  return {
    build: childBuild,
    // Synchronous for a kind with no bundle, so the executor answers unavailable with nothing run.
    code(kind: string): () => Promise<WorkerCode> {
      if (!shipped(kind)) throw new Error("no child bundle for this kind");
      return async () => {
        const v = await verifyKind(kind);
        return {
          compatibilityDate: v.compatibilityDate,
          mainModule: v.mainModule,
          // A fresh copy per load: a child that scribbles on its core cannot change what the next load gets.
          modules: {
            ...v.modules,
            ...Object.fromEntries(
              Object.entries(v.cores).map(([k, b]) => [k, { wasm: b.slice() }]),
            ),
          },
          env: {},
          globalOutbound: null,
        };
      };
    },
    /**
     * Rejects with RunnerIntegrityError when the kind's bundle fails; the same verdict every call. A kind with no
     * bundle resolves: it is no integrity failure, and code() refuses it.
     */
    async verify(kind: string): Promise<void> {
      if (shipped(kind)) await verifyKind(kind);
    },
  };
}
