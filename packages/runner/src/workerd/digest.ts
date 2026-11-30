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

// The `build` part of every executor id: a changed child never re-enters an isolate that holds the old code.
// Digests are taken in a fixed kind order, so the same set always gives the same build.
export const childBuildOf = (digests: { jsChild?: string; wrChild?: string; ccChild?: string }) =>
  sha256Hex(
    (["jsChild", "wrChild", "ccChild"] as const)
      .flatMap((k) => (digests[k] === undefined ? [] : [`${k}:${digests[k]}`]))
      .join("\n"),
  ).then((h) => h.slice(0, 16));
