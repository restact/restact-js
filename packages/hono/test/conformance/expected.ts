// Data only: the expected reds of restact-conformance from restactd main 35d222806 (ADR 0008, "Expected reds"), and the
// features the core advertises, which the binary must find or fail. A bump of RESTACT_CONFORMANCE_TAG in ci.yml re-checks
// both.
export type Expected = { id: string; outcome: "FAIL" | "WARN"; issue: string };

export const EXPECTED: Expected[] = [
  // WARN, a SHOULD the core meets a different way: a runaway loop meets the 2 s deadline (504 timeout) before the
  // runner's tick cap (429 cpu-budget) at its default; the pool's maxTicks could make 429 come first.
  { id: "CORE/LIM-02", outcome: "WARN", issue: "#17" },
  // The write-scope checks. restactd gates PATCH on bare-path-accessor-dispatch, and SETBYTES, SETBYTESAT and SHARED on
  // the features they use.
  { id: "OPT/WSCOPE-PATCH", outcome: "FAIL", issue: "stackumi/restactd#1941" },
  { id: "OPT/WSCOPE-SETBYTES", outcome: "FAIL", issue: "stackumi/restactd#1943" },
  { id: "OPT/WSCOPE-SETBYTESAT", outcome: "FAIL", issue: "stackumi/restactd#1943" },
  { id: "OPT/WSCOPE-SHARED", outcome: "FAIL", issue: "stackumi/restactd#1943" },
  // The probe verb the other Wasm cells deploy (obj_probe_sdk.wasm) imports `event` and `get-bytes`, which this core
  // does not implement, so it refuses the deploy (403 disallowed-import). Built without those two imports the cells pass.
  ...[
    "ROWS",
    "INSIDE",
    "SAME-ANSWER",
    "SET",
    "SETAT",
    "CREATE",
    "400-SYNTAX",
    "400-EMPTY",
    "400-TOO-MANY",
    "400-ADDRESSABLE",
    "400-ROUTE",
    "NONE",
    "FUNCTION",
    "COMPOSED",
    "ECHO",
  ].map(
    (c): Expected => ({
      id: `OPT/WSCOPE-${c}`,
      outcome: "FAIL",
      issue: "restactd probe fixture (unfiled)",
    }),
  ),
];

// PASS lines of the pinned run: a pass that becomes a SKIP or disappears shows as fewer, so the count moves with the
// list.
export const EXPECTED_PASSES = 110;

// SKIP lines of the pinned run: a check that starts or stops being skipped (a feature newly advertised, a fixture gone)
// moves the count. A pin bump (ADR 0008) updates it in the same PR.
export const EXPECTED_SKIPS = 69;

// The harness runs strict binding (harness.ts), which advertises object-binding and ancestor-creation-guard.
export const REQUIRED_FEATURES: string[] = [
  "ancestor-creation-guard",
  "atomic-conditional",
  "caller-groups",
  "caller-identity",
  "code-management",
  "composition",
  "conditional-requests",
  "data-plane",
  "data-properties",
  "identity-subject-kind",
  "invocation-write-scope",
  "mcp-facet",
  "object-binding",
  "object-cas",
  "object-data-access",
  "object-data-read",
  "object-policy",
  "object-remove",
  "object-self-path",
  "object-set-subject",
  "property-inheritance",
  "put-null-removes",
  "query-input",
  "source-languages",
  "typed-values",
  "verb-object-query",
  "verb-owned-by-caller",
  "verb-reference-deployment",
];

// The second pass (ADR 0008, "The second pass"): the full profile, narrowed to the HTTP Verbs document's `OPT/HTTPV-`
// checks (the MCP facet's `OPT/HTTPV-MCP-*` share the prefix) and its `OPT/WEBHOOK-` checks, against a core with
// `httpVerbs` and `webhooks` on. A bump of RESTACT_CONFORMANCE_TAG re-checks the list.
export const HTTPV_ONLY: string[] = ["OPT/HTTPV-", "OPT/WEBHOOK-"];

// The core refuses a verify_secret without a leading slash (webhookDeploy.ts), and the checks send the mount's path as the
// harness gives it, which cannot start with one: the checks write the key to /v1/<path>/<name>.
export const HTTPV_EXPECTED: Expected[] = ["GITHUB", "STRIPE", "SLACK", "STANDARD", "METHOD"].map(
  (c): Expected => ({
    id: `OPT/WEBHOOK-${c}`,
    outcome: "FAIL",
    issue: "restact-js verify_secret path form (unfiled)",
  }),
);

// PASS lines of the second pass: the `OPT/HTTPV-` checks.
export const HTTPV_PASSES = 21;

// SKIP lines of the second pass: OPT/HTTPV-ABSENT, which only runs against a server without `verb-http-handler`.
export const HTTPV_SKIPS = 1;

// The first pass's features and `verb-http-handler`, so a core that loses it fails the pass instead of skipping.
export const HTTPV_REQUIRED_FEATURES: string[] = [
  ...REQUIRED_FEATURES,
  "verb-http-handler",
  "webhook-verification",
];
