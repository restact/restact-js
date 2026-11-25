// Data only: the expected reds of restact-conformance --profile core from restactd nightly-20261122 against the nightly-20261123 runner (ADR 0008,
// "Expected reds"), and the features the core advertises, which the binary must find or fail. A bump of
// RESTACT_CONFORMANCE_TAG in ci.yml re-checks both.
export type Expected = { id: string; outcome: "FAIL" | "WARN"; issue: string };

const fail = (issue: string, ...ids: string[]): Expected[] =>
  ids.map((id) => ({ id, outcome: "FAIL", issue }));

export const EXPECTED: Expected[] = [
  // WARN, a SHOULD the core meets a different way: a runaway loop meets the 2 s deadline (504 timeout) before the
  // runner's tick cap (429 cpu-budget) at its default; the pool's maxTicks could make 429 come first.
  { id: "CORE/LIM-02", outcome: "WARN", issue: "#17" },
  // The probe deploys mem_mb=16; the core refuses a limit below 24 with 501 (ADR 0009) although the pinned runner now
  // takes a per-call heap cap (heapBytes). The core still needs to honour a lower mem_mb: open question on #17.
  { id: "CORE/LIM-05", outcome: "WARN", issue: "#17" },
];

// PASS lines of the pinned run: a pass that becomes a SKIP or disappears shows as fewer, so the count moves with the
// list.
export const EXPECTED_PASSES = 90;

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

export const HTTPV_EXPECTED: Expected[] = [];

// PASS lines of the second pass: every `OPT/HTTPV-` check but OPT/HTTPV-ABSENT.
export const HTTPV_PASSES = 21;

// SKIP lines of the second pass: OPT/HTTPV-ABSENT, which only runs against a server without `verb-http-handler`.
export const HTTPV_SKIPS = 1;

// The first pass's features and `verb-http-handler`, so a core that loses it fails the pass instead of skipping.
export const HTTPV_REQUIRED_FEATURES: string[] = [...REQUIRED_FEATURES, "verb-http-handler"];
