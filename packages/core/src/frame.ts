// ADR 0011 sections 4, 5 and 7: the `request` and `response` imports of one frame, the request view the root reads at
// entry, and the answer built from an HTTP verb's outcome. Every value here comes from a verb or a caller, so each
// refusal names a rule or a field name and never repeats a value.

import {
  type Checked,
  checkContentType,
  checkHeader,
  checkLocation,
  checkResponse,
  checkStatus,
  checkTotal,
  GRANTS,
  type Grant,
  type Kind,
  label,
  VALUE,
} from "./http.ts";
import { admits, parseVerbStored } from "./policy.ts";
import { problem } from "./problem.ts";
import type { Settled } from "./settle.ts";
import type { Principal, VerbHeader, VerbRecord } from "./types.ts";
import type { VerbsCtx } from "./verbs.ts";

// The request as a frame sees it: null fields is the synthetic request of a composed or core.invoke frame.
export type View = { method: string; fields: ReadonlyMap<string, string> | null };
export type HttpOutcome = {
  status: number;
  // Canonical name and the value the server will send, in the order set.
  fields: [string, string][];
  contentType: string | undefined;
};

// RFC 9110 and 9111 list fields (ADR 0011 section 5); every other field is a single value.
const LISTS = new Set([
  "accept",
  "accept-charset",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-encoding",
  "content-language",
  "if-match",
  "if-none-match",
  "pragma",
  "trailer",
  "vary",
  "via",
]);

// Whether a stored record is an HTTP verb: the one test every path shares, so a stored `null` takes one path.
export const isHttpVerb = (rec: Pick<VerbRecord, "declarations">) => httpDecl(rec) !== undefined;

// Whether the compose grant is withheld. Any stored `grants.compose` withholds it, and so does a `grants` that is no
// object, which only a record written around the deploy holds; an object without `compose` grants it. The invoke
// check and the discovery listing both read this, so neither can disagree.
export const composeWithheld = (rec: Pick<VerbRecord, "declarations">) => {
  const g = rec.declarations.grants;
  if (g === undefined) return false;
  return (
    typeof g !== "object" ||
    g === null ||
    Array.isArray(g) ||
    (g as { compose?: unknown }).compose !== undefined
  );
};

// Whether the object grant is withheld: any stored `grants.object` withholds it, and so does a `grants` that is no
// object. One rule for the `object` import and for `shape`.
export const objectWithheld = (rec: Pick<VerbRecord, "declarations">) => {
  const g = rec.declarations.grants;
  if (g === undefined) return false;
  return (
    typeof g !== "object" ||
    g === null ||
    Array.isArray(g) ||
    (g as { object?: unknown }).object !== undefined
  );
};

// Discovery's predicate: a verb is listed to its owner and to whoever may read or execute it.
export const listedTo = (h: VerbHeader, p: Principal, features: readonly string[]) => {
  // An HTTP verb is not listed where the token is not advertised (H§http-features).
  if (isHttpVerb(h) && !features.includes("verb-http-handler")) return false;
  const r = parseVerbStored(h.policy);
  return !!r && (h.owner === p.sub || admits(r.read, p, h.owner) || admits(r.execute, p, h.owner));
};

// The stored `httpVerb` declaration, read defensively: a record from another host may hold anything.
export function httpDecl(rec: Pick<VerbRecord, "declarations">) {
  const h = rec.declarations.httpVerb as
    | { requestHeaders?: unknown; produces?: unknown; redirects?: unknown }
    | undefined;
  if (h === undefined || h === null) return undefined;
  // Any other value marks an HTTP verb, so a core without the token holds it; a malformed one declares nothing.
  const o: typeof h = typeof h === "object" && !Array.isArray(h) ? h : {};
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
  return {
    names: strs(o.requestHeaders).map((n: string) => n.toLowerCase()),
    produces: strs(o.produces) as string[],
    // An unknown grant is no grant.
    grant: ((GRANTS as readonly string[]).includes(o.redirects as string)
      ? o.redirects
      : "none") as Grant,
  };
}

// Section 5, run once at the root's entry: a declared name the server no longer allows is 501, and a value that is not
// one visible-ASCII single value is 400, so the verb never reads "absent" for a field the caller did send.
export function entryView(
  ctx: VerbsCtx,
  rec: VerbRecord,
  method: string,
  headers: Headers,
): Response | View {
  const decl = httpDecl(rec);
  const fields = new Map<string, string>();
  // Every declared name is judged before any value is read, so a bad value never hides a lowered ceiling.
  for (const n of decl?.names ?? []) {
    if (!ctx.http?.ceiling.includes(n)) {
      // A deny name leaves no trace of which rule applied (H§http-request l.409).
      return problem(
        501,
        "unsupported-feature",
        {},
        {
          detail: ctx.http?.denied.has(n)
            ? "the verb declares a request field this server never lets a verb read"
            : `request field ${label(n)} is no longer in httpVerbs.requestHeaders`,
        },
      );
    }
  }
  for (const n of decl?.names ?? []) {
    const v = headers.get(n);
    if (v === null) continue;
    const why = !VALUE.test(v)
      ? "holds a byte outside visible ASCII, space and tab"
      : !LISTS.has(n) && v.includes(", ")
        ? "is not a list field and was sent more than once"
        : undefined;
    if (why) {
      return problem(400, "invalid-input", {}, { detail: `request field ${label(n)} ${why}` });
    }
    fields.set(n, v);
  }
  return { method, fields };
}

// The import objects of one frame and the response state they fill. A thrown `{ code, message }` is how an import
// refuses; the runner marks the pair it hands to the verb as minted.
export function httpFrame(
  ctx: VerbsCtx,
  rec: VerbRecord,
  view: View,
  record: Map<string, Settled>,
) {
  const decl = httpDecl(rec);
  const on = ctx.http !== undefined;
  const kind: Kind = rec.declarations.kind === "function" ? "function" : "action";
  const cx = { kind, grant: decl?.grant ?? "none", origins: ctx.http?.origins ?? [] };
  const st: {
    status?: number;
    contentType?: string;
    // lowercase name to [canonical name, value sent]; `given` keeps what the verb passed, for the size rule.
    sent: Map<string, [string, string]>;
    given: Map<string, [string, string]>;
    refused?: string;
  } = { sent: new Map(), given: new Map() };
  // A refused capability call raises its refusal's code in the tree (protocol §errors): the pair is recorded as the
  // frame's answer, read only if it is the verb's final outcome, so a verb that catches it carries on.
  const refuseInput = (message: string) => {
    record.set(JSON.stringify(["invalid-input", message]), {
      status: 422,
      code: "invalid-input",
      detail: message,
    });
    return { code: "invalid-input", message };
  };
  const notDeclared = () => refuseInput("the field is not declared in request_headers");
  const unsupported = () => ({
    code: "unsupported-feature",
    message: "verb-http-handler is not advertised here",
  });
  // The first refusal is the one reported, whatever the verb does next.
  const refuse = (detail: string) => {
    st.refused ??= detail;
    return { code: "invalid-verb-response", message: detail };
  };
  const setter = <T>(f: () => Checked<T>, use: (v: T) => void) => {
    if (!on) throw unsupported();
    if (!decl) throw refuse("the verb is not an HTTP verb; deploy it with http=true");
    const r = f();
    if (!r.ok) throw refuse(r.detail);
    use(r.value);
  };
  const imports = {
    request: {
      // A verb that is not an HTTP verb is refused as if the runner had not imported request (protocol §languages).
      method() {
        if (!on) throw unsupported();
        if (!decl) throw refuseInput("the verb is not an HTTP verb; deploy it with http=true");
        return view.method;
      },
      header(name: unknown) {
        if (!on) throw unsupported();
        const k = String(name).toLowerCase();
        if (!decl?.names.includes(k)) throw notDeclared();
        return view.fields?.get(k);
      },
    },
    response: {
      setStatus: (n: unknown) =>
        setter(
          () => checkStatus(kind, cx.grant, n as number),
          (v) => {
            st.status = v;
          },
        ),
      setHeader: (name: unknown, value: unknown) =>
        setter(
          () => {
            const r = checkHeader(cx, name as string, value as string);
            if (!r.ok) return r;
            let out = r.value.value;
            if (r.value.name === "Location") {
              // The status may still change, so the setter judges the value against each status this verb's kind and
              // grant can send with one; the return check pairs it with the final status.
              const tries = [201, 302, 303]
                .filter((status) => checkStatus(cx.kind, cx.grant, status).ok)
                .map((status) => checkLocation(out, { ...cx, status }));
              const good = tries.find((t) => t.ok);
              if (!good?.ok) {
                return (tries[0] ?? {
                  ok: false,
                  detail: "Location: this verb can send no status that carries it",
                }) as Checked<never>;
              }
              out = good.value;
            }
            const key = r.value.name.toLowerCase();
            const given = new Map(st.given).set(key, [r.value.name, value as string]);
            const sent = new Map(st.sent).set(key, [r.value.name, out]);
            for (const m of [given, sent]) {
              const total = checkTotal([...m.values()]);
              if (!total.ok) return total;
            }
            return { ok: true as const, value: { given, sent } };
          },
          ({ given, sent }) => {
            st.given = given;
            st.sent = sent;
          },
        ),
      setContentType: (t: unknown) =>
        setter(
          () => checkContentType(t as string, decl?.produces ?? []),
          (v) => {
            st.contentType = v;
          },
        ),
    },
  };

  // Section 4 step 4: the checks that need the whole response, on a verb's success.
  const outcome = (bodyLength: number): HttpOutcome | Response => {
    const status = st.status ?? 200;
    const fields = Object.fromEntries([...st.sent].map(([k, [, v]]) => [k, v]));
    const loc = st.sent.get("location");
    const why = [
      checkResponse({ status, fields, bodyLength }),
      ...(loc ? [checkLocation(loc[1], { ...cx, status })] : []),
    ].find((c) => !c.ok);
    if (why && !why.ok) return problem(500, "invalid-verb-response", {}, { detail: why.detail });
    return { status, fields: [...st.sent.values()], contentType: st.contentType };
  };
  return { imports, st, outcome, isHttp: decl !== undefined };
}

// ADR 0011 section 9: the code a verb's own 4xx or 5xx hands a parent or core.invoke, and the status the frame's record
// holds for it.
const ANSWERED: Record<number, { status: number; code: string }> = {
  403: { status: 403, code: "forbidden" },
  404: { status: 404, code: "not-found" },
  410: { status: 404, code: "not-found" },
  409: { status: 409, code: "conflict" },
};
export const answered = (status: number) =>
  ANSWERED[status] ?? { status: 422, code: "invalid-input" };
