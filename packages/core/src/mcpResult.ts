import { parseJson } from "./json.ts";
import { essence } from "./objects.ts";
import type { Json } from "./types.ts";

type Item = Record<string, unknown>;
export type CallToolResult = { content: Item[]; structuredContent?: Json; isError?: boolean };

const isJsonType = (t: string) => t === "application/json" || t.endsWith("+json");

function base64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

// ADR 0017 section 6, the non-HTTP-verb forms: one HTTP Response converted once. `uri` is the absolute URL of the
// equivalent HTTP request, for a binary body that has no better item type.
export async function toToolResult(
  res: Response,
  version: string,
  uri: string,
): Promise<CallToolResult> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  const type = essence(res.headers.get("content-type") ?? "");
  // ignoreBOM: a verb's output is never rewritten, and the shared decoder drops a leading BOM.
  let text: string | undefined;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {}
  const json = text !== undefined && isJsonType(type) ? parseJson(text) : undefined;
  // Under the older revisions only an object is structured; the raw bytes stay in the text item either way.
  const structured =
    json !== undefined &&
    (version === "2026-07-28" ||
      (json !== null && typeof json === "object" && !Array.isArray(json)))
      ? { structuredContent: json }
      : {};
  if (res.status >= 400) {
    return { content: [{ type: "text", text: text ?? "" }], ...structured, isError: true };
  }
  if (text !== undefined) return { content: [{ type: "text", text }], ...structured };
  const blob = base64(bytes);
  const mimeType = type || "application/octet-stream";
  if (type.startsWith("image/")) return { content: [{ type: "image", data: blob, mimeType }] };
  if (type.startsWith("audio/")) return { content: [{ type: "audio", data: blob, mimeType }] };
  return { content: [{ type: "resource", resource: { uri, mimeType, blob } }] };
}
