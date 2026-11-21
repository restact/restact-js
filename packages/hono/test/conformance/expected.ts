// Data only: the expected reds of restact-conformance --profile core from restactd nightly-20261120 (ADR 0008,
// "Expected reds"), and the features the core advertises, which the binary must find or fail. A bump of
// RESTACT_CONFORMANCE_TAG in ci.yml re-checks both.
export type Expected = { id: string; outcome: "FAIL" | "WARN"; issue: string };

const fail = (issue: string, ...ids: string[]): Expected[] =>
  ids.map((id) => ({ id, outcome: "FAIL", issue }));

export const EXPECTED: Expected[] = [
  // Each wants 201 for a deploy that replaces a verb; the core answers 200, and the draft names no status.
  ...fail("stackumi/restactd#1745", "CORE/RES-05", "OPT/REQUIRES-01", "COMPOSE/EDGE-KIND"),
  // The binary's client stops at Broken pipe instead of reading the early 413.
  ...fail("stackumi/restactd#1746", "OPT/LIM-03"),
  // Checks that ask more than the draft does (restactd#1446 recorded them). DATAPLANE-04 declares through `props`,
  // which the core does not expose.
  ...fail("stackumi/restactd#1446", "OPT/HOOKNAME-01", "OPT/DATAPLANE-04", "DISCOVERY/VARY"),
  ...fail("#17", "CORE/LIM-01"),
  // WARN, a SHOULD the core meets a different way.
  { id: "CORE/LIM-02", outcome: "WARN", issue: "#17" },
  // The probe deploys mem_mb=16; the core refuses a limit below its 24 MiB heap with 501 (ADR 0009) until the runner
  // pin takes restactd#1428's per-call heap cap.
  { id: "CORE/LIM-05", outcome: "WARN", issue: "#17" },
];

// PASS lines of the pinned run: a pass that becomes a SKIP or disappears shows as fewer, so the count moves with the
// list.
export const EXPECTED_PASSES = 83;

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
