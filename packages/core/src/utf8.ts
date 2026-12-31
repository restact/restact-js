// Strict UTF-8 that keeps a leading byte order mark, or undefined for bytes that are not UTF-8. For bytes that are judged
// or sent on: a dropped mark would make them another value. `utf8` in objects.ts drops it.
export function exactUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}
