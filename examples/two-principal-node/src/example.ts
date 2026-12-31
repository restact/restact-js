// Two callers, one verb. Each caller sees only the objects its policies admit, the verb's grants are cut by the
// host's ceiling, and a namespace owner decides which verbs are deployed under its objects.
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { createPool } from "@restact/runner/node";
import { SignJWT } from "jose";

export interface Example {
  core: ReturnType<typeof createCore>;
  /** A bearer token for `sub`, signed with this example's own key. */
  token(sub: string): Promise<string>;
  close(): Promise<void>;
}

export interface Step {
  name: string;
  who: string;
  method: string;
  path: string;
  status: number;
  body: unknown;
}

const BASE = "http://localhost/restact";
const ROOT_VERB = ":mine";

export async function createExample(): Promise<Example> {
  // A fresh key per run, so a token dies with the process.
  const key = crypto.getRandomValues(new Uint8Array(32));
  const runner = createPool({ size: 1 });
  const core = createCore({
    basePath: "/restact",
    runner,
    ...memoryStore(),
    etagKey: crypto.getRandomValues(new Uint8Array(32)),
    principal: bearerProvider({ issuer: "local", audience: "restact", algorithms: ["HS256"], key }),
    // Only "ops" may deploy at root scope, where a verb reaches every object.
    operator: (principal) => principal.sub === "ops",
    // The host's ceiling: no verb may compose, whatever it asks for.
    grants: { compose: "deny" },
  });
  const token = (sub: string) =>
    new SignJWT()
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("local")
      .setAudience("restact")
      .setSubject(sub)
      .setExpirationTime("1h")
      .sign(key);
  return { core, token, close: () => runner.close() };
}

// One request through the core, as `who`; the body is parsed JSON when the answer says it is JSON, else text.
async function send(
  ex: Example,
  name: string,
  who: string,
  method: string,
  path: string,
  opts: { body?: string; type?: string } = {},
): Promise<Step> {
  const headers: Record<string, string> = { authorization: `Bearer ${await ex.token(who)}` };
  if (opts.type) headers["content-type"] = opts.type;
  const url = BASE + path;
  const res = await ex.core.fetch(
    new Request(url, { method, headers, ...(opts.body === undefined ? {} : { body: opts.body }) }),
    {},
    new URL(url).pathname,
  );
  const text = await res.text();
  const json = /json/.test(res.headers.get("content-type") ?? "");
  return { name, who, method, path, status: res.status, body: json ? JSON.parse(text) : text };
}

const note = (owner: string) =>
  JSON.stringify({ text: `${owner}'s note`, $policy: { read: "owner", write: "owner" } });

// Lists the notes the caller may read. The verb runs as the caller, so the object import applies each note's policy.
const LIST_SRC = `function invoke() {
  const page = obj.query({ prefix: "notes/", limit: 100 });
  return JSON.stringify(page.objects.map((o) => o.path));
}`;

const PEEK_SRC = `function invoke() { return JSON.stringify(obj.path()); }`;

export async function walkthrough(ex: Example): Promise<Step[]> {
  const json = "application/json";
  const js = "text/javascript";
  const list = "/act/notes:mine";
  const deploy = (name: string, who: string, verb: string, src: string, query = "") =>
    send(ex, name, who, "POST", `/act/modules?verb=${verb}&kind=function${query}`, {
      body: src,
      type: js,
    });
  const steps: Step[] = [];
  steps.push(
    await send(ex, "alice-seeds", "alice", "PUT", "/act/notes/alice", {
      body: note("alice"),
      type: json,
    }),
  );
  steps.push(
    await send(ex, "bob-seeds", "bob", "PUT", "/act/notes/bob", { body: note("bob"), type: json }),
  );
  steps.push(
    await send(ex, "alice-seeds-shared", "alice", "PUT", "/act/notes/shared", {
      body: JSON.stringify({
        text: "a note anyone may read",
        $policy: { read: "public", write: "owner" },
      }),
      type: json,
    }),
  );
  // Without `exec=public` only ops could run the verb.
  steps.push(await deploy("ops-deploys", "ops", ROOT_VERB, LIST_SRC, "&exec=public"));
  steps.push(await send(ex, "alice-invokes", "alice", "GET", list));
  steps.push(await send(ex, "bob-invokes", "bob", "GET", list));
  steps.push(await send(ex, "grants", "alice", "GET", "/.well-known/restact"));
  steps.push(await deploy("bob-deploys-under-alice", "bob", "notes/alice:peek", PEEK_SRC));
  steps.push(await deploy("bob-deploys-under-shared", "bob", "notes/shared:peek", PEEK_SRC));
  steps.push(await deploy("alice-deploys-own", "alice", "notes/alice:peek", PEEK_SRC));
  steps.push(await deploy("bob-replaces-ops-verb", "bob", ROOT_VERB, PEEK_SRC));
  steps.push(await send(ex, "alice-invokes-again", "alice", "GET", list));
  return steps;
}
