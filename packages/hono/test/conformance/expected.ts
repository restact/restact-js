// Data only: the expected reds of restact-conformance --profile core from restactd nightly-20261114 (ADR 0008,
// "Expected reds"), and the features the core advertises, which the binary must find or fail. A bump of
// RESTACT_CONFORMANCE_TAG in ci.yml re-checks both.
export type Expected = { id: string; outcome: "FAIL" | "WARN"; issue: string };

// restactd#1446 is the cause; #181 bumps the pin past its fix, so it is the issue that clears these.
const R = "#181";
const fail = (issue: string, ...ids: string[]): Expected[] =>
  ids.map((id) => ({ id, outcome: "FAIL", issue }));

export const EXPECTED: Expected[] = [
  // Each wants 201 for a deploy that replaces a verb; the core answers 200, and the draft names no status.
  ...fail("stackumi/restactd#1745", "CORE/RES-05", "OPT/REQUIRES-01"),
  // The binary's client stops at Broken pipe instead of reading the early 413.
  ...fail("stackumi/restactd#1746", "OPT/LIM-03"),
  // Checks that ask more than the draft does.
  ...fail(R, "OPT/COND-02", "OPT/HOOKNAME-01"),
  ...fail("#17", "CORE/LIM-01"),
  ...fail(
    R,
    "OPT/CODE-01",
    "OPT/COND-01",
    "OPT/POL-02",
    // Each re-saves a policy and wants 204 where the core answers 200 with the policy; the draft names no status.
    "AUTHZ/OWNER-FIXED-VERB",
    "DISCOVERY/FILTERED",
    "DISCOVERY/EXEC-ONLY",
    "DISCOVERY/HIDDEN-INVOKE-403",
    "AUTHZ/READERS-COMPOSE",
    "OPT/TYPED-03",
    "OPT/DATAPLANE-04",
    "DISCOVERY/VARY",
  ),
  // These two stay: a SHOULD the core meets a different way, and a behaviour §taxonomy leaves to the server.
  { id: "CORE/LIM-02", outcome: "WARN", issue: "#17" },
  { id: "REC/IDEM-01", outcome: "WARN", issue: R },
];

// PASS lines of the pinned run: a pass that becomes a SKIP or disappears shows as fewer, so the count moves with the
// list.
export const EXPECTED_PASSES = 76;

// SKIP lines of the pinned run: a check that starts or stops being skipped (a feature newly advertised, a fixture gone)
// moves the count. A pin bump (ADR 0008) updates it in the same PR.
export const EXPECTED_SKIPS = 49;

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
