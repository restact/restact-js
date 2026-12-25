// Data only: the expected reds of restact-conformance from restactd v0.1.0-rc.1 (ADR 0008, "Expected reds"), and the
// features the core advertises, which the binary must find or fail. A bump of RESTACT_CONFORMANCE_TAG in ci.yml re-checks
// both.
// `detail`, when set, must appear in the FAIL, WARN or SKIP line's reason, so only that cause is expected; any other
// failure of the same check is unexpected.
// An entry whose issue is #761 goes when the pin moves off v0.1.0-rc.1, and before the packages leave 0.0.0 or
// `private`; conformancePinGuard.test.ts fails otherwise.
export type Expected = {
  id: string;
  outcome: "FAIL" | "WARN" | "SKIP";
  issue: string;
  detail?: string;
};

// The pinned suite uploads without `kind`, which the core refuses (#896); restact/restactd#2542 states it, and #761 moves
// the pin to a release with that. Each detail ends where the refusal names `kind`.
const noKind = (id: string, wanted: number): Expected => ({
  id,
  outcome: "FAIL",
  issue: "#761",
  detail: `status 400 (wanted ${wanted}); body={"type":"about:blank","title":"Invalid input","status":400,"restact_code":"invalid-input","detail":"parameter kind is required and must be function or action"`,
});
// These two call the verb that AUTHZ/OWNER-01 could not deploy.
const noVerb = (id: string, wanted: number): Expected => ({
  id,
  outcome: "FAIL",
  issue: "#761",
  detail: `status 404 (wanted ${wanted}); body={"type":"about:blank","title":"Not found","status":404,"restact_code":"not-found","restact_verb":":secret"}`,
});

export const EXPECTED: Expected[] = [
  // WARN, a SHOULD the core meets a different way: a runaway loop meets the 2 s deadline (504 timeout) before the
  // runner's tick cap (429 cpu-budget) at its default; the pool's maxTicks could make 429 come first.
  { id: "CORE/LIM-02", outcome: "WARN", issue: "#17" },
  // Where discovery lists data-properties, the check declares a property with a PUT of the verb's /props and does not
  // ask first whether the server exposes it. The core does not serve /props (#186), so that leg is 404 after the legs
  // on route, verb, grants and one body for every reader have passed. The legs after it, the re-check of that verb and
  // the source-languages leg, never run.
  {
    id: "CORE/META-ENTRY",
    outcome: "FAIL",
    issue: "restact/restactd#2313",
    detail:
      'status 404 (wanted 204); body={"type":"about:blank","title":"Not found","status":404,"restact_code":"not-found","restact_verb":":props/props"}',
  },
  // The check deploys its verb with event=allow, which the core refuses with 400 because it does not implement
  // event (restact/restact#295), so the leading-slash cell never runs. The check is not gated on the event capability.
  {
    id: "OPT/LEADSLASH-VERB",
    outcome: "FAIL",
    issue: "restact/restactd#2282",
    detail: "parameter event is allow, and this server does not implement",
  },
  noKind("OPT/CAP-01", 403),
  noKind("OPT/LIM-03", 413),
  noKind("OPT/VERB-OWNED-02", 201),
  noKind("AUTHZ/OWNER-01", 201),
  noVerb("AUTHZ/ANON-401", 401),
  noVerb("AUTHZ/OTHER-403", 403),
  noKind("AUTHZ/BORN-PRIVATE", 201),
  // AUTHZ/EXEC-STRICT is not listed because it passes, but only by accident: it wants a 400 for a bad `exec` and gets
  // the one for the missing `kind`. It tests nothing until the pin moves (#761), so check it then.
  // packages/core/test/verbPrivateDefault.test.ts covers the rule.
  noKind("AUTHZ/EXEC-PUBLIC", 201),
  noKind("AUTHZ/KEEP-ON-REPLACE", 201),
  noKind("DISCOVERY/FILTERED", 201),
  noKind("DISCOVERY/EXEC-ONLY", 201),
  noKind("DISCOVERY/HIDDEN-INVOKE-403", 201),
];

// PASS lines of the pinned run: a pass that becomes a SKIP or disappears shows as fewer, so the count moves with the
// list.
export const EXPECTED_PASSES = 128;

// SKIP lines of the pinned run: a check that starts or stops being skipped (a feature newly advertised, a fixture gone)
// moves the count. A pin bump (ADR 0008) updates it in the same PR. The strict-binding skips are listed in its
// 2026-12-05 amendment.
export const EXPECTED_SKIPS = 70;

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
// checks (the MCP facet's `OPT/HTTPV-MCP-*` share the prefix), its `OPT/WEBHOOK-` checks and `OBJ/READ-TIER-GET`, against a
// core with `httpVerbs` and `webhooks` on. A bump of RESTACT_CONFORMANCE_TAG re-checks the list.
export const HTTPV_ONLY: string[] = ["OPT/HTTPV-", "OPT/WEBHOOK-", "OBJ/READ-TIER-GET"];

// The pinned binary writes its webhook key with a PUT of `value`, which a secrets mount refuses in favour of `seal`. It
// skips each webhook check and prints the first 160 bytes of the refusal. #761 moves the pin.
const KEY_REFUSED = `the secrets mount refused the key (status 400): {"type":"about:blank","title":"Invalid input","status":400,"restact_code":"invalid-input","detail":"a PUT does not write \\"value\\" here; POST it to the seal ver`;

// The pinned binary calls the MCP tool `invoke_verb`, which the facet does not have, and wants a relative `Location`
// refused, which a server with `verb-relative-location` accepts (#706). #761 moves the pin.
export const HTTPV_EXPECTED: Expected[] = [
  {
    id: "OPT/HTTPV-LOCATION",
    outcome: "FAIL",
    issue: "#761",
    detail: "a relative reference: status 303 (wanted 500)",
  },
  ...["OPT/HTTPV-MCP-RESPONSE", "OPT/HTTPV-MCP-BINARY"].map(
    (id): Expected => ({ id, outcome: "FAIL", issue: "#761", detail: '"message":"Unknown tool"' }),
  ),
  ...["GITHUB", "STRIPE", "SLACK", "STANDARD", "METHOD"].map(
    (c): Expected => ({
      id: `OPT/WEBHOOK-${c}`,
      outcome: "SKIP",
      issue: "#761",
      detail: KEY_REFUSED,
    }),
  ),
];

// PASS lines of the second pass.
export const HTTPV_PASSES = 18;

// SKIP lines of the second pass: the five OPT/WEBHOOK- checks above; OPT/HTTPV-ABSENT, which only runs against a server
// without `verb-http-handler`; and OBJ/READ-TIER-GET, which declares its property through a verb's `/props`, which the
// core does not serve (restact-js#186).
export const HTTPV_SKIPS = 7;

// The first pass's features and those `httpVerbs` and `webhooks` add, so a core that loses one fails the pass instead of
// skipping.
export const HTTPV_REQUIRED_FEATURES: string[] = [
  ...REQUIRED_FEATURES,
  "verb-http-handler",
  "verb-relative-location",
  "webhook-verification",
];

// The third pass (ADR 0039): the full profile narrowed to the accessor checks, against a core with
// `accessors: { implicitBinding: "allow" }`. The harness runs implicit binding, which accessors refuse unless allowed.
// A bump of RESTACT_CONFORMANCE_TAG re-checks the list.
export const ACCESSOR_ONLY: string[] = [
  "OPT/ACCESSOR-",
  "OPT/QINPUT-ACCESSOR-01",
  "OPT/FNCOND-ACCESSOR-01",
  // ADR 0039 with ADR 0038: the write-scope cells that need accessors, and the runs-as cells with accessors on.
  "OPT/WSCOPE-PATCH",
  "OPT/WSCOPE-RUNS-AS-",
];

// No expected reds: every check of the third pass passes.
export const ACCESSOR_EXPECTED: Expected[] = [];

// PASS lines of the third pass: the eight accessor cells, OPT/WSCOPE-PATCH and the three OPT/WSCOPE-RUNS-AS- cells.
export const ACCESSOR_PASSES = 12;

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
