import type { HttpOutcome } from "./frame.ts";
import { framed, sha256Hex } from "./json.ts";
import { essence, legalHeader, MEDIA_TYPE, PRIVATE, tagsOf, weak } from "./objects.ts";
import { problem } from "./problem.ts";
import type { VerbRecord } from "./types.ts";
import { servedType } from "./verbRecord.ts";

export const contentTypeOf = (rec: VerbRecord) => servedType(rec.declarations);

// The draft's example policy (l.2001-2002): no script, no frames from elsewhere, no forms.
const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src http: https:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const SCRIPT_CAPABLE =
  /^(?:text\/(?:html|xml|xsl)|application\/(?:xhtml\+xml|xml)|image\/svg\+xml|multipart\/x-mixed-replace|[^/]+\/.+\+xml)$/;

// Header fields for a body the core serves but a client or verb wrote (draft l.1996-2023). Anything that is not
// exactly one media type fails closed as script-capable.
export function outputHeaders(contentType: string): Record<string, string> {
  // A stored value can predate the deploy check or come from another writer, so an illegal one is never sent.
  const legal = legalHeader(contentType);
  const t = essence(contentType);
  const single = legal && MEDIA_TYPE.test(contentType);
  const attach = !single || (SCRIPT_CAPABLE.test(t) && t !== "text/html");
  return {
    "content-type": legal ? contentType : "application/octet-stream",
    "x-content-type-options": "nosniff",
    "content-security-policy": CSP,
    ...(attach ? { "content-disposition": "attachment" } : {}),
  };
}

// Every problem the core builds on a verb path names the verb, and the property on a property path (draft
// l.1658-1660). A 2xx is the verb's own output, which may be problem+json and is never parsed.
export const verbTag = (r: { name: string; prop?: string }) =>
  r.prop === undefined ? `:${r.name}` : `:${r.name}/${r.prop}`;

// The Responses that are an HTTP verb's own answer. ADR 0011 section 7: it is never Problem Details, so `tagged`
// leaves it alone, whatever its status and body.
const verbOwn = new WeakSet<Response>();

export function markVerbOwn(res: Response): void {
  verbOwn.add(res);
}

export async function tagged(res: Response, tag: string): Promise<Response> {
  if (
    verbOwn.has(res) ||
    res.ok ||
    !res.headers.get("content-type")?.startsWith("application/problem+json")
  )
    return res;
  const body = (await res.json()) as object;
  return new Response(JSON.stringify({ ...body, restact_verb: tag }), res);
}

// A script-capable type is an attachment whatever the verb asked, with the file name it chose.
const sentDisposition = (asked: string, attach: boolean) =>
  attach ? `attachment${asked.slice(asked.search(/;|$/))}` : asked;

// The verb's own fields as a check sees them, in the order set: its values as the server's rules left them, `attachment`
// where the server forces it. `server` is what `outputHeaders` gives for the answer's type.
export function verbHeaders(o: HttpOutcome, server: Record<string, string>) {
  const attach = server["content-disposition"] !== undefined;
  return Object.freeze(
    Object.fromEntries(
      o.fields.map(([n, v]) => {
        const name = n.toLowerCase();
        return [name, name === "content-disposition" ? sentDisposition(v, attach) : v];
      }),
    ),
  );
}

// ADR 0011 section 7: the root's answer to an HTTP verb. The verb's body goes out at every status, with the server's
// hardening after the verb's own fields.
export async function httpAnswer(
  vary: string,
  requestHeaders: Headers,
  rec: VerbRecord,
  o: HttpOutcome,
  body: Uint8Array,
  declaredHeaders: readonly string[],
): Promise<Response> {
  const fn = rec.declarations.kind === "function";
  const h = new Headers(outputHeaders(o.contentType ?? contentTypeOf(rec)));
  const own = new Map(o.fields.map(([n, v]) => [n.toLowerCase(), v]));
  for (const [n, v] of o.fields)
    if (n !== "Cache-Control" && n !== "Content-Disposition") h.set(n, v);
  const disp = own.get("content-disposition");
  if (disp !== undefined) {
    h.set("content-disposition", sentDisposition(disp, h.has("content-disposition")));
  }
  const send = (status: number, headers: Headers) => {
    const res = new Response(status === 204 ? null : new Uint8Array(body), { status, headers });
    markVerbOwn(res);
    return res;
  };
  if (!fn) {
    h.set("cache-control", "no-store");
    return send(o.status, h);
  }
  const seen = new Set<string>();
  h.set(
    "vary",
    [vary, ...declaredHeaders]
      .flatMap((x) => x.split(",").map((t) => t.trim()))
      .filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
      .join(", "),
  );
  const dirs = own.get("cache-control");
  h.set("cache-control", dirs ? `private, no-cache, ${dirs}` : "private, no-cache");
  // Only a 200 carries a tag or meets a precondition; any other status is sent as the verb made it.
  if (o.status !== 200) return send(o.status, h);
  const etag = `W/"${await sha256Hex(
    framed(
      [h.get("content-type"), own.get("content-language"), h.get("content-disposition")],
      body,
    ),
  )}"`;
  const im = requestHeaders.get("if-match");
  // A weak tag never matches strongly, so only `*` passes (RFC 9110 13.1.1).
  if (im !== null && !tagsOf(im)?.includes("*")) {
    const res = problem(412, "precondition-failed", PRIVATE({ vary }));
    res.headers.set("vary", h.get("vary") as string);
    return res;
  }
  h.set("etag", etag);
  const hit = !!tagsOf(requestHeaders.get("if-none-match"))?.some(
    (t) => t === "*" || weak(t) === weak(etag),
  );
  return hit
    ? new Response(null, {
        status: 304,
        headers: {
          etag,
          "cache-control": h.get("cache-control") as string,
          vary: h.get("vary") as string,
        },
      })
    : send(200, h);
}
