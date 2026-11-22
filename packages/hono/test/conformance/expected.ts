// Data only: the expected reds of restact-conformance --profile core from restactd nightly-20261122 (ADR 0008,
// "Expected reds"), and the features the core advertises, which the binary must find or fail. A bump of
// RESTACT_CONFORMANCE_TAG in ci.yml re-checks both.
export type Expected = { id: string; outcome: "FAIL" | "WARN"; issue: string };

const fail = (issue: string, ...ids: string[]): Expected[] =>
  ids.map((id) => ({ id, outcome: "FAIL", issue }));

export const EXPECTED: Expected[] = [
  // The JavaScript runner reports heap exhaustion as 422 `script-error`, not the 507 `memory-limit` the check wants.
  ...fail("#17", "CORE/LIM-01"),
  // WARN, a SHOULD the core meets a different way.
  { id: "CORE/LIM-02", outcome: "WARN", issue: "#17" },
  // The probe deploys mem_mb=16; the core refuses a limit below 24 with 501 (ADR 0009), and the deploy stays refused
  // until restactd#1428 (the per-call heap cap) is in a runner re-pin; restactd#1239 only makes the later exhaustion 507.
  { id: "CORE/LIM-05", outcome: "WARN", issue: "#17" },
];

// PASS lines of the pinned run: a pass that becomes a SKIP or disappears shows as fewer, so the count moves with the
// list.
export const EXPECTED_PASSES = 89;

// SKIP lines of the pinned run: a check that starts or stops being skipped (a feature newly advertised, a fixture gone)
// moves the count. A pin bump (ADR 0008) updates it in the same PR.
export const EXPECTED_SKIPS = 68;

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

export const HTTPV_EXPECTED: Expected[] = [
  // A status below 400 commits the frame's writes (draft §The commit predicate). This core's HTTP frame refuses a
  // set-at or remove-at to another path, so the check's write to another path never lands (#225, a maintainer decision).
  { id: "OPT/HTTPV-COMMIT", outcome: "FAIL", issue: "stackumi/restact-js#225" },
];

// PASS lines of the second pass: every `OPT/HTTPV-` check but OPT/HTTPV-COMMIT and OPT/HTTPV-ABSENT.
export const HTTPV_PASSES = 20;

// SKIP lines of the second pass: OPT/HTTPV-ABSENT, which only runs against a server without `verb-http-handler`.
export const HTTPV_SKIPS = 1;

// The first pass's features and `verb-http-handler`, so a core that loses it fails the pass instead of skipping.
export const HTTPV_REQUIRED_FEATURES: string[] = [...REQUIRED_FEATURES, "verb-http-handler"];
