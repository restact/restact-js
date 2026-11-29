// Data only: the expected reds of restact-conformance --profile core from restactd nightly-20261125 (ADR 0008,
// "Expected reds"), and the features the core advertises, which the binary must find or fail. A bump of
// RESTACT_CONFORMANCE_TAG in ci.yml re-checks both.
export type Expected = { id: string; outcome: "FAIL" | "WARN"; issue: string };

// Runner gap, not a core defect: these checks deploy a verb without creating its anchor object, so a strict server
// (ADR 0027, the default with authentication) answers 409 object-binding. The restactd issue is not filed yet; replace
// this with its number when it is. AUTHZ/ANON-401 and AUTHZ/OTHER-403 fail because AUTHZ/OWNER-01 never deployed.
const NO_ANCHOR = "restactd: deploying checks create no anchor";

export const EXPECTED: Expected[] = [
  // WARN, a SHOULD the core meets a different way: a runaway loop meets the 2 s deadline (504 timeout) before the
  // runner's tick cap (429 cpu-budget) at its default; the pool's maxTicks could make 429 come first.
  { id: "CORE/LIM-02", outcome: "WARN", issue: "#17" },
  { id: "OPT/DATAPLANE-04", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/JS-COMPOSE-DENY", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/JS-OBJECT-DENY", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/VERB-DESCRIPTION", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/REQUIRES-01", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "CORE/LIM-05", outcome: "WARN", issue: NO_ANCHOR },
  { id: "AUTHZ/OWNER-01", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "AUTHZ/ANON-401", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "AUTHZ/OTHER-403", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "AUTHZ/OWNER-FIXED-VERB", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "AUTHZ/OWNER-CLIENT-SUBJECT", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "DISCOVERY/FILTERED", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "DISCOVERY/EXEC-ONLY", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "DISCOVERY/HIDDEN-INVOKE-403", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "AUTHZ/JS-OTHER-403", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "AUTHZ/JS-COMPOSE-CALLER", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "COMPOSE/EDGE-KIND", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "COMPOSE/CALLS-COMMA", outcome: "FAIL", issue: NO_ANCHOR },
];

// PASS lines of the pinned run: a pass that becomes a SKIP or disappears shows as fewer, so the count moves with the
// list.
export const EXPECTED_PASSES = 76;

// SKIP lines of the pinned run: a check that starts or stops being skipped (a feature newly advertised, a fixture gone)
// moves the count. A pin bump (ADR 0008) updates it in the same PR.
export const EXPECTED_SKIPS = 67;

export const REQUIRED_FEATURES: string[] = [
  "ancestor-creation-guard",
  "atomic-conditional",
  "code-management",
  "composition",
  "conditional-requests",
  "data-plane",
  "data-properties",
  "mcp-facet",
  "object-binding",
  "object-cas",
  "object-data-access",
  "object-data-read",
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

export const HTTPV_EXPECTED: Expected[] = [
  { id: "OPT/HTTPV-SETTER-STICKY", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-SCRIPT-NO-HTTP-TRAPS", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-DEPLOY-PARAMS", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-STATUS-BASELINE", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-STATUS-REFUSED", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-HEADERS", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-LOCATION", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-LOCATION-GRANT", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-CONTENT-TYPE", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-CACHING", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-COMMIT", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-IDEMPOTENCY", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-COMPOSE", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-ASYNC", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-REQUEST-ACCESS", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-REQUEST-FRAMES", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-DISCOVERY-VERB", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-MCP-RESPONSE", outcome: "FAIL", issue: NO_ANCHOR },
  { id: "OPT/HTTPV-MCP-BINARY", outcome: "FAIL", issue: NO_ANCHOR },
];

// PASS lines of the second pass: the `OPT/HTTPV-` checks that do not deploy a verb (the others are in HTTPV_EXPECTED).
export const HTTPV_PASSES = 2;

// SKIP lines of the second pass: OPT/HTTPV-ABSENT, which only runs against a server without `verb-http-handler`.
export const HTTPV_SKIPS = 1;

// The first pass's features and `verb-http-handler`, so a core that loses it fails the pass instead of skipping.
export const HTTPV_REQUIRED_FEATURES: string[] = [...REQUIRED_FEATURES, "verb-http-handler"];
