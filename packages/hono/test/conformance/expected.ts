// Data only: the expected reds of restact-conformance --profile core from restactd nightly-20261120 (ADR 0008,
// "Expected reds"), and the features the core advertises, which the binary must find or fail. A bump of
// RESTACT_CONFORMANCE_TAG in ci.yml re-checks both.
export type Expected = { id: string; outcome: "FAIL" | "WARN"; issue: string };

const fail = (issue: string, ...ids: string[]): Expected[] =>
  ids.map((id) => ({ id, outcome: "FAIL", issue }));

export const EXPECTED: Expected[] = [
  // Each wants 201 for a deploy that replaces a verb; the core answers 200, and the draft names no status.
  ...fail("stackumi/restactd#1745", "CORE/RES-05", "OPT/REQUIRES-01"),
  // Wants 201 for a replacing deploy, which the draft names no status for.
  ...fail("stackumi/restactd#1767", "COMPOSE/EDGE-KIND", "OPT/HOOKNAME-01"),
  // Declares through `PUT :verb/props`, which the draft leaves server-defined; the core takes declarations from its
  // configuration.
  ...fail("stackumi/restactd#1767", "OPT/DATAPLANE-04"),
  // The core's discovery 401 carries no `Vary: Authorization`.
  ...fail("#204", "DISCOVERY/VARY"),
  // The binary's client stops at Broken pipe instead of reading the early 413.
  ...fail("stackumi/restactd#1746", "OPT/LIM-03"),
  ...fail("#17", "CORE/LIM-01"),
  // WARN, a SHOULD the core meets a different way.
  { id: "CORE/LIM-02", outcome: "WARN", issue: "#17" },
  // The probe deploys mem_mb=16; the core refuses a limit below 24 with 501 (ADR 0009), and the 507 `memory-limit`
  // the check wants needs restactd#1239 in a runner re-pin.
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
