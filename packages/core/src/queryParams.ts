// Which query parameters a request on a verb's route or an object path may carry (core draft, "Query parameters" of
// "Object data (the noun)" and "Verb invocation (the bare verb)"), and the ones an HTTP verb declares with
// `request_query` (H§http-request). Dropping any other name would ignore what the client asked for. A refusal gives the
// name only: a value may be a credential.
import { badParam } from "./problem.ts";

// `_cascade` is left out of both checks: `asksNoCascade` has refused it wherever it has no meaning.
const CASCADE = "_cascade";

// In `request_query`, accepts and drops every parameter not named.
export const ANY_QUERY = "*";

// Whether `request_query` may declare the name: unreserved characters, and none that this server answers itself.
export const isQueryName = (name: string) =>
  /^[A-Za-z0-9._~-]{1,64}$/.test(name) &&
  name !== "input" &&
  name !== "access_token" &&
  !name.startsWith("_");

// What a stored `requestQuery` declares. Another host may have written anything, so an entry a deploy would refuse is
// dropped.
export const storedQuery = (v: unknown): string[] =>
  Array.isArray(v)
    ? [
        ...new Set(
          v.filter(
            (n): n is string => typeof n === "string" && (n === ANY_QUERY || isQueryName(n)),
          ),
        ),
      ]
    : [];

// Form-decoding as URLSearchParams does it, so one entry decodes exactly as a whole parameter would.
export const formDecode = (raw: string) => new URLSearchParams(`x=${raw}`).get("x") as string;

// URLSearchParams turns bytes that are not UTF-8 into U+FFFD, which would deploy a route or text never sent; a
// malformed escape such as %zz is not bytes and stays literal.
const utf8Strict = new TextDecoder("utf-8", { fatal: true });
export function isUtf8Param(raw: string): boolean {
  try {
    for (const run of raw.match(/(?:%[0-9a-fA-F]{2})+/g) ?? []) {
      utf8Strict.decode(Uint8Array.from(run.slice(1).split("%"), (h) => Number.parseInt(h, 16)));
    }
    return true;
  } catch {
    return false;
  }
}

// The query's pairs as still-percent-encoded [key, value] text; a pair with no "=" has an empty value. An empty piece
// is no pair, as for URLSearchParams.
export function rawPairs(url: URL): [string, string][] {
  return url.search
    .slice(1)
    .split("&")
    .filter((pair) => pair !== "")
    .map((pair) => {
      const eq = pair.indexOf("=");
      return eq < 0 ? [pair, ""] : [pair.slice(0, eq), pair.slice(eq + 1)];
    });
}

// The declared parameters the request carries, decoded, in the order sent. `*` names no parameter.
export function declaredPairs(url: URL, declared: readonly string[]): [string, string][] {
  const names = new Set(declared);
  names.delete(ANY_QUERY);
  return names.size === 0 ? [] : [...url.searchParams].filter(([k]) => names.has(k));
}

// As much of a name as a refusal repeats, so a request cannot have a long one echoed.
const shown = (name: string) => [...name].slice(0, 64).join("");
const unknown = (name: string) =>
  badParam(shown(name), `unrecognized query parameter ${shown(name)}`);

// `access_token` and the protocol's own `_` names, of which this server defines none but `_cascade`. Decided from the
// request alone, so it may come before anything stored is read and says nothing of what is at the path.
export function refuseReserved(url: URL): Response | undefined {
  for (const name of url.searchParams.keys()) {
    if (name === "access_token")
      return badParam(
        name,
        "query parameter access_token is refused; send a credential in the Authorization header, never in the URL",
      );
    if (name.startsWith("_") && name !== CASCADE) return unknown(name);
  }
  return undefined;
}

// Any other name. The answer tells that the caller reached the verb or the object, so it is given only once the request
// is authorized. A function takes `input`; an action and the server's own handling of an object take nothing more.
// `declared` is an HTTP verb's `requestQuery`.
export function refuseUnknown(
  url: URL,
  takes: "function" | "action" | "object",
  declared: readonly string[] = [],
): Response | undefined {
  const names = new Set(declared);
  const any = names.delete(ANY_QUERY);
  for (const [key, value] of rawPairs(url)) {
    const name = formDecode(key);
    if (name === CASCADE || (name === "input" && takes === "function")) continue;
    if (name === "input" && takes === "action")
      return badParam(name, "an action's input is the request body, not ?input=");
    // A literal `*` is not in `names`, so declaring `*` does not declare it.
    if (names.has(name)) {
      if (isUtf8Param(value)) continue;
      return badParam(shown(name), `query parameter ${shown(name)} is not valid UTF-8`);
    }
    // `input` stays refused on an object whatever a declaration holds.
    if (!any || name === "input") return unknown(name);
  }
  return undefined;
}
