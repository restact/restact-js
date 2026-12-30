// Tests for the conformance harness, ADR 0008 amendment 2026-11-12, "Tests for the harness" (items 1-17).
// None needs the restactd binary or the network; the server tests run the real pool on 127.0.0.1:0.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { bearerProvider } from "../../core/src/bearer.ts";
import {
  ACCESSOR_EXPECTED,
  ACCESSOR_ONLY,
  ACCESSOR_PASSES,
  ACCESSOR_REQUIRED_FEATURES,
  ACCESSOR_SKIPS,
  EXPECTED,
  type Expected,
  HTTPV_EXPECTED,
  HTTPV_ONLY,
  HTTPV_PASSES,
  HTTPV_REQUIRED_FEATURES,
  HTTPV_SKIPS,
  REQUIRED_FEATURES,
} from "./conformance/expected.ts";
import {
  AUDIENCE,
  anchorOfPort,
  binaryEnv,
  checkInputs,
  deployPorts,
  ISSUER,
  judge,
  mintTokens,
  newSecret,
  PORTS,
  parseOutput,
  resolveInputs,
  sameCells,
  startServer,
  type Tokens,
} from "./conformance/harness.ts";
import { problemCode } from "./harness.ts";

const here = new URL(".", import.meta.url).pathname;
const pinned = readFileSync(`${here}conformance/pinned-run.txt`, "utf8");
const pinnedHttp = readFileSync(`${here}conformance/pinned-run-http-verbs.txt`, "utf8");
// The third pass's table as the binary printed it against the core: fourteen PASS.
const pinnedAccessors = readFileSync(`${here}conformance/pinned-run-accessors.txt`, "utf8");
const ok = { code: 1, signal: null } as const;
// The exit of a run with no FAIL line, as the third pinned run is.
const pass = { code: 0, signal: null } as const;

const FEATURES = [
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

// A table in the binary's shape, so a test states only the lines it cares about.
const line = (outcome: string, id: string, why = "core §X") => `  ${outcome} ${id}  ${why} [0 ms]`;
const table = (lines: string[], summary?: string) =>
  `target: http://x\nadvertised features: a, b\n\n${lines.join("\n")}\n\n${summary ?? ""}\n`;
const exp = (id: string, outcome: "FAIL" | "WARN" = "FAIL") => ({ id, outcome, issue: "#1" });
const run = (
  text: string,
  exit: { code: number | null; signal: NodeJS.Signals | null },
  e: Expected[] = [],
) => {
  const p = parseOutput(text);
  const n = (o: string) => p.results.filter((r) => r.outcome === o).length;
  return judge(p, exit, e, n("PASS"), n("SKIP"));
};

const b64 = (b: Uint8Array | string) =>
  Buffer.from(b as Uint8Array)
    .toString("base64url")
    .replace(/=+$/, "");
const payload = (jwt: string) =>
  JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()) as Record<
    string,
    unknown
  >;
// Signs HS256 here, not through the harness, so a test can forge claims the harness never mints.
async function sign(claims: Record<string, unknown>, secret: Uint8Array) {
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify(claims));
  const key = await crypto.subtle.importKey(
    "raw",
    secret as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64(new Uint8Array(sig))}`;
}

describe("parsing and the judge (ADR 0008 amendment, test list 1-8)", () => {
  test("1: the pinned binary's output parses to every result line, ids of any length", () => {
    const p = parseOutput(pinned);
    assert.equal(p.results.length, 285);
    assert.equal(new Set(p.results.map((r) => r.id)).size, 285);
    const by = new Map(p.results.map((r) => [r.id, r]));
    assert.equal(by.get("CORE/BASE-01")?.outcome, "PASS");
    assert.equal(by.get("CORE/METH-05")?.outcome, "PASS");
    assert.equal(by.get("CORE/LIM-01")?.outcome, "PASS");
    // Passes under strict binding too: the harness creates the anchors its port deploys hang from.
    assert.equal(by.get("CORE/LIM-05")?.outcome, "PASS");
    assert.equal(by.get("CORE/LIM-02")?.outcome, "WARN");
    assert.equal(by.get("AUTHZ/ROOT-SCOPE-DEFINE-403")?.outcome, "PASS");
    assert.equal(by.get("AUTHZ/ROOT-SCOPE-REPLACE-403")?.outcome, "PASS");
    assert.equal(by.get("IDENT/INVOKER-PY")?.outcome, "SKIP");
    // The core advertises idempotency-key and honors Idempotency-Key, so the check runs.
    assert.equal(by.get("REC/IDEM-01")?.outcome, "PASS");
    // ADR 0028 slice 5: the core runs with identity configured, so the pairwise checks run. The two invoker checks
    // skip on identity-invoker, which this core does not advertise.
    for (const id of [
      "IDENT/SUBJECT-KIND",
      "IDENT/PAIRWISE",
      "IDENT/CLAIM-SUB",
      "IDENT/GROUPS",
      "IDENT/REQUIRES-REAL",
    ]) {
      assert.equal(by.get(id)?.outcome, "PASS", id);
    }
    for (const id of ["IDENT/INVOKER", "IDENT/INVOKER-PAIRWISE"]) {
      assert.equal(by.get(id)?.outcome, "SKIP", id);
      assert.match(by.get(id)?.reason ?? "", /identity-invoker/);
    }
    assert.match(by.get("ACL/PROP-MATCHER")?.reason ?? "", /prop-matchers/);
    assert.deepEqual(p.summary, { passed: 193, failed: 0, warned: 1, skipped: 91 });
    // The core advertises verb-schemas, so both checks run (ADR 0041).
    for (const id of ["OPT/VERB-SCHEMAS-01", "OPT/VERB-SCHEMAS-02"]) {
      assert.equal(by.get(id)?.outcome, "PASS", id);
    }
    // The guest contract for a JavaScript verb: every check of the core draft runs and passes.
    const guest = p.results.filter((r) => r.id.startsWith("OPT/JSG-"));
    assert.ok(guest.length > 0);
    assert.deepEqual(
      guest.filter((r) => r.outcome !== "PASS"),
      [],
    );
    // target:, features and the slowest-checks block are not results.
    assert.ok(![...by.keys()].some((id) => /^(target:|advertised|\d+)$/.test(id)));
  });

  test("1: the listed reds are exactly the pinned run's FAIL and WARN lines", () => {
    assert.deepEqual(judge(parseOutput(pinned), pass, EXPECTED), []);
  });

  test("2: the binary's ANSI colour codes are stripped before a line is parsed", () => {
    const text = table([`\x1b[32m${line("PASS", "A/1")}\x1b[0m`]);
    assert.deepEqual(
      parseOutput(text).results.map((r) => [r.id, r.outcome]),
      [["A/1", "PASS"]],
    );
  });

  test("2: a missing summary is an error", () => {
    assert.ok(run(table([line("PASS", "A/1")]), { code: 0, signal: null }).length > 0);
  });

  // One line of each outcome, so a summary that is off in any single count differs from the lines.
  for (const [i, bad] of [
    "2 passed, 1 failed, 1 warned, 1 skipped",
    "1 passed, 2 failed, 1 warned, 1 skipped",
    "1 passed, 1 failed, 2 warned, 1 skipped",
    "1 passed, 1 failed, 1 warned, 2 skipped",
  ].entries()) {
    test(`2: a summary whose ${["passed", "failed", "warned", "skipped"][i]} count differs from the lines is an error`, () => {
      const lines = [
        line("PASS", "A/1"),
        line("FAIL", "A/2"),
        line("WARN", "A/3"),
        line("SKIP", "A/4"),
      ];
      const e = [exp("A/2"), exp("A/3", "WARN")];
      const exit = { code: 1, signal: null };
      assert.deepEqual(run(table(lines, "1 passed, 1 failed, 1 warned, 1 skipped"), exit, e), []);
      assert.match(run(table(lines, bad), exit, e).join("\n"), /summary/);
    });
  }

  test("2: an id printed twice is an error naming it", () => {
    const text = table(
      [line("PASS", "A/1"), line("PASS", "A/1")],
      "2 passed, 0 failed, 0 warned, 0 skipped",
    );
    assert.match(run(text, { code: 0, signal: null }).join("\n"), /A\/1/);
  });

  test("18: fewer or more passes than expected is an error, so the count moves with the list", () => {
    const text = table([line("PASS", "A/1")], "1 passed, 0 failed, 0 warned, 0 skipped");
    const exit = { code: 0, signal: null };
    assert.deepEqual(judge(parseOutput(text), exit, [], 1, 0), []);
    assert.match(
      judge(parseOutput(text), exit, [], 2, 0).join("\n"),
      /1 checks passed, expected 2/,
    );
    assert.match(judge(parseOutput(text), exit, [], 0, 0).join("\n"), /expected 0/);
    // A pass that turned into a SKIP in the pinned run.
    const skipped = pinned.replace(/PASS(\S*) (CORE\/BASE-01) /, "SKIP$1 $2 ");
    assert.match(
      judge(parseOutput(skipped), pass, EXPECTED).join("\n"),
      /192 checks passed, expected 193/,
    );
  });

  test("18b: fewer or more skips than expected is an error", () => {
    const text = table([line("SKIP", "A/1")], "0 passed, 0 failed, 0 warned, 1 skipped");
    const exit = { code: 0, signal: null };
    assert.deepEqual(judge(parseOutput(text), exit, [], 0, 1), []);
    assert.match(
      judge(parseOutput(text), exit, [], 0, 2).join("\n"),
      /1 checks skipped, expected 2 \(update EXPECTED_SKIPS\)/,
    );
    assert.match(
      judge(parseOutput(text), exit, [], 0, 0).join("\n"),
      /1 checks skipped, expected 0/,
    );
    // A SKIP that turned into a PASS in the pinned run.
    const passed = pinned.replace(/SKIP(\S*) (IDENT\/INVOKER) /, "PASS$1 $2 ");
    assert.match(
      judge(parseOutput(passed), pass, EXPECTED).join("\n"),
      /90 checks skipped, expected 91/,
    );
  });

  test("2: a consistent run with no listed reds has no problems", () => {
    const text = table([line("PASS", "A/1")], "1 passed, 0 failed, 0 warned, 0 skipped");
    assert.deepEqual(run(text, { code: 0, signal: null }), []);
  });

  for (const exit of [
    { code: 2, signal: null },
    { code: 3, signal: null },
    { code: null, signal: "SIGKILL" as const },
  ]) {
    test(`3: exit ${exit.code ?? exit.signal} is an error whatever the lines say`, () => {
      const text = table([line("FAIL", "A/1")], "0 passed, 1 failed, 0 warned, 0 skipped");
      assert.ok(run(text, exit, [exp("A/1")]).length > 0);
    });
  }

  test("3: exit 1 with no FAIL is an error", () => {
    const text = table([line("PASS", "A/1")], "1 passed, 0 failed, 0 warned, 0 skipped");
    assert.ok(run(text, ok).length > 0);
  });

  test("3: exit 0 with a FAIL is an error", () => {
    const text = table([line("FAIL", "A/1")], "0 passed, 1 failed, 0 warned, 0 skipped");
    assert.ok(run(text, { code: 0, signal: null }, [exp("A/1")]).length > 0);
  });

  test("4: an unlisted FAIL is an error naming the id", () => {
    const text = table([line("FAIL", "NEW/FAIL-1")], "0 passed, 1 failed, 0 warned, 0 skipped");
    assert.match(run(text, ok).join("\n"), /NEW\/FAIL-1/);
  });

  test("4: an unlisted WARN is an error naming the id", () => {
    const text = table([line("WARN", "NEW/WARN-1")], "0 passed, 0 failed, 1 warned, 0 skipped");
    assert.match(run(text, { code: 0, signal: null }).join("\n"), /NEW\/WARN-1/);
  });

  // A WARN listed as FAIL is the wrong outcome too, which the same rule covers.
  for (const [now, sum] of [
    ["PASS", "1 passed, 1 failed, 0 warned, 0 skipped"],
    ["SKIP", "0 passed, 1 failed, 0 warned, 1 skipped"],
    ["WARN", "0 passed, 1 failed, 1 warned, 0 skipped"],
  ] as const) {
    test(`5: a listed FAIL that comes out ${now} is an error naming the id`, () => {
      const text = table([line(now, "L/1"), line("FAIL", "OTHER/1")], sum);
      const out = judge(parseOutput(text), ok, [exp("L/1"), exp("OTHER/1")]).join("\n");
      assert.match(out, /L\/1/);
    });
  }

  test("5: a listed FAIL that is absent is an error naming the id", () => {
    const text = table([line("FAIL", "OTHER/1")], "0 passed, 1 failed, 0 warned, 0 skipped");
    assert.match(judge(parseOutput(text), ok, [exp("L/1"), exp("OTHER/1")]).join("\n"), /L\/1/);
  });

  test("5: a listed WARN that comes out PASS or is absent is an error naming the id", () => {
    const passed = table([line("PASS", "W/1")], "1 passed, 0 failed, 0 warned, 0 skipped");
    assert.match(
      judge(parseOutput(passed), { code: 0, signal: null }, [exp("W/1", "WARN")]).join("\n"),
      /W\/1/,
    );
    const gone = table([line("PASS", "A/1")], "1 passed, 0 failed, 0 warned, 0 skipped");
    assert.match(
      judge(parseOutput(gone), { code: 0, signal: null }, [exp("W/1", "WARN")]).join("\n"),
      /W\/1/,
    );
  });

  for (const v of ["RESTACT_FIX_DEMO", "RESTACT_TOKEN_ALICE"]) {
    test(`6: a SKIP naming ${v} is an error (the harness is broken)`, () => {
      const text = table(
        [line("SKIP", "S/1", `core §X (${v} is not set)`)],
        "0 passed, 0 failed, 0 warned, 1 skipped",
      );
      assert.match(run(text, { code: 0, signal: null }).join("\n"), new RegExp(v));
    });
  }

  test("6: a SKIP naming an unadvertised feature is not an error", () => {
    const text = table(
      [line("SKIP", "S/1", "core §X (feature 'prop-matchers' not advertised)")],
      "0 passed, 0 failed, 0 warned, 1 skipped",
    );
    assert.deepEqual(run(text, { code: 0, signal: null }), []);
  });

  test("7: every problem in a run is reported together", () => {
    const text = table(
      [
        line("FAIL", "UNLISTED/1"),
        line("WARN", "UNLISTED/2"),
        line("SKIP", "S/1", "core §X (RESTACT_FIX_WC is not set)"),
        line("PASS", "LISTED/1"),
      ],
      "1 passed, 1 failed, 1 warned, 1 skipped",
    );
    const out = judge(parseOutput(text), { code: 2, signal: null }, [exp("LISTED/1")]).join("\n");
    for (const id of ["UNLISTED/1", "UNLISTED/2", "RESTACT_FIX_WC", "LISTED/1"]) {
      assert.ok(out.includes(id), `${id} missing from: ${out}`);
    }
  });

  // The ROOT-SCOPE checks must never be listed: the gate holds under both binding modes.
  test("8: expected.ts holds 1 WARN entry and no FAIL, each naming an issue", () => {
    assert.equal(EXPECTED.length, 1);
    assert.equal(EXPECTED.filter((e) => e.outcome === "FAIL").length, 0);
    assert.equal(EXPECTED.filter((e) => e.outcome === "WARN").length, 1);
    assert.equal(new Set(EXPECTED.map((e) => e.id)).size, 1);
    for (const e of EXPECTED) {
      assert.match(e.issue, /^(#\d+|[\w.-]+\/[\w.-]+#\d+)$/, e.id);
      assert.ok(!e.id.startsWith("AUTHZ/ROOT-SCOPE-"), `${e.id} must pass`);
    }
    // No write-scope check is listed: each passes or skips.
    assert.deepEqual(
      EXPECTED.filter((e) => e.id.startsWith("OPT/WSCOPE-")),
      [],
      "the write-scope checks pass or skip",
    );
  });

  test("8: the required features are those the core advertises under strict binding (ADR 0025 adds object-data-read)", () => {
    assert.deepEqual([...REQUIRED_FEATURES].sort(), FEATURES);
  });
});

// The binary exits 1 when a check fails, as the listed one does.
const judgeHttp = (text: string) =>
  judge(parseOutput(text), { code: 1, signal: null }, HTTPV_EXPECTED, HTTPV_PASSES, HTTPV_SKIPS);

describe("the second pass: HTTP Verbs, MCP, webhook and secrets checks (ADR 0008 amendment 2026-11-21)", () => {
  test("the pinned second run parses to the selected results, only the listed checks failing", () => {
    const p = parseOutput(pinnedHttp);
    assert.equal(p.results.length, HTTPV_EXPECTED.length + HTTPV_PASSES + HTTPV_SKIPS);
    assert.ok(p.results.every((r) => HTTPV_ONLY.some((prefix) => r.id.startsWith(prefix))));
    assert.deepEqual(p.summary, {
      passed: HTTPV_PASSES,
      failed: HTTPV_EXPECTED.length,
      warned: 0,
      skipped: HTTPV_SKIPS,
    });
    const by = new Map(p.results.map((r) => [r.id, r.outcome]));
    for (const id of [
      "OPT/HTTPV-DISCOVERY-SERVICE",
      "OPT/HTTPV-LOCATION",
      "OPT/HTTPV-LOCATION-RELATIVE",
      "OPT/HTTPV-API-ROOT",
      "OPT/HTTPV-MCP-RESPONSE",
      "OPT/HTTPV-MCP-BINARY",
      "OPT/PRES-KIND-01",
      "OPT/FAILDETAIL-TRAP",
      "OPT/SECRETS-SEAL",
      // The core advertises delete-refuse-cascade, so both of its checks run.
      "OPT/DELETE-REFUSE-CASCADE",
      "AUTHZ/CASCADE-REFUSE-PARITY",
      ...["ASYNC", "PLAIN", "JOBS", "HTTP"].map((c) => `OPT/JSG-${c}-HANDLE`),
      "OPT/JSG-HTTP-INVOKE",
      ...["ABSENT", "APPLY", "NOT-FUNCTION", "REFUSED", "SYMBOL-KEY"].map(
        (c) => `OPT/JSG-HANDLE-${c}`,
      ),
      ...["GITHUB", "STRIPE", "SLACK", "STANDARD", "METHOD", "IN-FLIGHT"].map(
        (c) => `OPT/WEBHOOK-${c}`,
      ),
    ]) {
      assert.equal(by.get(id), "PASS", id);
    }
    // Each skip with the reason it has: a check that starts to skip for another cause is noticed here.
    const skips = p.results.filter((r) => r.outcome === "SKIP");
    const why = (id: string) => skips.find((r) => r.id === id)?.reason ?? "";
    assert.match(why("OPT/HTTPV-ABSENT"), /'verb-http-handler' is advertised/);
    assert.match(why("OPT/PRES-VIEW-01"), /did not deploy confpres:get \(answered 400\)/);
    assert.match(why("OPT/SECRETS-SEAL-REGISTRATION"), /schedules or verb-subscriptions/);
    // The core serves no /props for a verb, so the read-tier check skips; its first PASS or FAIL is judged.
    assert.match(why("OBJ/READ-TIER-GET"), /does not expose props/);
    assert.match(why("AUTHZ/ANCESTOR-CLAIM-VERB-FRAME"), /does not expose props/);
    // The pinned check closes `write` with a `$policy` that lacks `read`, which the core refuses.
    assert.match(why("AUTHZ/WRITE-AUTHORITY-OWNER-403"), /could not narrow .* \(got 400\)/);
    for (const c of ["READ", "REFUSE", "STAR", "DEPLOY", "FRAMES", "DISCOVERY"]) {
      assert.equal(by.get(`OPT/HTTPV-QUERY-${c}`), "PASS", c);
    }
  });

  test("the second pass lists three checks, with its own counts", () => {
    assert.deepEqual(
      HTTPV_EXPECTED.map((e) => [e.id, e.outcome, e.issue]),
      [
        ["OPT/OBJDELETE-FUNCTION", "FAIL", "restact/restactd#2749"],
        ["OPT/OBJREMOVE-01", "FAIL", "restact/restactd#2749"],
        ["OPT/PUTNULL-05", "FAIL", "restact/restactd#2785"],
      ],
    );
    assert.equal(HTTPV_PASSES, 89);
    assert.equal(HTTPV_SKIPS, 6);
    assert.deepEqual(judgeHttp(pinnedHttp), []);
    assert.deepEqual(HTTPV_ONLY, [
      "OPT/HTTPV-",
      "OPT/PRES-",
      "OPT/SECRETS-",
      "OPT/WEBHOOK-",
      "OPT/FAILDETAIL-TRAP",
      "OPT/JSG-ASYNC-HANDLE",
      "OPT/JSG-HANDLE-",
      "OPT/JSG-HTTP-",
      "OPT/JSG-JOBS-HANDLE",
      "OPT/JSG-PLAIN-HANDLE",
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
    ]);
  });

  test("the second list stays out of the first's judgement, and the first's out of the second's", () => {
    assert.ok(judge(parseOutput(pinnedHttp), pass, EXPECTED).length > 0);
    assert.ok(
      judge(parseOutput(pinned), pass, HTTPV_EXPECTED, HTTPV_PASSES, HTTPV_SKIPS).length > 0,
    );
  });

  test("the listed check is a problem when it fails for another cause, passes or skips", () => {
    const at = /^ {2}FAIL OPT\/OBJDELETE-FUNCTION .*$/m;
    assert.match(pinnedHttp, at);
    for (const [line, want] of [
      [
        "FAIL OPT/OBJDELETE-FUNCTION x §Y — status 400 (wanted 403); body={} [1 ms]",
        /not on the expected list/,
      ],
      ["PASS OPT/OBJDELETE-FUNCTION x §Y [1 ms]", /is expected FAIL but came out PASS/],
      ["SKIP OPT/OBJDELETE-FUNCTION x §Y (gone) [1 ms]", /is expected FAIL but came out SKIP/],
    ] as const) {
      assert.match(judgeHttp(pinnedHttp.replace(at, () => `  ${line}`)).join("\n"), want);
    }
  });

  test("PUTNULL-05 answering without the stored member is a problem", () => {
    const line = 'got 200: {"a":1}';
    assert.ok(pinnedHttp.includes(line));
    assert.match(
      judgeHttp(pinnedHttp.replace(line, "got 200: {}")).join("\n"),
      /OPT\/PUTNULL-05 .*not on the/,
    );
  });

  // Negative: an unlisted check of any of the pass's prefixes that fails or stops running is a problem.
  for (const id of [
    "OPT/HTTPV-MCP-RESPONSE",
    "OPT/WEBHOOK-GITHUB",
    "OPT/SECRETS-SEAL",
    "OPT/OBJBIND-GATE",
  ]) {
    test(`${id} failing or skipping is a problem`, () => {
      const at = new RegExp(`^  PASS ${id} .*$`, "m");
      assert.match(pinnedHttp, at);
      const failed = pinnedHttp.replace(at, () => `  FAIL ${id} x §Y — status 500 [1 ms]`);
      assert.match(judgeHttp(failed).join("\n"), new RegExp(`${id} is FAIL and not on the`));
      const skipped = pinnedHttp.replace(at, () => `  SKIP ${id} x §Y (why) [1 ms]`);
      assert.match(
        judgeHttp(skipped).join("\n"),
        new RegExp(`${HTTPV_PASSES - 1} checks passed, expected ${HTTPV_PASSES}`),
      );
    });
  }

  // An entry may name SKIP: a skip is then tolerated only as listed.
  const CAUSE = "the port is closed (status 400)";
  const listed: Expected[] = ["S/1", "S/2"].map((id) => ({
    id,
    outcome: "SKIP",
    issue: "#1",
    detail: CAUSE,
  }));
  const second = (to?: string) => {
    const lines = [line("SKIP", "S/1", `core §X (${CAUSE})`), ...(to ? [to] : [])];
    const n = (o: string) => lines.filter((l) => l.startsWith(`  ${o} `)).length;
    const text = table(
      lines,
      `${n("PASS")} passed, ${n("FAIL")} failed, 0 warned, ${n("SKIP")} skipped`,
    );
    return judge(parseOutput(text), n("FAIL") > 0 ? ok : pass, listed, 0, listed.length);
  };

  test("a listed skip is tolerated with its cause alone", () => {
    assert.deepEqual(second(line("SKIP", "S/2", `core §X (${CAUSE})`)), []);
    assert.match(
      second(line("SKIP", "S/2", "core §X (the port is closed (status 403))")).join("\n"),
      /S\/2 is SKIP and not on the expected list as that/,
    );
  });

  test("a listed skip that passes, fails or is absent is a problem", () => {
    assert.ok(second(line("PASS", "S/2")).includes("S/2 is expected SKIP but came out PASS"));
    const failed = second(line("FAIL", "S/2", `core §X — ${CAUSE}`));
    assert.ok(failed.includes("S/2 is expected SKIP but came out FAIL"), failed.join("\n"));
    assert.match(failed.join("\n"), /S\/2 is FAIL and not on the expected list/);
    assert.ok(second().includes("S/2 is expected SKIP but is absent"));
  });

  test("the second pass requires the first's features and those httpVerbs, webhooks and the mount add", () => {
    assert.deepEqual(
      [...HTTPV_REQUIRED_FEATURES].sort(),
      [
        ...FEATURES,
        "secrets-management",
        "request-api-root",
        "verb-http-handler",
        "verb-http-query",
        "verb-relative-location",
        "webhook-verification",
      ].sort(),
    );
  });
});

describe("the third pass: accessor checks (ADR 0039)", () => {
  test("the pinned third run parses to its fourteen cells, all passing", () => {
    const p = parseOutput(pinnedAccessors);
    assert.equal(p.results.length, ACCESSOR_EXPECTED.length + ACCESSOR_PASSES + ACCESSOR_SKIPS);
    assert.deepEqual(p.results.map((r) => r.id).sort(), [
      "OPT/ACCESSOR-CREATE",
      "OPT/ACCESSOR-FALLBACK",
      "OPT/ACCESSOR-GET",
      "OPT/ACCESSOR-KIND",
      "OPT/ACCESSOR-LIST",
      "OPT/ACCESSOR-PATCH-FALLTHROUGH",
      "OPT/ACCESSOR-QUERY-01",
      "OPT/FNCOND-ACCESSOR-01",
      "OPT/PRES-VIEW-01",
      "OPT/QINPUT-ACCESSOR-01",
      "OPT/WSCOPE-PATCH",
      "OPT/WSCOPE-RUNS-AS-OTHER",
      "OPT/WSCOPE-RUNS-AS-OTHER-COMPOSED",
      "OPT/WSCOPE-RUNS-AS-OWN",
    ]);
    const failing = p.results
      .filter((r) => r.outcome === "FAIL")
      .map((r) => r.id)
      .sort();
    assert.deepEqual(failing, []);
    assert.deepEqual(ACCESSOR_EXPECTED, []);
    assert.equal(ACCESSOR_PASSES, 14);
    assert.equal(ACCESSOR_SKIPS, 0);
  });

  // Negative: with no expected reds, any FAIL of an accessor cell is a problem.
  test("an accessor cell that fails is a problem", () => {
    const other = pinnedAccessors
      .replace(/PASS (OPT\/ACCESSOR-GET) (.*) \[\d+ ms\]/, "FAIL $1 $2 — status 500 (wanted 200)")
      .replace("14 passed, 0 failed", "13 passed, 1 failed");
    assert.notEqual(other, pinnedAccessors, "the pinned line has the shape this test rewrites");
    const out = judge(parseOutput(other), ok, ACCESSOR_EXPECTED, ACCESSOR_PASSES, ACCESSOR_SKIPS);
    assert.match(out.join("\n"), /OPT\/ACCESSOR-GET is FAIL/);
  });

  // Negative: a listed FAIL carries the cause it is listed for; the same check failing for another cause is new.
  test("a listed cell failing for another reason is a problem", () => {
    const listed = [{ ...exp("A/1"), detail: "known cause" }];
    const exit = { code: 1, signal: null };
    const sameCause = table(
      [line("FAIL", "A/1", "core §X — known cause")],
      "0 passed, 1 failed, 0 warned, 0 skipped",
    );
    assert.deepEqual(run(sameCause, exit, listed), []);
    const other = table(
      [line("FAIL", "A/1", "core §X — boom")],
      "0 passed, 1 failed, 0 warned, 0 skipped",
    );
    assert.match(
      run(other, exit, listed).join("\n"),
      /A\/1 is FAIL and not on the expected list as that/,
    );
  });

  test("the third list judges the pinned third run clean and the others' runs not", () => {
    assert.deepEqual(
      judge(parseOutput(pinnedAccessors), pass, ACCESSOR_EXPECTED, ACCESSOR_PASSES, ACCESSOR_SKIPS),
      [],
    );
    assert.ok(
      judge(parseOutput(pinnedHttp), pass, ACCESSOR_EXPECTED, ACCESSOR_PASSES, ACCESSOR_SKIPS)
        .length > 0,
    );
  });

  // Negative: a cell that skips because the option is off must not read as a pass of the pass.
  test("a skipped cell is a problem, so a core without accessors cannot satisfy the pass", () => {
    const skipped = pinnedAccessors
      .replace("PASS OPT/ACCESSOR-CREATE", "SKIP OPT/ACCESSOR-CREATE")
      .replace(
        "14 passed, 0 failed, 0 warned, 0 skipped",
        "13 passed, 0 failed, 0 warned, 1 skipped",
      );
    const out = judge(
      parseOutput(skipped),
      pass,
      ACCESSOR_EXPECTED,
      ACCESSOR_PASSES,
      ACCESSOR_SKIPS,
    ).join("\n");
    assert.match(out, /13 checks passed, expected 14/);
    assert.match(out, /1 checks skipped, expected 0/);
  });

  test("the selection names the accessor prefixes and the write-scope cells, and the features add the three accessor tokens", () => {
    assert.deepEqual(ACCESSOR_ONLY, [
      "OPT/ACCESSOR-",
      "OPT/QINPUT-ACCESSOR-01",
      "OPT/FNCOND-ACCESSOR-01",
      "OPT/WSCOPE-PATCH",
      "OPT/WSCOPE-RUNS-AS-",
      "OPT/PRES-VIEW-01",
    ]);
    assert.deepEqual(
      [...ACCESSOR_REQUIRED_FEATURES].sort(),
      [
        ...FEATURES,
        "active-properties",
        "bare-path-accessor-dispatch",
        "set-list-accessors",
      ].sort(),
    );
  });

  test("12c: the third pass's environment selects its cells and requires its features", async () => {
    const tokens = await mintTokens(newSecret());
    const env = binaryEnv({
      parent: { PATH: "/usr/bin" },
      baseUrl: "http://127.0.0.1:1/restact",
      tokens,
      fixtures: {
        demo: "/f/demo.wasm",
        wc: "/f/word_count.wasm",
        net: "/f/netizen.wasm",
        counter: "/r/counter.js",
        http: "/f/http_probe.wasm",
        httpQuery: "/f/http_probe_query.wasm",
        objprobe: "/f/obj_probe_wscope_sdk.wasm",
        bytes: "/f/bytes_sdk.wasm",
      },
      only: ACCESSOR_ONLY,
      requireFeatures: ACCESSOR_REQUIRED_FEATURES,
    });
    assert.equal(env.RESTACT_CONFORMANCE_ONLY, ACCESSOR_ONLY.join(","));
    assert.equal(env.RESTACT_CONFORMANCE_REQUIRE_FEATURES, ACCESSOR_REQUIRED_FEATURES.join(","));
  });
});

describe("tokens (ADR 0008 amendment, test list 9-11)", () => {
  const secret = crypto.getRandomValues(new Uint8Array(32));

  test("9: each token verifies under the real bearerProvider as the subject it names", async () => {
    const tokens = await mintTokens(secret);
    const provider = bearerProvider({
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["HS256"],
      key: secret,
    });
    const who = async (t: string) => {
      const r = await provider.authenticate(
        new Request("http://x/", { headers: { authorization: `Bearer ${t}` } }),
        undefined,
      );
      assert.ok("principal" in r, `refused: ${JSON.stringify(r)}`);
      return r.principal;
    };
    // The deploying principal is alice, as in restactd's own run (a strict core needs the setup's anchors to be hers).
    assert.equal((await who(tokens.RESTACT_CONFORMANCE_TOKEN)).sub, "alice");
    assert.equal((await who(tokens.RESTACT_TOKEN_ALICE)).sub, "alice");
    assert.equal((await who(tokens.RESTACT_TOKEN_BOB)).sub, "bob");
    // Consent for set-subject on a verb the caller does not own, under the core's pairwise identity.
    for (const t of [tokens.RESTACT_TOKEN_ALICE, tokens.RESTACT_TOKEN_BOB]) {
      assert.ok((await who(t)).scopes.includes("identity:disclose"));
    }
    // Nobody else holds it: the groups and operator tokens must not be able to disclose.
    assert.deepEqual((await who(tokens.RESTACT_TOKEN_GROUPS)).scopes, []);
    assert.deepEqual((await who(tokens.RESTACT_TOKEN_OPERATOR)).scopes, []);
    const gina = await who(tokens.RESTACT_TOKEN_GROUPS);
    assert.equal(gina.sub, "gina");
    assert.ok(gina.groups.includes("builders"));
  });

  test("10: the core refuses the delegated-audience token, and only because of that audience", async () => {
    const s = await startServer();
    try {
      const t = s.tokens.RESTACT_TOKEN_DELEGATED_AUD;
      const get = (tok: string) =>
        fetch(`${s.baseUrl}/act/conf:none`, { headers: { authorization: `Bearer ${tok}` } });
      assert.equal((await get(t)).status, 401);
      const claims = payload(t);
      assert.deepEqual(claims.aud, ["restact-js", "restact-delegated"]);
      const plain = await sign({ ...claims, aud: "restact-js" }, s.secret);
      // Anything but 401: the verb does not exist, which proves the token was accepted.
      assert.notEqual((await get(plain)).status, 401);
    } finally {
      await s.close();
    }
  });

  test("11: a token signed with another run's secret is refused and two runs draw different secrets", async () => {
    const a = await startServer();
    const b = await startServer();
    try {
      assert.notDeepEqual(a.secret, b.secret);
      const res = await fetch(`${a.baseUrl}/act/conf:none`, {
        headers: { authorization: `Bearer ${b.tokens.RESTACT_TOKEN_ALICE}` },
      });
      assert.equal(res.status, 401);
      const own = await fetch(`${a.baseUrl}/act/conf:none`, {
        headers: { authorization: `Bearer ${a.tokens.RESTACT_TOKEN_ALICE}` },
      });
      assert.notEqual(own.status, 401);
    } finally {
      await a.close();
      await b.close();
    }
  });

  test("11: exp is in the future and at most an hour out", async () => {
    const tokens: Tokens = await mintTokens(secret);
    const now = Date.now() / 1000;
    for (const t of Object.values(tokens)) {
      const { exp, iss } = payload(t) as { exp: number; iss: string };
      assert.equal(iss, ISSUER);
      assert.ok(exp > now && exp <= now + 3600 + 5, `exp ${exp}`);
    }
  });
});

describe("the binary's environment and inputs (ADR 0008 amendment, test list 12-14)", () => {
  const fixtures = {
    demo: "/f/demo.wasm",
    wc: "/f/wc.wasm",
    net: "/f/net.wasm",
    counter: "/r/counter.js",
    http: "/f/http_probe.wasm",
    httpQuery: "/f/http_probe_query.wasm",
    objprobe: "/f/obj_probe_wscope_sdk.wasm",
    bytes: "/f/bytes_sdk.wasm",
  };

  test("12: the environment holds exactly the listed variables, whatever the parent has", async () => {
    const tokens = await mintTokens(newSecret());
    const env = binaryEnv({
      parent: {
        PATH: "/usr/bin",
        HOME: "/home/x",
        RESTACT_CONFORMANCE_ONLY: "CORE/BASE-01",
        RESTACT_CONFORMANCE_NORMALIZED_PATHS: "1",
        RESTACT_TOKEN_OPERATOR: "leak",
        RESTACT_FIX_DEMO: "/elsewhere",
      },
      baseUrl: "http://127.0.0.1:1/restact",
      tokens,
      fixtures,
    });
    assert.deepEqual(Object.keys(env).sort(), [
      "PATH",
      "RESTACT_BASE_URL",
      "RESTACT_CONFORMANCE_NO_SETUP",
      "RESTACT_CONFORMANCE_REQUIRE_FEATURES",
      "RESTACT_CONFORMANCE_TIMING",
      "RESTACT_CONFORMANCE_TOKEN",
      "RESTACT_FIX_BYTES",
      "RESTACT_FIX_COUNTER",
      "RESTACT_FIX_DEMO",
      "RESTACT_FIX_NET",
      "RESTACT_FIX_OBJPROBE",
      "RESTACT_FIX_WC",
      "RESTACT_TOKEN_ALICE",
      "RESTACT_TOKEN_BOB",
      "RESTACT_TOKEN_DELEGATED_AUD",
      "RESTACT_TOKEN_GROUPS",
      "RESTACT_TOKEN_OPERATOR",
    ]);
    assert.equal(env.RESTACT_TOKEN_OPERATOR, tokens.RESTACT_TOKEN_OPERATOR);
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.RESTACT_BASE_URL, "http://127.0.0.1:1/restact");
    assert.equal(env.RESTACT_CONFORMANCE_NO_SETUP, "1");
    assert.equal(env.RESTACT_CONFORMANCE_TIMING, "1");
    assert.equal(env.RESTACT_FIX_DEMO, "/f/demo.wasm");
    assert.equal(env.RESTACT_FIX_COUNTER, "/r/counter.js");
    assert.equal(env.RESTACT_FIX_OBJPROBE, "/f/obj_probe_wscope_sdk.wasm");
    assert.equal(env.RESTACT_FIX_BYTES, "/f/bytes_sdk.wasm");
    assert.equal(env.RESTACT_CONFORMANCE_REQUIRE_FEATURES, FEATURES.join(","));
    assert.equal(env.RESTACT_TOKEN_ALICE, tokens.RESTACT_TOKEN_ALICE);
  });

  test("12b: the second pass adds the check selection, its features, the two probe fixtures and the secrets mount, and nothing else", async () => {
    const tokens = await mintTokens(newSecret());
    const base = { parent: { PATH: "/usr/bin" }, baseUrl: "http://127.0.0.1:1/restact", tokens };
    const core = binaryEnv({ ...base, fixtures });
    const http = binaryEnv({
      ...base,
      fixtures,
      only: HTTPV_ONLY,
      requireFeatures: HTTPV_REQUIRED_FEATURES,
      webhook: { secretPath: "ws/1/secrets", owner: "alice", secretsPath: "ws/1/secrets/conf" },
    });
    assert.deepEqual(
      Object.keys(http)
        .filter((k) => !(k in core))
        .sort(),
      [
        "RESTACT_CONFORMANCE_ONLY",
        "RESTACT_CONFORMANCE_SECRETS_PATH",
        "RESTACT_CONFORMANCE_WEBHOOK_OWNER",
        "RESTACT_CONFORMANCE_WEBHOOK_SECRET_PATH",
        "RESTACT_FIX_HTTP",
        "RESTACT_FIX_HTTP_QUERY",
      ],
    );
    assert.equal(http.RESTACT_CONFORMANCE_WEBHOOK_SECRET_PATH, "ws/1/secrets");
    assert.equal(http.RESTACT_CONFORMANCE_WEBHOOK_OWNER, "alice");
    assert.equal(http.RESTACT_CONFORMANCE_SECRETS_PATH, "ws/1/secrets/conf");
    assert.equal(
      http.RESTACT_CONFORMANCE_ONLY,
      "OPT/HTTPV-,OPT/PRES-,OPT/SECRETS-,OPT/WEBHOOK-,OPT/FAILDETAIL-TRAP,OPT/JSG-ASYNC-HANDLE,OPT/JSG-HANDLE-,OPT/JSG-HTTP-,OPT/JSG-JOBS-HANDLE,OPT/JSG-PLAIN-HANDLE,AUTHZ/ANCESTOR-CLAIM,AUTHZ/CAS-NONREADER,AUTHZ/CASCADE-,AUTHZ/FRESHKEY-OTHER-403,AUTHZ/FRESHKEY-WILDCARD-403,AUTHZ/WRITE-AUTHORITY-OWNER-403,OBJ/READ-TIER-GET,OBJ/READ-TIER-IMPLIED,OPT/DATAPLANE-RESERVED-02,OPT/DELETE-REFUSE-CASCADE,OPT/OBJBIND-01,OPT/OBJBIND-CASCADE,OPT/OBJBIND-ELEVATED-DELETE,OPT/OBJBIND-GATE,OPT/OBJBIND-LEADING-WILDCARD,OPT/OBJBIND-TOKEN,OPT/OBJDELETE-,OPT/OBJQUERY-COMMITTED-01,OPT/OBJQUERY-PREFIX-,OPT/OBJREMOVE-,OPT/OBJSHAPE-COMMITTED-01,OPT/OBJWRITE-RESERVED-NAME,OPT/PUTNULL-0",
    );
    assert.equal(http.RESTACT_FIX_HTTP, "/f/http_probe.wasm");
    assert.equal(http.RESTACT_FIX_HTTP_QUERY, "/f/http_probe_query.wasm");
    assert.equal(http.RESTACT_CONFORMANCE_REQUIRE_FEATURES, HTTPV_REQUIRED_FEATURES.join(","));
    assert.equal(core.RESTACT_CONFORMANCE_REQUIRE_FEATURES, FEATURES.join(","));
  });

  const temps: string[] = [];
  after(() => {
    for (const d of temps) rmSync(d, { recursive: true, force: true });
  });
  const fakeCheckout = (bin: boolean) => {
    const d = mkdtempSync(join(tmpdir(), "restactd-"));
    temps.push(d);
    mkdirSync(join(d, "target/debug"), { recursive: true });
    if (bin) writeFileSync(join(d, "target/debug/restact-conformance"), "");
    return d;
  };

  test("13: a checkout with the binary is accepted", () => {
    const d = fakeCheckout(true);
    assert.equal(checkInputs(d).bin, join(d, "target/debug/restact-conformance"));
  });

  test("13: a relative directory stops the harness with a message", () => {
    assert.throws(() => checkInputs("restactd"), /absolute/);
  });

  test("13: a checkout without the binary stops it, naming the path", () => {
    const d = fakeCheckout(false);
    assert.throws(() => checkInputs(d), /restact-conformance/);
  });

  test("13: main.ts with a relative RESTACTD_DIR exits non-zero naming RESTACTD_DIR, before serving", () => {
    const r = spawnSync(process.execPath, [`${here}conformance/main.ts`], {
      env: { PATH: process.env.PATH, RESTACTD_DIR: "restactd" },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /RESTACTD_DIR/);
    assert.match(r.stderr, /absolute/);
  });

  // CI mode (#59): the released binary and its fixtures directory, both absolute paths.
  const fakeAsset = (bin: boolean, files: string[]) => {
    const d = mkdtempSync(join(tmpdir(), "asset-"));
    temps.push(d);
    mkdirSync(join(d, "fixtures"));
    if (bin) writeFileSync(join(d, "restact-conformance"), "");
    for (const f of files) writeFileSync(join(d, "fixtures", f), "");
    return d;
  };
  const all = [
    "bytes_sdk.wasm",
    "counter.js",
    "demo.wasm",
    "http_probe.wasm",
    "http_probe_query.wasm",
    "netizen.wasm",
    "obj_probe_sdk.wasm",
    "obj_probe_wscope_sdk.wasm",
    "word_count.wasm",
  ];
  // The asset ships nine fixtures; the harness uses eight (obj_probe_sdk.wasm is for the events check this core skips).
  const used = all.filter((f) => f !== "obj_probe_sdk.wasm");

  test("20: BIN and FIXTURES name the binary and the real fixtures", () => {
    const d = fakeAsset(true, all);
    const r = resolveInputs({
      RESTACT_CONFORMANCE_BIN: join(d, "restact-conformance"),
      RESTACT_CONFORMANCE_FIXTURES: join(d, "fixtures"),
    });
    assert.equal(r.bin, join(d, "restact-conformance"));
    assert.deepEqual(r.fixtures, {
      demo: join(d, "fixtures/demo.wasm"),
      wc: join(d, "fixtures/word_count.wasm"),
      net: join(d, "fixtures/netizen.wasm"),
      counter: join(d, "fixtures/counter.js"),
      http: join(d, "fixtures/http_probe.wasm"),
      httpQuery: join(d, "fixtures/http_probe_query.wasm"),
      objprobe: join(d, "fixtures/obj_probe_wscope_sdk.wasm"),
      bytes: join(d, "fixtures/bytes_sdk.wasm"),
    });
  });

  test("21: RESTACTD_DIR with FIXTURES takes the checkout's binary and all eight fixtures it uses", () => {
    const d = fakeCheckout(true);
    const a = fakeAsset(false, all);
    const r = resolveInputs({
      RESTACTD_DIR: d,
      RESTACT_CONFORMANCE_FIXTURES: join(a, "fixtures"),
    });
    assert.equal(r.bin, join(d, "target/debug/restact-conformance"));
    assert.deepEqual(r.fixtures, {
      demo: join(a, "fixtures/demo.wasm"),
      wc: join(a, "fixtures/word_count.wasm"),
      net: join(a, "fixtures/netizen.wasm"),
      counter: join(a, "fixtures/counter.js"),
      http: join(a, "fixtures/http_probe.wasm"),
      httpQuery: join(a, "fixtures/http_probe_query.wasm"),
      objprobe: join(a, "fixtures/obj_probe_wscope_sdk.wasm"),
      bytes: join(a, "fixtures/bytes_sdk.wasm"),
    });
  });

  test("22: no mode, both binaries, or half a mode is a configuration error", () => {
    const d = fakeAsset(true, all);
    const bin = join(d, "restact-conformance");
    const fx = join(d, "fixtures");
    const co = fakeCheckout(true);
    assert.throws(() => resolveInputs({}), /RESTACTD_DIR.*RESTACT_CONFORMANCE_BIN/s);
    assert.throws(
      () =>
        resolveInputs({
          RESTACTD_DIR: co,
          RESTACT_CONFORMANCE_BIN: bin,
          RESTACT_CONFORMANCE_FIXTURES: fx,
        }),
      /exactly one/,
    );
    assert.throws(
      () => resolveInputs({ RESTACTD_DIR: co, RESTACT_CONFORMANCE_BIN: bin }),
      /exactly one/,
    );
    // A checkout alone is refused, naming the variable it lacks.
    assert.throws(() => resolveInputs({ RESTACTD_DIR: co }), /RESTACT_CONFORMANCE_FIXTURES/);
    assert.throws(
      () => resolveInputs({ RESTACT_CONFORMANCE_BIN: bin }),
      /RESTACT_CONFORMANCE_FIXTURES/,
    );
    assert.throws(
      () => resolveInputs({ RESTACT_CONFORMANCE_FIXTURES: fx }),
      /RESTACT_CONFORMANCE_BIN/,
    );
  });

  test("22: local mode refuses a relative or incomplete fixtures directory, naming the missing file", () => {
    const co = fakeCheckout(true);
    assert.throws(
      () => resolveInputs({ RESTACTD_DIR: co, RESTACT_CONFORMANCE_FIXTURES: "fx" }),
      /absolute/,
    );
    for (const name of used) {
      const bad = fakeAsset(
        false,
        all.filter((f) => f !== name),
      );
      assert.throws(
        () =>
          resolveInputs({
            RESTACTD_DIR: co,
            RESTACT_CONFORMANCE_FIXTURES: join(bad, "fixtures"),
          }),
        new RegExp(name.replace(".", "\\.")),
      );
    }
  });

  test("23: CI mode rejects relative paths, a missing binary and a missing fixture", () => {
    const d = fakeAsset(true, all);
    const bin = join(d, "restact-conformance");
    const fx = join(d, "fixtures");
    assert.throws(
      () => resolveInputs({ RESTACT_CONFORMANCE_BIN: "bin", RESTACT_CONFORMANCE_FIXTURES: fx }),
      /absolute/,
    );
    assert.throws(
      () => resolveInputs({ RESTACT_CONFORMANCE_BIN: bin, RESTACT_CONFORMANCE_FIXTURES: "fx" }),
      /absolute/,
    );
    const noBin = fakeAsset(false, all);
    assert.throws(
      () =>
        resolveInputs({
          RESTACT_CONFORMANCE_BIN: join(noBin, "restact-conformance"),
          RESTACT_CONFORMANCE_FIXTURES: join(noBin, "fixtures"),
        }),
      /does not exist/,
    );
    for (const name of used) {
      const bad = fakeAsset(
        true,
        all.filter((f) => f !== name),
      );
      assert.throws(
        () =>
          resolveInputs({
            RESTACT_CONFORMANCE_BIN: join(bad, "restact-conformance"),
            RESTACT_CONFORMANCE_FIXTURES: join(bad, "fixtures"),
          }),
        new RegExp(name.replace(".", "\\.")),
      );
    }
  });

  test("24: main.ts in CI mode gives the binary the real fixture paths", () => {
    const d = fakeAsset(true, all);
    const bin = join(d, "restact-conformance");
    writeFileSync(bin, `#!/bin/sh\nenv | grep '^RESTACT_FIX_'; exit 0\n`);
    chmodSync(bin, 0o755);
    const r = spawnSync(process.execPath, [`${here}conformance/main.ts`], {
      env: {
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        RESTACT_CONFORMANCE_BIN: bin,
        RESTACT_CONFORMANCE_FIXTURES: join(d, "fixtures"),
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.match(r.stdout, new RegExp(`RESTACT_FIX_WC=${join(d, "fixtures/word_count.wasm")}`));
    assert.match(r.stdout, new RegExp(`RESTACT_FIX_NET=${join(d, "fixtures/netizen.wasm")}`));
    assert.match(r.stdout, new RegExp(`RESTACT_FIX_COUNTER=${join(d, "fixtures/counter.js")}`));
    assert.match(
      r.stdout,
      new RegExp(`RESTACT_FIX_OBJPROBE=${join(d, "fixtures/obj_probe_wscope_sdk.wasm")}`),
    );
    assert.match(r.stdout, new RegExp(`RESTACT_FIX_BYTES=${join(d, "fixtures/bytes_sdk.wasm")}`));
  });

  test("25: main.ts with no mode exits 2 naming both modes", () => {
    const r = spawnSync(process.execPath, [`${here}conformance/main.ts`], {
      env: { PATH: process.env.PATH },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /RESTACTD_DIR/);
    assert.match(r.stderr, /RESTACT_CONFORMANCE_BIN/);
  });

  // main.ts against a stand-in for the binary: a shell script at the path the harness expects.
  const runMain = (script: string, mode = 0o755, tmp = process.env.TMPDIR) => {
    const d = fakeCheckout(true);
    const bin = join(d, "target/debug/restact-conformance");
    writeFileSync(bin, `#!/bin/sh\n${script}\n`);
    chmodSync(bin, mode);
    return spawnSync(process.execPath, [`${here}conformance/main.ts`], {
      // SECRET_PARENT: a stand-in for anything in the parent's environment that must not reach the binary.
      env: {
        PATH: process.env.PATH,
        TMPDIR: tmp,
        RESTACTD_DIR: d,
        RESTACT_CONFORMANCE_FIXTURES: join(fakeAsset(false, all), "fixtures"),
        SECRET_PARENT: "1",
      },
      encoding: "utf8",
      timeout: 60_000,
    });
  };
  const pinnedFile = `${here}conformance/pinned-run.txt`;
  const pinnedHttpFile = `${here}conformance/pinned-run-http-verbs.txt`;
  const pinnedAccessorsFile = `${here}conformance/pinned-run-accessors.txt`;
  // The stand-in answers each pass with its own pinned table: the first runs with `--profile`, the other two are told
  // apart by their check selection.
  const bothPasses = (core = pinnedFile, http = pinnedHttpFile, accessors = pinnedAccessorsFile) =>
    `if [ "$1" = "--profile" ]; then f='${core}'; elif echo "$RESTACT_CONFORMANCE_ONLY" | grep -q "^OPT/HTTPV-"; then f='${http}'; else f='${accessors}'; fi; cat "$f"; grep -q '^  FAIL ' "$f" && exit 1; exit 0`;

  test("13: main.ts exits 0 when both passes' runs are exactly the expected ones", () => {
    const r = runMain(bothPasses());
    assert.equal(r.status, 0, r.stdout.slice(-500) + r.stderr);
    assert.match(r.stdout, /conformance: core: as expected/);
    assert.match(r.stdout, /conformance: http-verbs: as expected/);
    assert.match(r.stdout, /conformance: accessors: as expected/);
  });

  test("13b: main.ts exits non-zero when only the second pass is off, and still runs both", () => {
    const off = pinnedHttp.replace(/PASS (OPT\/HTTPV-DISCOVERY-SERVICE) /, "FAIL $1 ");
    const file = join(fakeCheckout(false), "off.txt");
    writeFileSync(file, off);
    const r = runMain(bothPasses(pinnedFile, file));
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /conformance: core: as expected/);
    assert.match(r.stdout, /conformance: http-verbs: \d+ problem/);
    assert.match(r.stderr, /OPT\/HTTPV-DISCOVERY-SERVICE/);
  });

  test("13c: main.ts exits non-zero when only the first pass is off", () => {
    const off = pinned.replace(/PASS (CORE\/LIM-01) /, "FAIL $1 ");
    const file = join(fakeCheckout(false), "off.txt");
    writeFileSync(file, off);
    const r = runMain(bothPasses(file, pinnedHttpFile));
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /conformance: http-verbs: as expected/);
    assert.match(r.stderr, /CORE\/LIM-01/);
  });

  test("13d: the first pass runs --profile core without a selection; the second runs the default profile narrowed to HTTPV_ONLY's checks", () => {
    const r = runMain(
      'echo "ARGS=[$*] ONLY=[$RESTACT_CONFORMANCE_ONLY] HTTP=[$RESTACT_FIX_HTTP] WH=[$RESTACT_CONFORMANCE_WEBHOOK_SECRET_PATH,$RESTACT_CONFORMANCE_WEBHOOK_OWNER]"; exit 0',
    );
    const runs = r.stdout.split("\n").filter((l) => l.startsWith("ARGS="));
    assert.equal(runs.length, 3);
    assert.match(runs[0] ?? "", /^ARGS=\[--profile core\] ONLY=\[\] HTTP=\[\] WH=\[,\]$/);
    assert.match(
      runs[1] ?? "",
      /^ARGS=\[\] ONLY=\[OPT\/HTTPV-,OPT\/PRES-,OPT\/SECRETS-,OPT\/WEBHOOK-,OPT\/FAILDETAIL-TRAP,OPT\/JSG-ASYNC-HANDLE,OPT\/JSG-HANDLE-,OPT\/JSG-HTTP-,OPT\/JSG-JOBS-HANDLE,OPT\/JSG-PLAIN-HANDLE,AUTHZ\/ANCESTOR-CLAIM,AUTHZ\/CAS-NONREADER,AUTHZ\/CASCADE-,AUTHZ\/FRESHKEY-OTHER-403,AUTHZ\/FRESHKEY-WILDCARD-403,AUTHZ\/WRITE-AUTHORITY-OWNER-403,OBJ\/READ-TIER-GET,OBJ\/READ-TIER-IMPLIED,OPT\/DATAPLANE-RESERVED-02,OPT\/DELETE-REFUSE-CASCADE,OPT\/OBJBIND-01,OPT\/OBJBIND-CASCADE,OPT\/OBJBIND-ELEVATED-DELETE,OPT\/OBJBIND-GATE,OPT\/OBJBIND-LEADING-WILDCARD,OPT\/OBJBIND-TOKEN,OPT\/OBJDELETE-,OPT\/OBJQUERY-COMMITTED-01,OPT\/OBJQUERY-PREFIX-,OPT\/OBJREMOVE-,OPT\/OBJSHAPE-COMMITTED-01,OPT\/OBJWRITE-RESERVED-NAME,OPT\/PUTNULL-0\] HTTP=\[\/.*\/http_probe\.wasm\] WH=\[ws\/1\/secrets,alice\]$/,
    );
    assert.match(
      runs[2] ?? "",
      /^ARGS=\[\] ONLY=\[OPT\/ACCESSOR-,OPT\/QINPUT-ACCESSOR-01,OPT\/FNCOND-ACCESSOR-01,OPT\/WSCOPE-PATCH,OPT\/WSCOPE-RUNS-AS-,OPT\/PRES-VIEW-01\] HTTP=\[/,
    );
  });

  test("13e: main.ts exits non-zero when only the third pass is off, and still runs all three", () => {
    const off = pinnedAccessors.replace(/PASS (OPT\/ACCESSOR-CREATE) /, "FAIL $1 ");
    const file = join(fakeCheckout(false), "off.txt");
    writeFileSync(file, off);
    const r = runMain(bothPasses(pinnedFile, pinnedHttpFile, file));
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /conformance: core: as expected/);
    assert.match(r.stdout, /conformance: http-verbs: as expected/);
    assert.match(r.stdout, /conformance: accessors: \d+ problem/);
    assert.match(r.stderr, /OPT\/ACCESSOR-CREATE/);
  });

  test("13: main.ts exits non-zero when the run has problems, such as a binary that crashed", () => {
    const head = pinned.split("\n").slice(0, 40).join("\n");
    const r = runMain(`printf '%s\\n' '${head.replaceAll("'", "'\\''")}'; exit 101`);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /conformance:/);
  });

  test("13: main.ts exits non-zero when the binary cannot be spawned", () => {
    const r = runMain("exit 0", 0o644);
    assert.notEqual(r.status, 0);
  });

  test("19: stderr reaches the user and nothing is left in TMPDIR", () => {
    const tmp = mkdtempSync(join(tmpdir(), "restact-tmp-"));
    const r = runMain(`echo marker >&2; exit 0`, 0o755, tmp);
    assert.match(r.stderr, /marker/);
    assert.deepEqual(readdirSync(tmp), []);
    rmSync(tmp, { recursive: true, force: true });
  });

  test("19: main.ts exits 2 with a message when RESTACTD_DIR has no binary", () => {
    const d = fakeCheckout(false);
    const r = spawnSync(process.execPath, [`${here}conformance/main.ts`], {
      env: {
        PATH: process.env.PATH,
        RESTACTD_DIR: d,
        RESTACT_CONFORMANCE_FIXTURES: join(fakeAsset(false, all), "fixtures"),
      },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /does not exist/);
    assert.doesNotMatch(r.stderr, /\n\s+at /);
  });

  test("13: main.ts reads the table from stdout only", () => {
    const r = runMain(`cat '${pinnedFile}' >&2; exit 1`);
    assert.notEqual(r.status, 0);
  });

  test("12: main.ts gives the binary exactly the harness's environment, not the parent's", () => {
    const r = runMain("env");
    const ignored = [
      "PWD",
      "SHLVL",
      "_",
      ...(process.env.NODE_V8_COVERAGE ? ["NODE_V8_COVERAGE"] : []),
    ];
    const keys = r.stdout
      .split("\n")
      .map((l) => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(l)?.[1])
      // Node adds NODE_V8_COVERAGE to every child it spawns under coverage, whatever env is passed;
      // outside coverage it is not ignored, so a real leak of it still fails.
      .filter((k): k is string => !!k && !ignored.includes(k))
      .sort();
    // Both passes print the table: the union of their environments, the second pass's extras included.
    assert.deepEqual(
      [...new Set(keys)],
      [
        "PATH",
        "RESTACT_BASE_URL",
        "RESTACT_CONFORMANCE_NO_SETUP",
        "RESTACT_CONFORMANCE_ONLY",
        "RESTACT_CONFORMANCE_REQUIRE_FEATURES",
        "RESTACT_CONFORMANCE_SECRETS_PATH",
        "RESTACT_CONFORMANCE_TIMING",
        "RESTACT_CONFORMANCE_WEBHOOK_OWNER",
        "RESTACT_CONFORMANCE_WEBHOOK_SECRET_PATH",
        "RESTACT_FIX_BYTES",
        "RESTACT_FIX_COUNTER",
        "RESTACT_FIX_DEMO",
        "RESTACT_FIX_HTTP",
        "RESTACT_FIX_HTTP_QUERY",
        "RESTACT_FIX_NET",
        "RESTACT_FIX_OBJPROBE",
        "RESTACT_FIX_WC",
        "RESTACT_TOKEN_ALICE",
        "RESTACT_TOKEN_BOB",
        "RESTACT_TOKEN_DELEGATED_AUD",
        "RESTACT_TOKEN_GROUPS",
        "RESTACT_TOKEN_OPERATOR",
        "RESTACT_CONFORMANCE_TOKEN",
      ].sort(),
    );
  });
});

describe("server and ports on the real pool (ADR 0008 amendment, test list 15-17)", () => {
  const ROUTES = [
    "conf:run",
    "conf:other",
    "conf:loop",
    "conf:wc",
    "conf:tmp",
    "conf:htmlfn",
    "conf:greet",
    "conf/%7Bid%7D:item",
    "conf/7:item",
    "conf/1/%7Bid%7D:crossa",
    "conf/%7Bid%7D/p:crossa",
    "conf/%7Bid%7D/p:crossb",
    "conf/1/%7Bid%7D:crossb",
    "dp-default:carry",
    ":rootping",
    "conf:slow",
    "conf:fan",
    ...Array.from({ length: 9 }, (_, i) => `conf:c${i}`),
  ];

  test("15: discovery answers 200 and its features equal the required list", async () => {
    const s = await startServer();
    try {
      const res = await fetch(`${s.baseUrl}/.well-known/restact`, {
        headers: { authorization: `Bearer ${s.tokens.RESTACT_CONFORMANCE_TOKEN}` },
      });
      assert.equal(res.status, 200);
      const doc = (await res.json()) as { service: { features: string[] } };
      assert.deepEqual([...doc.service.features].sort(), [...REQUIRED_FEATURES].sort());
      assert.deepEqual([...REQUIRED_FEATURES].sort(), FEATURES);
    } finally {
      await s.close();
    }
  });

  // The harness core is what the third pass runs against; the option must reach createCore and show in discovery.
  test("15b: with accessors on, discovery advertises the three accessor features and accessorDispatch", async () => {
    const s = await startServer({ accessors: { implicitBinding: "allow" } });
    try {
      const res = await fetch(`${s.baseUrl}/.well-known/restact`, {
        headers: { authorization: `Bearer ${s.tokens.RESTACT_CONFORMANCE_TOKEN}` },
      });
      const doc = (await res.json()) as {
        service: { features: string[]; accessorDispatch?: boolean };
      };
      assert.deepEqual([...doc.service.features].sort(), [...ACCESSOR_REQUIRED_FEATURES].sort());
      assert.equal(doc.service.accessorDispatch, true);
    } finally {
      await s.close();
    }
  });

  test("16: the 26 setup() routes in order, no fuel, conf:slow 300 ms and conf:run 2000 ms", () => {
    assert.equal(PORTS.length, 26);
    assert.deepEqual(
      PORTS.map((p) => p.q.split("&")[0]),
      ROUTES,
    );
    assert.ok(!PORTS.some((p) => /fuel/.test(p.q)), "a port declares fuel");
    assert.match(PORTS.find((p) => p.q.startsWith("conf:slow"))?.q ?? "", /(^|&)wall_ms=300(&|$)/);
    assert.match(PORTS.find((p) => p.q.startsWith("conf:run"))?.q ?? "", /(^|&)wall_ms=2000(&|$)/);
  });

  test("16: every route deploys 201 under the conformance token on a fresh core", async () => {
    const s = await startServer();
    try {
      await deployPorts(
        s.baseUrl,
        s.tokens.RESTACT_CONFORMANCE_TOKEN,
        s.tokens.RESTACT_TOKEN_OPERATOR,
      );
      const res = await fetch(`${s.baseUrl}/act/conf:run`, {
        method: "POST",
        headers: { authorization: `Bearer ${s.tokens.RESTACT_CONFORMANCE_TOKEN}` },
        body: "echo hi",
      });
      assert.equal(res.status, 200, "the deployed verb is not callable");
    } finally {
      await s.close();
    }
  });

  // Negative: the operator gate admits the operator subject alone, so no other harness token may define a root verb.
  test("16b: only the operator token may define a verb at root scope", async () => {
    const s = await startServer();
    try {
      const define = (token: string) =>
        fetch(`${s.baseUrl}/act/modules?verb=:rootprobe&kind=action`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "text/javascript" },
          body: "function invoke() { return 'x'; }",
        });
      for (const name of [
        "RESTACT_CONFORMANCE_TOKEN",
        "RESTACT_TOKEN_ALICE",
        "RESTACT_TOKEN_BOB",
        "RESTACT_TOKEN_GROUPS",
      ] as const) {
        assert.equal((await define(s.tokens[name])).status, 403, name);
      }
      assert.equal((await define(s.tokens.RESTACT_TOKEN_OPERATOR)).status, 201);
    } finally {
      await s.close();
    }
  });

  // Negative: a harness that silently fell back to implicit binding would hide the checks strict binding is for.
  test("16d: the core runs strict binding: a deploy onto an absent object is refused and creates no object", async () => {
    const s = await startServer();
    try {
      const auth = { authorization: `Bearer ${s.tokens.RESTACT_CONFORMANCE_TOKEN}` };
      const doc = (await (
        await fetch(`${s.baseUrl}/.well-known/restact`, { headers: auth })
      ).json()) as {
        service: { objectBinding?: string };
      };
      assert.equal(doc.service.objectBinding, "strict");
      const res = await fetch(`${s.baseUrl}/act/modules?verb=absent-anchor:v&kind=function`, {
        method: "POST",
        headers: { ...auth, "content-type": "text/javascript" },
        body: "function invoke() { return 'x'; }",
      });
      const body = await res.text();
      assert.equal(res.status, 409, body);
      assert.equal(problemCode(body), "object-binding");
      assert.equal((await fetch(`${s.baseUrl}/act/absent-anchor`, { headers: auth })).status, 404);
    } finally {
      await s.close();
    }
  });

  test("16e: deployPorts creates only the anchors the ports hang from, as the deploying principal", async () => {
    const s = await startServer();
    try {
      await deployPorts(
        s.baseUrl,
        s.tokens.RESTACT_CONFORMANCE_TOKEN,
        s.tokens.RESTACT_TOKEN_OPERATOR,
      );
      const get = (path: string, token: string) =>
        fetch(`${s.baseUrl}/act${path}`, { headers: { authorization: `Bearer ${token}` } });
      for (const path of ["/conf", "/conf/1", "/conf/7", "/dp-default"]) {
        assert.equal((await get(path, s.tokens.RESTACT_CONFORMANCE_TOKEN)).status, 200, path);
      }
      // The anchors are the deploying principal's: bob may not overwrite one.
      const bobWrite = await fetch(`${s.baseUrl}/act/conf`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${s.tokens.RESTACT_TOKEN_BOB}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      assert.equal(bobWrite.status, 403, "bob's write to /conf");
      assert.equal(problemCode(await bobWrite.text()), "forbidden");
      // Controls: the owner overwrites the anchor, and bob may create a path of his own.
      const put = (path: string, token: string) =>
        fetch(`${s.baseUrl}/act${path}`, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: "{}",
        });
      assert.equal((await put("/conf", s.tokens.RESTACT_CONFORMANCE_TOKEN)).status, 200);
      assert.equal((await put("/bob-fresh", s.tokens.RESTACT_TOKEN_BOB)).status, 201);
      await fetch(`${s.baseUrl}/act/bob-fresh`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${s.tokens.RESTACT_TOKEN_BOB}` },
      });
      // The whole store holds exactly the anchor set: the ports' own anchors and what they hang from.
      const anchors = new Set<string>();
      for (const { q } of PORTS) {
        const parts = anchorOfPort(q).split("/").filter(Boolean);
        for (let i = 1; i <= parts.length; i++) anchors.add(`/${parts.slice(0, i).join("/")}`);
      }
      const stored = (await s.objects.scan?.("/", undefined, 1000))?.items.map((i) => i.path) ?? [];
      assert.deepEqual(stored.sort(), [...anchors].sort());
    } finally {
      await s.close();
    }
  });

  test("16f: the webhook option adds the secrets mount and the token, and without it neither exists", async () => {
    const features = async (webhooks: boolean) => {
      const s = await startServer({ httpVerbs: {}, webhooks });
      try {
        const res = await fetch(`${s.baseUrl}/.well-known/restact`, {
          headers: { authorization: `Bearer ${s.tokens.RESTACT_CONFORMANCE_TOKEN}` },
        });
        return ((await res.json()) as { service: { features: string[] } }).service.features;
      } finally {
        await s.close();
      }
    };
    const on = await features(true);
    for (const f of ["webhook-verification", "secrets-management"]) assert.ok(on.includes(f), f);
    const off = await features(false);
    for (const f of ["webhook-verification", "secrets-management"]) assert.ok(!off.includes(f), f);
  });

  test("16c: the anchor of each port is its literal prefix, and the root port has none", () => {
    assert.equal(anchorOfPort("conf:run&calls=conf:other"), "/conf");
    assert.equal(anchorOfPort("conf/%7Bid%7D/p:crossa&kind=function"), "/conf");
    assert.equal(anchorOfPort("conf/1/%7Bid%7D:crossa&kind=function"), "/conf/1");
    assert.equal(anchorOfPort("conf/7:item&kind=function"), "/conf/7");
    assert.equal(anchorOfPort("dp-default:carry&kind=function"), "/dp-default");
    assert.equal(anchorOfPort(":rootping"), "");
  });

  test("16: a deploy answered other than 201 stops the harness", async () => {
    const s = await startServer();
    try {
      const forged = await mintTokens(newSecret());
      await assert.rejects(
        deployPorts(s.baseUrl, forged.RESTACT_CONFORMANCE_TOKEN, forged.RESTACT_TOKEN_OPERATOR),
      );
    } finally {
      await s.close();
    }
  });

  test("17: the ports answer the inputs the checks send", async () => {
    const s = await startServer();
    try {
      const auth = { authorization: `Bearer ${s.tokens.RESTACT_CONFORMANCE_TOKEN}` };
      await deployPorts(
        s.baseUrl,
        s.tokens.RESTACT_CONFORMANCE_TOKEN,
        s.tokens.RESTACT_TOKEN_OPERATOR,
      );
      const post = (verb: string, body: string) =>
        fetch(`${s.baseUrl}/act/${verb}`, { method: "POST", headers: auth, body });

      const echo = await post("conf:run", "echo hi");
      assert.equal(echo.status, 200);
      assert.equal(await echo.text(), "hi");

      const call = await post("conf:run", "call conf:other echo z");
      assert.equal(await call.text(), "via conf:other: z");

      const wc = await fetch(`${s.baseUrl}/act/conf:wc?input=alpha%20beta%20gamma`, {
        headers: auth,
      });
      assert.equal(await wc.text(), "3");

      const slow = await post("conf:slow", "loop");
      assert.equal(slow.status, 504);
      assert.equal(problemCode(await slow.text()), "timeout");

      const grow = await post("conf:run", "grow 100");
      assert.equal(grow.status, 507);
      assert.equal(problemCode(await grow.text()), "memory-limit");

      const fan = await post("conf:fan", "fanout conf:other 40");
      assert.equal(fan.status, 508);
    } finally {
      await s.close();
    }
  });
});

describe("the leg on the process pool (ADR 0024 slice 9, task 6)", () => {
  const conf = `${here}conformance/`;
  const PINNED = {
    core: readFileSync(`${conf}pinned-run.txt`, "utf8"),
    http: pinnedHttp,
    accessors: pinnedAccessors,
  };
  const FIXTURES = [
    "demo.wasm",
    "word_count.wasm",
    "netizen.wasm",
    "counter.js",
    "http_probe.wasm",
    "http_probe_query.wasm",
    "obj_probe_wscope_sdk.wasm",
    "bytes_sdk.wasm",
  ];
  const dirs: string[] = [];
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  type Wall = number | null | "absent";
  type Run = {
    args: string[];
    only: string;
    require: string;
    walls: (number | null)[];
    fan: Wall;
    at: number;
  };
  type Event = { event: string; pool: number; options?: unknown; at?: number };

  // Runs main.ts with the fake pool and a stand-in binary that records how it was called, and the wall of each of the
  // chain's verbs, then prints the pass's table.
  const leg = (
    args: string[],
    scenario: Record<string, unknown> = {},
    tables: Partial<typeof PINNED> = {},
  ) => {
    const d = mkdtempSync(join(tmpdir(), "restact-leg-"));
    dirs.push(d);
    mkdirSync(join(d, "target/debug"), { recursive: true });
    mkdirSync(join(d, "fixtures"));
    for (const f of FIXTURES) writeFileSync(join(d, "fixtures", f), "x");
    const all = { ...PINNED, ...tables };
    for (const [name, text] of Object.entries(all)) writeFileSync(join(d, name), text);
    const runs = join(d, "runs.jsonl");
    const events = join(d, "pool.jsonl");
    writeFileSync(join(d, "scenario.json"), JSON.stringify({ log: events, ...scenario }));
    const bin = join(d, "target/debug/restact-conformance");
    writeFileSync(
      bin,
      `#!${process.execPath}
const fs = require("node:fs");
const env = process.env;
(async () => {
  const res = await fetch(env.RESTACT_BASE_URL + "/.well-known/restact", {
    headers: { authorization: "Bearer " + env.RESTACT_CONFORMANCE_TOKEN },
  });
  const doc = await res.json();
  const at = Date.now();
  const wallOf = (name) => {
    const found = doc.verbs.find((e) => e.verb.name === name);
    if (!found) return "absent";
    return found.verb.capabilities.maxDurationSeconds ?? null;
  };
  const walls = Array.from({ length: 9 }, (_, i) => wallOf("c" + i));
  const fan = wallOf("fan");
  const args = process.argv.slice(2);
  const only = env.RESTACT_CONFORMANCE_ONLY || "";
  const require_ = env.RESTACT_CONFORMANCE_REQUIRE_FEATURES;
  fs.appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ args, only, require: require_, walls, fan, at }) + "\\n");
  const name = args[0] === "--profile" ? "core" : only.startsWith("OPT/HTTPV-") ? "http" : "accessors";
  const table = fs.readFileSync(${JSON.stringify(d)} + "/" + name, "utf8");
  process.stdout.write(table, () => process.exit(/^  FAIL /m.test(table) ? 1 : 0));
})();
`,
    );
    chmodSync(bin, 0o755);
    const r = spawnSync(
      process.execPath,
      ["--import", `${here}fixtures/conformance/use-fake-process.ts`, `${conf}main.ts`, ...args],
      {
        env: {
          PATH: process.env.PATH,
          RESTACTD_DIR: d,
          RESTACT_CONFORMANCE_FIXTURES: join(d, "fixtures"),
          FAKE_PROCESS_SCENARIO: join(d, "scenario.json"),
        },
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    const lines = <T>(f: string): T[] =>
      existsSync(f)
        ? readFileSync(f, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as T)
        : [];
    return {
      status: r.status,
      out: r.stdout,
      err: r.stderr,
      runs: lines<Run>(runs),
      events: lines<Event>(events),
    };
  };
  const PROCESS = ["--driver", "process"];
  const count = (events: Event[], name: string) => events.filter((e) => e.event === name).length;
  const said = (r: { out: string; err: string }) => r.out.slice(-1500) + r.err.slice(-1500);
  // One PASS and one SKIP change places: every count stays, and no FAIL or WARN appears.
  const swapped = PINNED.core
    .replace(/PASS (REC\/IDEM-01) /, "SWAP $1 ")
    .replace(/SKIP (IDENT\/INVOKER) /, "PASS $1 ")
    .replace(/SWAP (REC\/IDEM-01) /, "SKIP $1 ");

  test("9e.01: an unknown or missing driver, or one with --composition, exits 2 and starts nothing", () => {
    for (const args of [
      ["--driver", "proces"],
      ["--driver"],
      [...PROCESS, "--composition", "--runtime", "node"],
    ]) {
      const r = leg(args);
      assert.equal(r.status, 2, `${args.join(" ")}: ${said(r)}`);
      assert.match(r.err, /--driver/);
      assert.deepEqual(r.runs, [], "the binary ran");
      assert.deepEqual(r.events, [], "a process pool was started");
    }
  });

  test("9e.02: a runner that is not bubblewrap with a reach test ends the leg with 2, before the binary", () => {
    for (const containment of [
      { preset: "none", reach: "skip" },
      { preset: "uid", reach: "test" },
      { preset: "operator", reach: "test" },
      { preset: "bubblewrap", reach: "skip" },
      { preset: "bubblewrap", reach: "floor" },
    ]) {
      const what = JSON.stringify(containment);
      const r = leg(PROCESS, { containment });
      assert.ok(count(r.events, "create") > 0, "the fake pool was not used");
      assert.equal(r.status, 2, `${what}: ${said(r)}`);
      assert.deepEqual(r.runs, [], `${what}: the binary ran`);
      assert.equal(
        count(r.events, "close"),
        count(r.events, "create"),
        `${what}: a pool stayed open`,
      );
    }
  });

  test("9e.03: a PASS and a SKIP that change places fail the process leg, naming both ids", () => {
    const r = leg(PROCESS, {}, { core: swapped });
    assert.equal(r.status, 1, said(r));
    assert.equal(r.runs.length, 3, "a red pass stops no other");
    assert.match(r.err, /REC\/IDEM-01/);
    assert.match(r.err, /IDENT\/INVOKER\b/);
  });

  test("9e.03: the same change fails the pool leg", () => {
    const r = leg([], {}, { core: swapped });
    assert.deepEqual(r.events, [], "the pool leg started a process pool");
    assert.equal(r.status, 1, said(r));
    assert.match(r.err, /REC\/IDEM-01/);
    assert.match(r.err, /IDENT\/INVOKER\b/);
  });

  test("9e.04: the process leg runs the pool leg's passes against the same lists and tables, on a pool of 8", () => {
    const core = PINNED.core.replace(/(PASS OPT\/COMP-05 .*)\[\d+ ms\]/, "$1[4321 ms]");
    assert.notEqual(core, PINNED.core, "the core table has no OPT/COMP-05");
    const pool = leg([]);
    const contained = leg(PROCESS, {}, { core });
    assert.equal(pool.status, 0, said(pool));
    assert.equal(contained.status, 0, said(contained));
    const asked = (runs: Run[]) => runs.map(({ walls: _, fan: __, at: ___, ...a }) => a);
    assert.equal(contained.runs.length, 3);
    assert.deepEqual(asked(contained.runs), asked(pool.runs));
    assert.deepEqual(
      contained.events.filter((e) => e.event === "create").map((e) => e.options),
      [{ size: 8 }, { size: 8 }, { size: 8 }],
    );
    assert.equal(count(contained.events, "close"), 3);
    // What a reader of the job log needs: the containment, and the depth-8 check's time outside the table.
    assert.match(contained.out, /bubblewrap/);
    assert.match(contained.out, /^(?! +PASS ).*COMP-05.*4321/m);
  });

  test("9e.05: the leg compares discovery with the pool's: features and each verb's interfaces", () => {
    const r = leg(PROCESS, { composes: false });
    assert.ok(count(r.events, "create") > 0, "the fake pool was not used");
    assert.notEqual(r.status, 0, said(r));
    assert.match(r.err, /service\.features\[\d+\]: [^;\n]*composition/);
    assert.deepEqual(r.runs, [], "the binary ran against a server that differs");
  });

  test("9e.05: two documents that differ in one interface are reported, and equal ones are not", async () => {
    const harness = (await import("./conformance/harness.ts")) as unknown as {
      documentDiff?: (reference: unknown, contained: unknown) => string[];
    };
    const documentDiff = harness.documentDiff;
    assert.ok(documentDiff, "harness.ts exports no documentDiff");
    const doc = (interfaces: string[]) => ({
      service: { features: ["composition"] },
      verbs: [{ route: "/conf", verb: { name: "c0", capabilities: { interfaces } } }],
    });
    assert.deepEqual(documentDiff(doc(["a", "b"]), doc(["a", "b"])), []);
    const found = documentDiff(doc(["a", "b"]), doc(["a"]));
    assert.equal(found.length, 1, found.join("\n"));
    assert.match(found[0] as string, /^verbs\[0\]\.verb\.capabilities\.interfaces\[1\]: .*\bb\b/);
  });

  test("X6b.03: a wall that differs on the contained server alone ends the leg before the binary", () => {
    const r = leg(PROCESS, { driftWallAfterDeploy: true });
    const drift = r.events.find((e) => e.event === "drifted") as
      | (Event & { index: number; from: number; to: number })
      | undefined;
    assert.ok(drift, "no discovery document was changed");
    assert.deepEqual(r.runs, [], "the binary ran against a server that differs");
    assert.notEqual(r.status, 0, said(r));
    const path = `verbs[${drift.index}].verb.capabilities.maxDurationSeconds: `;
    assert.ok(r.err.includes(`${path}${drift.from}, ${drift.to}`), said(r));
  });

  // Two documents that lack the same verbs compare as equal, so the count is checked beside the comparison.
  test("X6b.16: documents that list fewer verbs than were deployed end the leg before the binary", () => {
    for (const keepVerbs of [0, PORTS.length - 1]) {
      const r = leg(PROCESS, { keepVerbs });
      const cut = r.events.filter((e) => e.event === "truncated") as (Event & { origin: string })[];
      assert.ok(
        new Set(cut.map((e) => e.origin)).size >= 2,
        "both servers' documents were not cut",
      );
      assert.deepEqual(r.runs, [], `${keepVerbs} verbs: the binary ran`);
      assert.ok(r.status === 1 || r.status === 2, `${keepVerbs} verbs: ${r.status} ${said(r)}`);
      const told = r.err
        .split("\n")
        .some(
          (l) =>
            /verb/i.test(l) &&
            new RegExp(`\\b${PORTS.length}\\b`).test(l) &&
            new RegExp(`\\b${keepVerbs}\\b`).test(l),
        );
      assert.ok(
        told,
        `no line says ${PORTS.length} verbs expected and ${keepVerbs} seen: ${said(r)}`,
      );
    }
  });

  // The reference's walls are the leg's own measure, never read from the document that is being judged.
  test("X6b.17: a chain verb's wall that differs from the measured one fails the leg", () => {
    const r = leg(PROCESS, { startMs: 400, driftWallAfterDeploy: true, driftWallVerb: "c0" });
    const drift = r.events.find((e) => e.event === "drifted") as
      | (Event & { index: number; from: number; to: number })
      | undefined;
    assert.ok(drift, "no discovery document was changed");
    assert.ok(drift.from > 2, `the chain's measured wall is ${drift.from} s`);
    assert.deepEqual(r.runs, [], "the binary ran against a server that differs");
    assert.notEqual(r.status, 0, said(r));
    const path = `verbs[${drift.index}].verb.capabilities.maxDurationSeconds: `;
    assert.ok(r.err.includes(`${path}${drift.from}, ${drift.to}`), said(r));
  });

  // The reference must get the same walls as the contained server, or the whole comparison fails a slow machine.
  test("X6b.04: walls above the default, from a slow start, do not fail the comparison", () => {
    const r = leg(PROCESS, { startMs: 400 });
    assert.equal(r.status, 0, said(r));
    assert.equal(r.runs.length, 3);
    for (const { walls, fan } of r.runs) {
      assert.ok(typeof walls[0] === "number" && walls[0] > 2, `the chain's wall is ${walls[0]} s`);
      assert.ok(typeof fan === "number" && fan > 2, `conf:fan's wall is ${fan} s`);
    }
  });

  test("9e.06: fewer than 8 spares after 30 s ends that pass with a message and closes its server", () => {
    const r = leg(PROCESS, { shortPool: 1 });
    assert.equal(r.status === null, false, "the leg hung");
    assert.notEqual(r.status, 0, said(r));
    assert.match(r.err, /spare/);
    assert.equal(r.runs.length, 2, "the short pass ran the binary, or it stopped the others");
    assert.equal(count(r.events, "create"), 3);
    assert.equal(count(r.events, "close"), 3);
  });

  test("9e.07: the chain's wall is 2000 ms plus nine measured starts", () => {
    const r = leg(PROCESS, { startMs: 400 });
    assert.equal(r.status, 0, said(r));
    assert.equal(r.runs.length, 3);
    for (const { walls } of r.runs) {
      const wall = walls[0];
      assert.ok(typeof wall === "number" && wall >= 5.5 && wall <= 6.5, `wall ${wall} s`);
      assert.deepEqual(walls, Array(9).fill(wall));
      assert.ok(r.out.includes(String(Math.round(wall * 1000))), "the wall is not printed");
    }
  });

  test("9e.07: a slow start stops the wall at 30 s", () => {
    const r = leg(PROCESS, { startMs: 5000 });
    assert.equal(r.status, 0, said(r));
    assert.equal(r.runs.length, 3);
    for (const { walls } of r.runs) assert.deepEqual(walls, Array(9).fill(30));
  });

  // Passes today: it holds the pool leg where it is.
  test("9e.07: the pool leg deploys the chain without a wall", () => {
    const r = leg([]);
    assert.equal(r.status, 0, said(r));
    assert.equal(r.runs.length, 3);
    for (const { walls } of r.runs) assert.deepEqual(walls, Array(9).fill(null));
  });

  // Decided for OPT/COMP-06: 18 starts, the fan, its 16 children in turn and the refused one. The measured start
  // carries the same clock error as 9e.07's, times 18.
  test("9e.08: conf:fan's wall is 2000 ms plus eighteen measured starts, and is printed", () => {
    const r = leg(PROCESS, { startMs: 400 });
    assert.equal(r.status, 0, said(r));
    assert.equal(r.runs.length, 3);
    for (const { fan } of r.runs) {
      assert.ok(typeof fan === "number" && fan >= 9.1 && fan <= 11, `conf:fan's wall is ${fan} s`);
      assert.ok(r.out.includes(String(Math.round(fan * 1000))), "the fan's wall is not printed");
    }
  });

  test("9e.08: a slow start stops conf:fan's wall at 30 s", () => {
    const r = leg(PROCESS, { startMs: 5000 });
    assert.equal(r.status, 0, said(r));
    assert.equal(r.runs.length, 3);
    for (const { fan } of r.runs) assert.equal(fan, 30);
  });

  // Passes today: it holds the pool leg where it is.
  test("9e.08: the pool leg deploys conf:fan without a wall", () => {
    const r = leg([]);
    assert.equal(r.status, 0, said(r));
    assert.equal(r.runs.length, 3);
    for (const { fan } of r.runs) assert.equal(fan, null);
  });

  test("9e.09: a runner the core refuses is closed once, and the refusal comes through", async () => {
    let closed = 0;
    await assert.rejects(
      startServer({
        makeRunner: () => ({
          preempts: false,
          invoke: async () => assert.fail("a refused runner was invoked"),
          close: async () => {
            closed++;
          },
        }),
      }),
      { name: "TypeError", message: /^createCore: the runner cannot preempt/ },
    );
    assert.equal(closed, 1);
  });

  test("9e.10: sameCells reports an id printed twice on either side, in either order", () => {
    const line = (outcome: "PASS" | "FAIL") => ({ id: "X/TWICE-01", outcome, reason: "" });
    const orders = [
      [line("PASS"), line("FAIL")],
      [line("FAIL"), line("PASS")],
    ];
    for (const twice of orders) {
      // The single line agrees with whichever of the two a map keeps.
      const once = [twice[1] as ReturnType<typeof line>];
      for (const [side, results, pinned] of [
        ["run", twice, once],
        ["pinned table", once, twice],
      ] as const) {
        assert.match(
          sameCells(results, pinned).join("\n"),
          /X\/TWICE-01.*twice/,
          `${side}: ${twice.map((l) => l.outcome).join(", ")}`,
        );
      }
    }
  });

  // The forms in use are "--driver process" (ci.yml) and "--composition --runtime deno|bun" (package.json).
  test("9e.11: an argument the leg does not understand exits 2 and starts nothing", () => {
    for (const args of [
      ["--driver=process"],
      ["--composition=deno"],
      ["--composition=true", "--runtime", "node"],
      ["--runtime=node"],
      ["--drivers", "process"],
      ["process"],
      [...PROCESS, "--verbose"],
    ]) {
      const r = leg(args);
      assert.equal(r.status, 2, `${args.join(" ")}: ${said(r)}`);
      assert.deepEqual(r.runs, [], `${args.join(" ")}: the binary ran`);
      assert.deepEqual(r.events, [], `${args.join(" ")}: a process pool was started`);
    }
  });

  test("9e.12: an interface that differs only once the verbs are deployed ends the leg before the binary", () => {
    const r = leg(PROCESS, { driftAfterDeploy: true });
    assert.deepEqual(r.runs, [], "the binary ran against a server that differs");
    assert.notEqual(r.status, 0, said(r));
    assert.match(r.err, /discovery differs/);
    assert.ok(count(r.events, "drifted") > 0, "no discovery document was changed");
  });

  test("9e.13: the binary starts only when the spares the deploys used are back", () => {
    const respawnAfterDeployMs = 3000;
    const r = leg(PROCESS, { respawnAfterDeployMs });
    assert.equal(r.status, 0, said(r));
    assert.equal(r.runs.length, 3);
    const deploys = r.events.filter((e) => e.event === "deployed").map((e) => e.at as number);
    assert.ok(deploys.length > 0, "no deploy was seen");
    for (const { at } of r.runs) {
      const last = Math.max(...deploys.filter((d) => d <= at));
      assert.ok(at - last >= respawnAfterDeployMs, `the binary started ${at - last} ms after`);
    }
  });

  test("9e.14: what only a pool's first call pays is not in the measured start", () => {
    const r = leg(PROCESS, { startMs: 400, firstStartMs: 5000 });
    assert.equal(count(r.events, "slow-first"), 3, "the slow first call did not happen");
    assert.equal(r.status, 0, said(r));
    assert.equal(r.runs.length, 3);
    for (const { walls } of r.runs) {
      const wall = walls[0];
      assert.ok(typeof wall === "number" && wall >= 5.5 && wall <= 6.5, `wall ${wall} s`);
    }
  });
});
