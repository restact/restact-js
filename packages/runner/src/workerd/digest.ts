// The one serializer for a child bundle's digest (ADR 0026 section 1, #314): the generator, ensure-gen and code.ts
// all hash the same canonical text, so a bundle checked at load is the bundle that was recorded. No node: imports.

export type DigestBundle = {
  mainModule: string;
  compatibilityDate: string;
  modules: Readonly<Record<string, string>>;
};

const hex = (b: ArrayBuffer) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export const sha256Hex = async (data: string | Uint8Array): Promise<string> =>
  hex(
    await crypto.subtle.digest(
      "SHA-256",
      typeof data === "string" ? new TextEncoder().encode(data) : (data as BufferSource),
    ),
  );

const byKey = (a: [string, string], b: [string, string]) =>
  a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;

// A core stands in by its hash, so the digest needs no base64: the caller hashes the decoded bytes, or reads the
// expected hash from gen/integrity.js. JSON keeps the fields unambiguous whatever the module text holds.
export const bundleDigest = (
  b: DigestBundle,
  coreHashes: Readonly<Record<string, string>>,
): Promise<string> =>
  sha256Hex(
    JSON.stringify([
      b.mainModule,
      b.compatibilityDate,
      Object.entries(b.modules).sort(byKey),
      Object.entries(coreHashes).sort(byKey),
    ]),
  );

// The exports of gen/integrity.js that the integrity digest covers, in serialization order (ADR 0042 R10).
export const INTEGRITY_EXPORTS: readonly string[] = Object.freeze([
  "component",
  "glue",
  "jco",
  "default",
  "wasmCompiler",
  "wasmRunner",
  "wasmCompilerGlue",
  "wasmRunnerGlue",
  "jspiRunner",
  "jspiRunnerGlue",
  "wasmRunnerJspi",
  "wasmRunnerJspiGlue",
  "pin",
  "generator",
  "jsChild",
  "wrChild",
  "ccChild",
  "childBuild",
]);

const encodeExport = (name: string, v: unknown): ["s", string] | ["m", [string, string][]] => {
  if (typeof v === "string") return ["s", v];
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    const entries = Object.entries(v);
    if (entries.every(([, x]) => typeof x === "string"))
      return ["m", (entries as [string, string][]).sort(byKey)];
  }
  throw new TypeError(`integrity export ${name} is neither a string nor a map of strings`);
};

// Injective: a fixed export order, a tag per value and JSON's string escaping leave no two namespaces with one text.
// integrityDigest is the hash of this text and so is not in it; any other name outside the list is refused.
export function integrityText(ns: Readonly<Record<string, unknown>>): string {
  for (const k of Object.keys(ns))
    if (k !== "integrityDigest" && !INTEGRITY_EXPORTS.includes(k))
      throw new TypeError(`integrity export ${k} is not in the digest's list`);
  return JSON.stringify([
    "restact-js/integrity-digest/v1",
    ...INTEGRITY_EXPORTS.map((n) => {
      if (!Object.hasOwn(ns, n)) throw new TypeError(`integrity export ${n} is missing`);
      return [n, encodeExport(n, ns[n])];
    }),
  ]);
}

export const integrityDigestOf = (ns: Readonly<Record<string, unknown>>): Promise<string> =>
  sha256Hex(integrityText(ns));

// The `build` part of every executor id: a changed child never re-enters an isolate that holds the old code.
// Digests are taken in a fixed kind order, so the same set always gives the same build.
export const childBuildOf = (digests: { jsChild?: string; wrChild?: string; ccChild?: string }) =>
  sha256Hex(
    (["jsChild", "wrChild", "ccChild"] as const)
      .flatMap((k) => (digests[k] === undefined ? [] : [`${k}:${digests[k]}`]))
      .join("\n"),
  ).then((h) => h.slice(0, 16));
