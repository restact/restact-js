// Data only: the expected reds of restact-conformance from restactd v0.1.0-rc.2 (ADR 0008, "Expected reds"), and the
// features the core advertises, which the binary must find or fail. A bump of RESTACT_CONFORMANCE_TAG in ci.yml re-checks
// both.
// `detail`, when set, must appear in the FAIL, WARN or SKIP line's reason, so only that cause is expected; any other
// failure of the same check is unexpected.
export type Expected = {
  id: string;
  outcome: "FAIL" | "WARN" | "SKIP";
  issue: string;
  detail?: string;
};

export const EXPECTED: Expected[] = [
  // WARN, a SHOULD the core meets a different way: a runaway loop meets the 2 s deadline (504 timeout) before the
  // runner's tick cap (429 cpu-budget) at its default; the pool's maxTicks could make 429 come first.
  { id: "CORE/LIM-02", outcome: "WARN", issue: "#17" },
  // Both checks create an object with no policy and want 403 for another caller's deploy. That object is private here,
  // so the Objects draft requires the answer of an absent one, 409. A release with restact/restactd#2707 and
  // restact/restactd#2799 drops the entries.
  {
    id: "OPT/CODE-OVERRIDE-04",
    outcome: "FAIL",
    issue: "restact/restactd#2707",
    detail:
      'the inherited owner must not write it: status 409 (wanted 403); body={"type":"about:blank","title":"object-binding","status":409,"restact_code":"object-binding","detail":"no object exists at /confco-',
  },
  {
    id: "AUTHZ/REDEPLOY-NONGRANTEE-403",
    outcome: "FAIL",
    issue: "restact/restactd#2799",
    detail:
      'status 409 (wanted 403); body={"type":"about:blank","title":"object-binding","status":409,"restact_code":"object-binding","detail":"no object exists at /confrd1; create it first',
  },
];

// PASS lines of the pinned run: a pass that becomes a SKIP or disappears shows as fewer, so the count moves with the
// list.
export const EXPECTED_PASSES = 191;

// SKIP lines of the pinned run: a check that starts or stops being skipped (a feature newly advertised, a fixture gone)
// moves the count. A pin bump (ADR 0008) updates it in the same PR. The strict-binding skips are listed in its
// 2026-12-05 amendment.
export const EXPECTED_SKIPS = 91;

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
  "delete-refuse-cascade",
  "idempotency-key",
  "identity-subject-kind",
  "invocation-write-scope",
  "mcp-facet",
  "object-binding",
  "object-cas",
  "object-data-access",
  "object-data-read",
  "object-delete",
  "object-policy",
  "object-remove",
  "object-self-path",
  "object-set-subject",
  "presentation-verbs",
  "property-inheritance",
  "put-null-removes",
  "query-input",
  "runs-as-owner",
  "source-languages",
  "typed-values",
  "verb-object-query",
  "verb-owned-by-caller",
  "verb-private-default",
  "verb-reference-deployment",
  "verb-schemas",
];

// The second pass (ADR 0008, "The second pass"): the full profile, narrowed to the HTTP Verbs document's `OPT/HTTPV-`
// checks (the MCP facet's `OPT/HTTPV-MCP-*` share the prefix), its `OPT/WEBHOOK-` and guest-contract checks, the
// Presentation draft's `OPT/PRES-`, the secrets mount's `OPT/SECRETS-` and the lines below, against a core with
// `httpVerbs`, `webhooks` and a secrets mount. A bump of RESTACT_CONFORMANCE_TAG re-checks the list.
export const HTTPV_ONLY: string[] = [
  "OPT/HTTPV-",
  "OPT/PRES-",
  "OPT/SECRETS-",
  "OPT/WEBHOOK-",
  // Needs a verb that can trap after it wrote, which the check deploys with http=true.
  "OPT/FAILDETAIL-TRAP",
  // The guest-contract checks of the HTTP Verbs draft; the first pass runs those of the core draft. JOBS-HANDLE also
  // takes the core draft's JOBS-HANDLED.
  "OPT/JSG-ASYNC-HANDLE",
  "OPT/JSG-HANDLE-",
  "OPT/JSG-HTTP-",
  "OPT/JSG-JOBS-HANDLE",
  "OPT/JSG-PLAIN-HANDLE",
  // Checks of the Objects draft, which `--profile core` leaves out: those whose feature the core advertises.
  // ADR 0008 names the ones left out and why.
  "AUTHZ/ANCESTOR-CLAIM",
  "AUTHZ/CAS-NONREADER",
  "AUTHZ/CASCADE-",
  "AUTHZ/FRESHKEY-OTHER-403",
  "AUTHZ/FRESHKEY-WILDCARD-403",
  "AUTHZ/WRITE-AUTHORITY-OWNER-403",
  "OBJ/READ-TIER-GET",
  "OBJ/READ-TIER-IMPLIED",
  "OPT/DATAPLANE-RESERVED-02",
  "OPT/DELETE-REFUSE-CASCADE",
  "OPT/OBJBIND-01",
  "OPT/OBJBIND-CASCADE",
  "OPT/OBJBIND-ELEVATED-DELETE",
  "OPT/OBJBIND-GATE",
  "OPT/OBJBIND-LEADING-WILDCARD",
  "OPT/OBJBIND-TOKEN",
  "OPT/OBJDELETE-",
  "OPT/OBJQUERY-COMMITTED-01",
  "OPT/OBJQUERY-PREFIX-",
  "OPT/OBJREMOVE-",
  "OPT/OBJSHAPE-COMMITTED-01",
  "OPT/OBJWRITE-RESERVED-NAME",
  "OPT/PUTNULL-0",
];

export const HTTPV_EXPECTED: Expected[] = [
  // The check sends a function's input as GET content, a MAY this core refuses; `?input=` is the rule. The function never
  // runs, so the check does not reach the 403 it is about. A fixed checker, once pinned, drops the entry.
  {
    id: "OPT/OBJDELETE-FUNCTION",
    outcome: "FAIL",
    issue: "restact/restactd#2749",
    detail: "a GET or HEAD carries no content; send the input as ?input=",
  },
  // The same cause: the function never runs, so the check stops before its last step, a function's refused removal.
  {
    id: "OPT/OBJREMOVE-01",
    outcome: "FAIL",
    issue: "restact/restactd#2749",
    detail: "a GET or HEAD carries no content; send the input as ?input=",
  },
  // The check takes 204, 400 or 422 for a PUT that replaces an object. This core answers 200 with the stored object.
  {
    id: "OPT/PUTNULL-05",
    outcome: "FAIL",
    issue: "restact/restactd#2785",
    detail: 'must be 204, 400 or 422, got 200: {"a":1}',
  },
  // Both checks create an object with no policy, which is private here, and want 403 for another caller's verb on it. The
  // Objects draft requires the answer of an absent object, 409. A release with restact/restactd#2707 drops the entries.
  {
    id: "AUTHZ/FRESHKEY-OTHER-403",
    outcome: "FAIL",
    issue: "restact/restactd#2707",
    detail:
      'status 409 (wanted 403); body={"type":"about:blank","title":"object-binding","status":409,"restact_code":"object-binding","detail":"no object exists at /fkobj; create it first',
  },
  {
    id: "AUTHZ/FRESHKEY-WILDCARD-403",
    outcome: "FAIL",
    issue: "restact/restactd#2707",
    detail:
      'status 409 (wanted 403); body={"type":"about:blank","title":"object-binding","status":409,"restact_code":"object-binding","detail":"no object exists at /fkroot; create it first',
  },
];

// PASS lines of the second pass.
export const HTTPV_PASSES = 87;

// SKIP lines of the second pass: OPT/HTTPV-ABSENT, which only runs against a server without `verb-http-handler`;
// OPT/PRES-VIEW-01, which deploys `confpres:get` and so runs in the third pass; OPT/SECRETS-SEAL-REGISTRATION, which needs
// schedules or verb subscriptions; OBJ/READ-TIER-GET and AUTHZ/ANCESTOR-CLAIM-VERB-FRAME, which declare a property
// through a verb's `/props`, which the core does not serve (restact-js#186); and AUTHZ/WRITE-AUTHORITY-OWNER-403, which in
// the pinned release writes a `$policy` without `read`, a form the core refuses (#947).
export const HTTPV_SKIPS = 6;

// The first pass's features and those `httpVerbs`, `webhooks` and the mount add: a core that loses one fails the pass and
// does not skip.
export const HTTPV_REQUIRED_FEATURES: string[] = [
  ...REQUIRED_FEATURES,
  "secrets-management",
  "request-api-root",
  "verb-http-handler",
  "verb-http-query",
  "verb-relative-location",
  "webhook-verification",
];

// The third pass (ADR 0039): the full profile narrowed to the accessor checks, against a core with
// `accessors: { implicitBinding: "allow" }`.
// A bump of RESTACT_CONFORMANCE_TAG re-checks the list.
export const ACCESSOR_ONLY: string[] = [
  "OPT/ACCESSOR-",
  "OPT/QINPUT-ACCESSOR-01",
  "OPT/FNCOND-ACCESSOR-01",
  // ADR 0039 with ADR 0038: the write-scope cells that need accessors, and the runs-as cells with accessors on.
  "OPT/WSCOPE-PATCH",
  "OPT/WSCOPE-RUNS-AS-",
  // Its third verb has the reserved name `get`, which this core deploys only with accessors on.
  "OPT/PRES-VIEW-01",
];

// No expected reds: every check of the third pass passes.
export const ACCESSOR_EXPECTED: Expected[] = [];

// PASS lines of the third pass: the nine accessor cells, OPT/WSCOPE-PATCH, the three OPT/WSCOPE-RUNS-AS- cells and
// OPT/PRES-VIEW-01.
export const ACCESSOR_PASSES = 14;

// SKIP lines of the third pass: none, since every cell's feature is advertised.
export const ACCESSOR_SKIPS = 0;

// The first pass's features and the three the accessor option adds, so a core that loses one fails instead of skipping.
export const ACCESSOR_REQUIRED_FEATURES: string[] = [
  ...REQUIRED_FEATURES,
  "active-properties",
  "bare-path-accessor-dispatch",
  "set-list-accessors",
];

// The composition leg (#614): the cells of each pass that compose, run under Deno and Bun over the child-process pool.
// Each runs with the Node run's expectation, read from that pass's pinned table, so a cell that comes out differently
// on those runtimes is a problem. A bump of RESTACT_CONFORMANCE_TAG re-checks the prefixes.
export const COMPOSITION_ONLY = {
  core: [
    "OPT/COMP-",
    "OPT/JS-COMPOSE-DENY",
    "OPT/WSCOPE-COMPOSED",
    "OPT/WSCOPE-RUNS-AS-OTHER-COMPOSED",
    "AUTHZ/JS-COMPOSE-CALLER",
    "COMPOSE/",
  ],
  httpVerbs: ["OPT/HTTPV-COMPOSE"],
  accessors: ["OPT/WSCOPE-RUNS-AS-OTHER-COMPOSED"],
} as const;
