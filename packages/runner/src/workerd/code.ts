// The getCode callback of ADR 0026 section 1: childCode(bundles).code(kind) is what LOADER.get takes. Each bundle is
// checked against gen/integrity.js, never against its own claims (ADR 0002), once, before any isolate loads it.
// No node: imports.
import { childBuild, jsChild, jspiRunner, jspiRunnerGlue } from "../../gen/integrity.js";
import { RunnerIntegrityError } from "../load.ts";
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

const GLUE = "gen/js_runner_jspi/js_runner_jspi.js";
// Only the js kind has a bundle until the wasm kinds ship (W3c); any other kind is refused before anything runs.
const EXPECTED: Readonly<
  Record<string, { digest: string; cores: Readonly<Record<string, string>>; glue: string }>
> = {
  js: {
    digest: jsChild,
    cores: Object.fromEntries(Object.entries(jspiRunner).map(([k, v]) => [`gen/${k}`, v])),
    glue: jspiRunnerGlue,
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
  // One synchronous snapshot: what is hashed below is what is handed out, whatever the caller does to the bundle later.
  const modules = { ...source.modules };
  const encoded = { ...source.cores };
  const { mainModule, compatibilityDate } = source;
  const decoded: Record<string, Uint8Array> = {};
  const hashes: Record<string, string> = {};
  try {
    for (const [name, b64] of Object.entries(encoded)) {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      decoded[name] = bytes;
      hashes[name] = await sha256Hex(bytes);
    }
    const sameCores =
      Object.keys(hashes).length === Object.keys(want.cores).length &&
      Object.entries(want.cores).every(([k, h]) => Object.hasOwn(hashes, k) && hashes[k] === h);
    if (!sameCores) return refuse();
    if (typeof modules[GLUE] !== "string" || (await sha256Hex(modules[GLUE])) !== want.glue)
      return refuse();
    if ((await bundleDigest({ mainModule, compatibilityDate, modules }, hashes)) !== want.digest)
      return refuse();
  } catch (e) {
    if (e instanceof RunnerIntegrityError) throw e;
    return refuse();
  }
  return { compatibilityDate, mainModule, modules, cores: decoded };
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
  const kinds = () => Object.keys(bundles).filter((k) => Object.hasOwn(EXPECTED, k));
  return {
    build: childBuild,
    // Synchronous for a kind with no bundle, so the executor answers unavailable with nothing run.
    code(kind: string): () => Promise<WorkerCode> {
      if (!Object.hasOwn(EXPECTED, kind) || !Object.hasOwn(bundles, kind))
        throw new Error("no child bundle for this kind");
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
    /** Rejects with RunnerIntegrityError when any shipped bundle fails; the same verdict every call. */
    async verify(): Promise<void> {
      await Promise.all(kinds().map(verifyKind));
    },
  };
}
