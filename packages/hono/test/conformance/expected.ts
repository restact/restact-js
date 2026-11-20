// Data only: the expected reds of restact-conformance --profile core from restactd nightly-20261114 (ADR 0008,
// "Expected reds"), and the features the core advertises, which the binary must find or fail. A bump of
// RESTACT_CONFORMANCE_TAG in ci.yml re-checks both.
export type Expected = { id: string; outcome: "FAIL" | "WARN"; issue: string };

const R = "stackumi/restactd#1446";
const fail = (issue: string, ...ids: string[]): Expected[] =>
  ids.map((id) => ({ id, outcome: "FAIL", issue }));

export const EXPECTED: Expected[] = [
  // Each uploads a wasm fixture, which the core answers 501.
  ...fail(
    "#27",
    "CORE/METH-05",
    "CORE/RES-05",
    "OPT/CAP-01",
    "OPT/LIM-03",
    "OPT/REQUIRES-01",
    "OPT/VERB-DESCRIPTION",
    "AUTHZ/OWNER-01",
    "AUTHZ/REDEPLOY-NONGRANTEE-403",
    "AUTHZ/OWNER-FIXED-VERB",
    "AUTHZ/OWNER-CLIENT-SUBJECT",
    "DISCOVERY/FILTERED",
    "DISCOVERY/EXEC-ONLY",
    "DISCOVERY/HIDDEN-INVOKE-403",
    // They call conf:secret, which AUTHZ/OWNER-01 deploys as wasm.
    "AUTHZ/ANON-401",
    "AUTHZ/OTHER-403",
  ),
  // Wasm upload, then a check that asks more than the draft does. Clears with #27 and the restactd issue.
  ...fail(R, "OPT/COND-02", "OPT/HOOKNAME-01"),
  ...fail("#17", "CORE/LIM-01"),
  ...fail(
    R,
    "OPT/CODE-01",
    "OPT/COND-01",
    "OPT/POL-02",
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
export const EXPECTED_PASSES = 67;

// SKIP lines of the pinned run: a check that starts or stops being skipped (a feature newly advertised, a fixture gone)
// moves the count. A pin bump (ADR 0008) updates it in the same PR.
export const EXPECTED_SKIPS = 50;

export const REQUIRED_FEATURES: string[] = [
  "atomic-conditional",
  "code-management",
  "composition",
  "conditional-requests",
  "data-plane",
  "data-properties",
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
