// Data only: the expected reds of restact-conformance --profile core from restactd nightly-20261121 (ADR 0008,
// "Expected reds"), and the features the core advertises, which the binary must find or fail. A bump of
// RESTACT_CONFORMANCE_TAG in ci.yml re-checks both.
export type Expected = { id: string; outcome: "FAIL" | "WARN"; issue: string };

const fail = (issue: string, ...ids: string[]): Expected[] =>
  ids.map((id) => ({ id, outcome: "FAIL", issue }));

export const EXPECTED: Expected[] = [
  // Wants 201 for a replacing deploy, which the draft names no status for.
  ...fail("stackumi/restactd#1767", "COMPOSE/EDGE-KIND", "OPT/HOOKNAME-01"),
  // Declares through `PUT :verb/props`, which the draft leaves server-defined; the core takes declarations from its
  // configuration.
  ...fail("stackumi/restactd#1767", "OPT/DATAPLANE-04"),
  // The core's discovery 401 carries no `Vary: Authorization`.
  ...fail("#204", "DISCOVERY/VARY"),
  // The JavaScript runner reports heap exhaustion as 422 `script-error`, not the 507 `memory-limit` the check wants.
  ...fail("#17", "CORE/LIM-01"),
  // WARN, a SHOULD the core meets a different way.
  { id: "CORE/LIM-02", outcome: "WARN", issue: "#17" },
  // The probe deploys mem_mb=16; the core refuses a limit below 24 with 501 (ADR 0009), and the 507 `memory-limit`
  // the check wants needs restactd#1239 in a runner re-pin.
  { id: "CORE/LIM-05", outcome: "WARN", issue: "#17" },
];

// PASS lines of the pinned run: a pass that becomes a SKIP or disappears shows as fewer, so the count moves with the
// list.
export const EXPECTED_PASSES = 86;

// SKIP lines of the pinned run: a check that starts or stops being skipped (a feature newly advertised, a fixture gone)
// moves the count. A pin bump (ADR 0008) updates it in the same PR.
export const EXPECTED_SKIPS = 67;

export const REQUIRED_FEATURES: string[] = [
  "atomic-conditional",
  "code-management",
  "composition",
  "conditional-requests",
  "data-plane",
  "data-properties",
  "mcp-facet",
  "object-cas",
  "object-data-access",
  "object-policy",
  "object-remove",
  "object-self-path",
  "property-inheritance",
  "put-null-removes",
  "query-input",
  "source-languages",
  "typed-values",
  "verb-reference-deployment",
];

// The second pass (ADR 0008, "The second pass"): the full profile, narrowed to the HTTP Verbs document's `OPT/HTTPV-`
// checks (the MCP facet's `OPT/HTTPV-MCP-*` share the prefix), against a core with `httpVerbs` on. The webhook checks
// of the same document use `OPT/WEBHOOK-` and are not part of it. A bump of RESTACT_CONFORMANCE_TAG re-checks the list.
export const HTTPV_ONLY: string[] = ["OPT/HTTPV-"];

// restactd's http_probe.wasm imports `rest-act:plugin/event` and `object.set-bytes-at`, which this core implements
// neither of, so a check that deploys it is refused 403 `disallowed-import`; no change to this core turns one green.
const probe = (...ids: string[]) => fail("stackumi/restactd#1759", ...ids);

export const HTTPV_EXPECTED: Expected[] = [
  ...probe(
    "OPT/HTTPV-GUEST-DECL",
    "OPT/HTTPV-SETTER-STICKY",
    "OPT/HTTPV-STATUS-BASELINE",
    "OPT/HTTPV-STATUS-REFUSED",
    "OPT/HTTPV-HEADERS",
    "OPT/HTTPV-LOCATION",
    "OPT/HTTPV-LOCATION-GRANT",
    "OPT/HTTPV-CONTENT-TYPE",
    "OPT/HTTPV-CACHING",
    "OPT/HTTPV-COMMIT",
    "OPT/HTTPV-IDEMPOTENCY",
    "OPT/HTTPV-COMPOSE",
    "OPT/HTTPV-ASYNC",
    "OPT/HTTPV-REQUEST-ACCESS",
    "OPT/HTTPV-REQUEST-FRAMES",
    "OPT/HTTPV-DISCOVERY-VERB",
    "OPT/HTTPV-MCP-RESPONSE",
    "OPT/HTTPV-MCP-BINARY",
  ),
  // Wants 201 for each replacing deploy of the script verb, which the draft names no status for.
  ...fail("stackumi/restactd#1767", "OPT/HTTPV-SCRIPT-NO-HTTP-TRAPS"),
];

// PASS lines of the second pass: OPT/HTTPV-DISCOVERY-SERVICE.
export const HTTPV_PASSES = 1;

// SKIP lines of the second pass: OPT/HTTPV-ABSENT, which only runs against a server without `verb-http-handler`.
export const HTTPV_SKIPS = 1;

// The first pass's features and `verb-http-handler`, so a core that loses it fails the pass instead of skipping.
export const HTTPV_REQUIRED_FEATURES: string[] = [...REQUIRED_FEATURES, "verb-http-handler"];
