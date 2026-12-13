import type { HttpOutcome } from "./frame.ts";
import { parseJson } from "./json.ts";
import { essence, isJsonType } from "./objects.ts";
import type { Json } from "./types.ts";

type Item = Record<string, unknown>;
export type CallToolResult = {
  content: Item[];
  structuredContent?: Json;
  isError?: boolean;
  _meta?: Record<string, Json>;
};

function base64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

// ignoreBOM: a verb's output is never rewritten, and the shared decoder drops a leading BOM.
function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

// The one item for bytes that are not text: image, audio, else an embedded resource at `uri`.
function binaryItem(bytes: Uint8Array, media: string, uri: string): Item {
  const blob = base64(bytes);
  const type = essence(media);
  // The full media type, parameters included; only the image/audio test uses the essence.
  const mimeType = media || "application/octet-stream";
  if (type.startsWith("image/")) return { type: "image", data: blob, mimeType };
  if (type.startsWith("audio/")) return { type: "audio", data: blob, mimeType };
  return { type: "resource", resource: { uri, mimeType, blob } };
}

// ADR 0017 section 6, the non-HTTP-verb forms: one HTTP Response converted once. `uri` is the absolute URL of the
// equivalent HTTP request, for a binary body that has no better item type. `anyInteger` is for list_verbs, whose schemas
// are I-JSON and may hold an integer beyond the data plane's bound; verb output keeps that bound.
export async function toToolResult(
  res: Response,
  version: string,
  uri: string,
  anyInteger = false,
): Promise<CallToolResult> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  const text = decodeUtf8(bytes);
  const json =
    text !== undefined && isJsonType(res.headers.get("content-type"))
      ? parseJson(text, undefined, { anyInteger })
      : undefined;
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
  return { content: [binaryItem(bytes, res.headers.get("content-type") ?? "", uri)] };
}

// ADR 0017 section 6 for an HTTP verb (H§http-entries, MCP facet): the server-written {status, location, body},
// never the bare body; a status of 400 or more is a tool error that says the content is the verb's own.
export function httpVerbResult(http: HttpOutcome, output: Uint8Array, uri: string): CallToolResult {
  const location = http.fields.find(([n]) => n.toLowerCase() === "location")?.[1];
  const text = output.length === 0 ? undefined : decodeUtf8(output);
  const json =
    text !== undefined && isJsonType(http.contentType ?? null) ? parseJson(text) : undefined;
  const body = json !== undefined ? json : text;
  const err = http.status >= 400;
  const lead =
    `the verb answered ${http.status}` +
    (location !== undefined ? `; Location: ${location}` : "") +
    (err ? "; its content follows (the verb's own, not a refusal of the server)" : "");
  const content: Item[] = [{ type: "text", text: lead }];
  if (text !== undefined) content.push({ type: "text", text });
  else if (output.length > 0) content.push(binaryItem(output, http.contentType ?? "", uri));
  return {
    content,
    structuredContent: {
      status: http.status,
      ...(location !== undefined ? { location } : {}),
      ...(body !== undefined ? { body } : {}),
    },
    ...(err ? { isError: true } : {}),
    _meta: {
      "restact/http-response": {
        status: http.status,
        ...(location !== undefined ? { location } : {}),
        ...(http.contentType !== undefined ? { contentType: http.contentType } : {}),
      },
    },
  };
}
