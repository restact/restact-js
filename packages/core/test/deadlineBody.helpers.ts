// The seven places a request body is read (#240): one case each, so the status-agnostic and the 408 files share them.

import type { TestContext } from "node:test";
import { composeStub, prog } from "./compose.helpers.ts";
import { deployed, streamRequest, type Trickle, trickleBody } from "./deadline.helpers.ts";
import { BASE } from "./helpers.ts";

type Setup = Awaited<ReturnType<typeof deployed>>;
export type BodyCase = {
  name: string;
  setup: (t: TestContext) => Promise<Setup>;
  // The request, and the target the adapter would hand the core (null for /mcp).
  send: (s: Setup, body: Trickle) => Promise<Response>;
};

const at = (method: string, path: string, type: string) => (s: Setup, b: Trickle) =>
  s.r.core.fetch(
    streamRequest(method, `${BASE}${path}`, b.body, { "content-type": type }),
    {},
    `${BASE}${path}`,
  );

export const BODY_CASES: BodyCase[] = [
  {
    name: "a verb POST",
    setup: (t) => deployed(t),
    send: at("POST", "/act/k:v", "text/plain"),
  },
  {
    name: "an HTTP verb POST",
    setup: (t) =>
      deployed(t, {
        over: { runner: Object.assign(composeStub(), { httpFrames: true }), httpVerbs: {} },
        query: "http=true",
        src: prog(["out", "x"]),
      }),
    send: at("POST", "/act/k:v", "text/plain"),
  },
  {
    name: "an object PUT",
    setup: (t) => deployed(t),
    send: at("PUT", "/act/pets/fido", "application/json"),
  },
  {
    name: "a module deploy",
    setup: (t) => deployed(t),
    send: at("POST", "/act/modules?verb=n%3Av&kind=action", "text/javascript"),
  },
  {
    name: "a code property PUT",
    setup: (t) => deployed(t),
    send: at("PUT", "/act/k:v/code", "text/javascript"),
  },
  {
    name: "another property PUT",
    setup: (t) => deployed(t),
    send: at("PUT", "/act/k:v/policy", "application/json"),
  },
  {
    name: "an MCP POST",
    setup: (t) => deployed(t, { over: { mcp: true } }),
    send: (s, b) =>
      s.r.core.fetch(
        streamRequest("POST", `${BASE}/mcp`, b.body, { "content-type": "application/json" }),
        {},
        null,
      ),
  },
];

export const WRITES = ["put", "putObject", "delete", "deleteObject"];
export { trickleBody };
