// ADR 0011 sections 4, 5 and 7: the `request` and `response` imports of one frame, the request view the root reads at
// entry, and the answer built from an HTTP verb's outcome. Every value here comes from a verb or a caller, so each
// refusal names a rule or a field name and never repeats a value.

import { type EffectiveGrants, isHttpVerb, verifyGated } from "./grants.ts";
import {
  type Checked,
  checkContentType,
  checkHeader,
  checkLocation,
  checkResponse,
  checkStatus,
  checkTotal,
  isRelative,
  type Kind,
  label,
  VALUE,
} from "./http.ts";
import { admits, parseVerbStored } from "./policy.ts";
import { problem } from "./problem.ts";
import { ANY_QUERY } from "./queryParams.ts";
import type { Settled } from "./settle.ts";
import { RUNS_AS_TOKEN } from "./texts.ts";
import type { Principal, VerbHeader, VerbRecord } from "./types.ts";
import { WASM } from "./verbRecord.ts";
import type { VerbsCtx } from "./verbs.ts";

// The request as a frame sees it: null fields is the synthetic request of a composed or core.invoke frame. `base` is
// the path and query a relative Location resolves against, under the public prefix.
// `query` holds the declared parameters the request carries, and no other.
export type View = {
  method: string;
  fields: ReadonlyMap<string, string> | null;
  query: ReadonlyMap<string, readonly string[]>;
  base: string;
};
export type HttpOutcome = {
  status: number;
  // Canonical name and the value the server will send, in the order set.
  fields: [string, string][];
  contentType: string | undefined;
};

// Throws when the record cannot be read.
export const carriesRunsAs = (h: Pick<VerbHeader, "declarations">) =>
  (h.declarations as Record<string, unknown> | null | undefined)?.runsAs !== undefined;

// Discovery's predicate: a verb is listed to its owner and to whoever may read or execute it. Not listed: an HTTP verb
// without verb-http-handler (H§http-features) and a verify-gated one where webhook-verification is not advertised
// (ADR 0025 section 7).
export const listedTo = (h: VerbHeader, p: Principal, features: readonly string[]) => {
  if (isHttpVerb(h) && !features.includes("verb-http-handler")) return false;
  if (verifyGated(h) && !features.includes("webhook-verification")) return false;
  // A record that carries the opt-in is held where runs-as-owner is not advertised (ADR 0038 section 1).
  if (!features.includes(RUNS_AS_TOKEN) && carriesRunsAs(h)) return false;
  const r = parseVerbStored(h.policy);
  return !!r && (h.owner === p.sub || admits(r.read, p, h.owner) || admits(r.execute, p, h.owner));
};

// Section 5, run once at the root's entry: a declared name the server no longer allows is 501, and a value that is not
// visible ASCII is 400, so the verb never reads "absent" for a field the caller did send. `skip` names fields whose
// values are judged elsewhere: a verify-gated verb's scheme fields are step 4's, and a bad byte there is
// malformed-header (ADR 0032 section 5). They are still declared names, so the ceiling judges them above.
export function entryView(
  ctx: VerbsCtx,
  decl: EffectiveGrants["httpVerb"],
  method: string,
  headers: Headers,
  skip: readonly string[] = [],
): Response | Omit<View, "base" | "query"> {
  const names = decl?.requestHeaders ?? [];
  const fields = new Map<string, string>();
  // Every declared name is judged before any value is read, so a bad value never hides a lowered ceiling.
  for (const n of names) {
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
  for (const n of names) {
    const v = headers.get(n);
    if (v === null) continue;
    // A repeated field arrives combined with `, `; the verb reads the combined value.
    if (!skip.includes(n) && !VALUE.test(v)) {
      return problem(
        400,
        "invalid-input",
        {},
        { detail: `request field ${label(n)} holds a byte outside visible ASCII, space and tab` },
      );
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
  eff: EffectiveGrants,
  view: View,
  record: Map<string, Settled>,
) {
  const decl = eff.httpVerb;
  const kind: Kind = rec.declarations.kind === "function" ? "function" : "action";
  const cx = { kind, grant: decl?.redirects ?? "none", origins: ctx.http?.origins ?? [] };
  const st: {
    status?: number;
    contentType?: string;
    // lowercase name to [canonical name, value sent]; `given` keeps what the verb passed, for the size rule.
    sent: Map<string, [string, string]>;
    given: Map<string, [string, string]>;
    refused?: string;
    trap?: string;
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
  const queryNames = new Set(decl?.requestQuery);
  const queryValues = (name: unknown) => {
    if (!decl) throw trap();
    const k = String(name);
    if (k === ANY_QUERY || !queryNames.has(k)) {
      throw refuseInput("the query parameter is not declared in request_query");
    }
    return view.query.get(k) ?? [];
  };
  // The first refusal is the one reported, whatever the verb does next.
  const refuse = (detail: string) => {
    st.refused ??= detail;
    return { code: "invalid-verb-response", message: detail };
  };
  // A source-only verb holds neither `request` nor `response`: any call ends the invocation (H§http-guest). A plain
  // Error is no refusal: the runner records it as a host failure, which ends the invocation whatever the import's
  // WIT type, so the guest cannot catch it; runVerb answers the recorded trap.
  const trap = () => {
    st.trap ??= "the verb is not an HTTP verb; deploy it with http=true";
    return new Error(st.trap);
  };
  const setter = <T>(f: (d: NonNullable<typeof decl>) => Checked<T>, use: (v: T) => void) => {
    if (!decl) throw trap();
    const r = f(decl);
    if (!r.ok) throw refuse(r.detail);
    use(r.value);
  };
  const imports = {
    request: {
      method() {
        if (!decl) throw trap();
        return view.method;
      },
      // Configuration only, never the request, so no caller can steer the links a verb writes.
      apiRoot() {
        if (!decl) throw trap();
        return `${ctx.publicBase}/act`;
      },
      header(name: unknown) {
        if (!decl) throw trap();
        const k = String(name).toLowerCase();
        if (!decl.requestHeaders.includes(k)) throw notDeclared();
        return view.fields?.get(k);
      },
      query: (name: unknown) => queryValues(name)[0],
      queryAll: (name: unknown) => [...queryValues(name)],
    },
    response: {
      setStatus: (n: unknown) =>
        setter(
          () => checkStatus(kind, cx.grant, n as number, rec.name),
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
                .filter((status) => checkStatus(cx.kind, cx.grant, status, rec.name).ok)
                .map((status) => checkLocation(out, { ...cx, status, base: view.base }));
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
            // A relative Location counts as the verb wrote it, not with the request's path and query it carries.
            const loc = given.get("location");
            const counted = loc && isRelative(loc[1]) ? new Map(sent).set("location", loc) : sent;
            for (const m of [given, counted]) {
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
          (d) => checkContentType(t as string, d.produces),
          (v) => {
            st.contentType = v;
          },
        ),
    },
  };

  // Section 4 step 4: the checks that need the whole response, on a verb's success.
  const outcome = (bodyLength: number): HttpOutcome | { refused: string } => {
    const status = st.status ?? 200;
    const fields = Object.fromEntries([...st.sent].map(([k, [, v]]) => [k, v]));
    // The verb's own value is judged: the resolved one can carry text from the base that a verb may not write.
    const loc = st.given.get("location");
    const why = [
      checkResponse({ status, fields, bodyLength }),
      ...(loc ? [checkLocation(loc[1], { ...cx, status, base: view.base })] : []),
    ].find((c) => !c.ok);
    if (why && !why.ok) return { refused: why.detail };
    return { status, fields: [...st.sent.values()], contentType: st.contentType };
  };
  // Only what the bindings supply: a `none` interface is left to the runner's stand-in, except a script's apiRoot(),
  // which is a trap where the token is not advertised (H§http-features). A component that is `none` imports nothing here.
  const script = rec.lang !== WASM;
  const noApiRoot = {
    apiRoot() {
      st.trap ??= "this server does not offer request.apiRoot()";
      throw new Error(st.trap);
    },
  };
  return {
    imports: {
      ...(eff.request !== "none"
        ? { request: imports.request }
        : script
          ? { request: noApiRoot }
          : {}),
      ...(eff.response === "none" ? {} : { response: imports.response }),
    },
    st,
    outcome,
    isHttp: decl !== undefined,
  };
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
