// Data only: the expected reds of restact-conformance --profile core from restactd nightly-20261125 (ADR 0008,
// "Expected reds"), and the features the core advertises, which the binary must find or fail. A bump of
// RESTACT_CONFORMANCE_TAG in ci.yml re-checks both.
// `detail`, when set, must appear in the FAIL or WARN line's reason, so only that cause is expected; any other
// failure of the same check is unexpected.
export type Expected = { id: string; outcome: "FAIL" | "WARN"; issue: string; detail?: string };

export const EXPECTED: Expected[] = [
  // WARN, a SHOULD the core meets a different way: a runaway loop meets the 2 s deadline (504 timeout) before the
  // runner's tick cap (429 cpu-budget) at its default; the pool's maxTicks could make 429 come first.
  { id: "CORE/LIM-02", outcome: "WARN", issue: "#17" },
];

// PASS lines of the pinned run: a pass that becomes a SKIP or disappears shows as fewer, so the count moves with the
// list.
export const EXPECTED_PASSES = 101;

// SKIP lines of the pinned run: a check that starts or stops being skipped (a feature newly advertised, a fixture gone)
// moves the count. A pin bump (ADR 0008) updates it in the same PR.
export const EXPECTED_SKIPS = 60;

// The harness runs implicit binding (harness.ts), under which discovery does not advertise object-binding or
// ancestor-creation-guard; a strict run (#312) adds them back.
export const REQUIRED_FEATURES: string[] = [
  "atomic-conditional",
  "caller-groups",
  "caller-identity",
  "code-management",
  "composition",
  "conditional-requests",
  "data-plane",
  "data-properties",
  "idempotency-key",
  "identity-subject-kind",
  "invocation-write-scope",
  "mcp-facet",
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
// checks (the MCP facet's `OPT/HTTPV-MCP-*` share the prefix), against a core with `httpVerbs` on. The webhook checks
// of the same document use `OPT/WEBHOOK-` and are not part of it. A bump of RESTACT_CONFORMANCE_TAG re-checks the list.
export const HTTPV_ONLY: string[] = ["OPT/HTTPV-"];

export const HTTPV_EXPECTED: Expected[] = [];

// PASS lines of the second pass: the `OPT/HTTPV-` checks that do not deploy a verb (all of them, under implicit binding).
export const HTTPV_PASSES = 21;

// SKIP lines of the second pass: OPT/HTTPV-ABSENT, which only runs against a server without `verb-http-handler`.
export const HTTPV_SKIPS = 1;

// The first pass's features and `verb-http-handler`, so a core that loses it fails the pass instead of skipping.
export const HTTPV_REQUIRED_FEATURES: string[] = [...REQUIRED_FEATURES, "verb-http-handler"];

// The third pass (ADR 0039): the full profile narrowed to the accessor checks, against a core with
// `accessors: { implicitBinding: "allow" }`. The harness runs implicit binding, which accessors refuse unless allowed.
// A bump of RESTACT_CONFORMANCE_TAG re-checks the list.
export const ACCESSOR_ONLY: string[] = [
  "OPT/ACCESSOR-",
  "OPT/QINPUT-ACCESSOR-01",
  "OPT/FNCOND-ACCESSOR-01",
];

// Both send the function input as GET content, which the core refuses with 400: the draft makes ?input= the rule and
// GET content a MAY (P l.794-805). A restactd conformance bug; the cells leave the list when it is fixed and re-pinned.
// The detail is the core's 400 for GET content, so a regression of the {id} or list path reads as unexpected.
const GET_CONTENT = '"restact_code":"invalid-input","detail":"a GET or HEAD carries no content';
export const ACCESSOR_EXPECTED: Expected[] = [
  { id: "OPT/ACCESSOR-GET", outcome: "FAIL", issue: "stackumi/restactd#1976", detail: GET_CONTENT },
  {
    id: "OPT/ACCESSOR-LIST",
    outcome: "FAIL",
    issue: "stackumi/restactd#1976",
    detail: GET_CONTENT,
  },
];

// PASS lines of the third pass: six of the eight accessor cells of nightly-20261125; the other two are listed above.
export const ACCESSOR_PASSES = 6;

// SKIP lines of the third pass: none, since every cell's feature is advertised.
export const ACCESSOR_SKIPS = 0;

// The first pass's features and the three the accessor option adds, so a core that loses one fails instead of skipping.
export const ACCESSOR_REQUIRED_FEATURES: string[] = [
  ...REQUIRED_FEATURES,
  "active-properties",
  "bare-path-accessor-dispatch",
  "set-list-accessors",
];
