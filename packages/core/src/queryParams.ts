// Which query parameters a request on a verb's route or an object path may carry (core draft, "Query parameters" of
// "Object data (the noun)" and "Verb invocation (the bare verb)"). Dropping a name would ignore what the client asked
// for. A refusal gives the name only: a value may be a credential.
import { badParam } from "./problem.ts";

// `_cascade` is left out of both checks: `asksNoCascade` has refused it wherever it has no meaning.
const CASCADE = "_cascade";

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
// is authorized. A function takes `input`; an action and the server's own handling of an object take nothing.
export function refuseUnknown(
  url: URL,
  takes: "function" | "action" | "object",
): Response | undefined {
  for (const name of url.searchParams.keys()) {
    if (name === CASCADE || (name === "input" && takes === "function")) continue;
    return name === "input" && takes === "action"
      ? badParam(name, "an action's input is the request body, not ?input=")
      : unknown(name);
  }
  return undefined;
}
