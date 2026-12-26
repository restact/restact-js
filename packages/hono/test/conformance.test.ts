// Tests for the conformance harness, ADR 0008 amendment 2026-11-12, "Tests for the harness" (items 1-17).
// None needs the restactd binary or the network; the server tests run the real pool on 127.0.0.1:0.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
  startServer,
  type Tokens,
} from "./conformance/harness.ts";
import { problemCode } from "./harness.ts";

const here = new URL(".", import.meta.url).pathname;
const pinned = readFileSync(`${here}conformance/pinned-run.txt`, "utf8");
const pinnedHttp = readFileSync(`${here}conformance/pinned-run-http-verbs.txt`, "utf8");
// The third pass's table as the binary printed it against the core: twelve PASS.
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
    assert.equal(p.results.length, 213);
    assert.equal(new Set(p.results.map((r) => r.id)).size, 213);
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
    assert.deepEqual(p.summary, { passed: 128, failed: 14, warned: 1, skipped: 70 });
    // The core advertises verb-schemas, so both checks run (ADR 0041).
    for (const id of ["OPT/VERB-SCHEMAS-01", "OPT/VERB-SCHEMAS-02"]) {
      assert.equal(by.get(id)?.outcome, "PASS", id);
    }
    // target:, features and the slowest-checks block are not results.
    assert.ok(![...by.keys()].some((id) => /^(target:|advertised|\d+)$/.test(id)));
  });

  test("1: the listed reds are exactly the pinned run's FAIL and WARN lines", () => {
    assert.deepEqual(judge(parseOutput(pinned), ok, EXPECTED), []);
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
      judge(parseOutput(skipped), ok, EXPECTED).join("\n"),
      /127 checks passed, expected 128/,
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
      judge(parseOutput(passed), ok, EXPECTED).join("\n"),
      /69 checks skipped, expected 70/,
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
  test("8: expected.ts holds 1 WARN entry and 14 FAIL, each naming an issue", () => {
    assert.equal(EXPECTED.length, 15);
    assert.equal(EXPECTED.filter((e) => e.outcome === "FAIL").length, 14);
    assert.equal(EXPECTED.filter((e) => e.outcome === "WARN").length, 1);
    assert.equal(new Set(EXPECTED.map((e) => e.id)).size, 15);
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

  test("8: the required features are the 31 the core advertises under strict binding (ADR 0025 adds object-data-read)", () => {
    assert.deepEqual([...REQUIRED_FEATURES].sort(), FEATURES);
  });
});

// The core pass's reds for #761: the pinned suite uploads without `kind` (restact/restactd#2542). The two with
// NO_VERB call the verb that AUTHZ/OWNER-01 could not deploy.
const NO_KIND = (wanted: number) =>
  `status 400 (wanted ${wanted}); body={"type":"about:blank","title":"Invalid input","status":400,"restact_code":"invalid-input","detail":"parameter kind is required and must be function or action"`;
const NO_VERB = (wanted: number) =>
  `status 404 (wanted ${wanted}); body={"type":"about:blank","title":"Not found","status":404,"restact_code":"not-found","restact_verb":":secret"}`;
const KIND_CAUSES = new Map([
  ["OPT/CAP-01", NO_KIND(403)],
  ["OPT/LIM-03", NO_KIND(413)],
  ["OPT/VERB-OWNED-02", NO_KIND(201)],
  ["AUTHZ/OWNER-01", NO_KIND(201)],
  ["AUTHZ/ANON-401", NO_VERB(401)],
  ["AUTHZ/OTHER-403", NO_VERB(403)],
  ["AUTHZ/BORN-PRIVATE", NO_KIND(201)],
  ["AUTHZ/EXEC-PUBLIC", NO_KIND(201)],
  ["AUTHZ/KEEP-ON-REPLACE", NO_KIND(201)],
  ["DISCOVERY/FILTERED", NO_KIND(201)],
  ["DISCOVERY/EXEC-ONLY", NO_KIND(201)],
  ["DISCOVERY/HIDDEN-INVOKE-403", NO_KIND(201)],
]);

describe("the core pass's reds for the pinned suite's uploads without kind (#761)", () => {
  // The pinned core run with one check's line changed; a check that is not a FAIL there must not pass quietly.
  const withLine = (id: string, to: string) => {
    const at = new RegExp(`^  FAIL ${id} .*$`, "m");
    assert.match(pinned, at);
    return pinned.replace(at, () => to);
  };

  test("are exactly these twelve, each with its cause", () => {
    assert.deepEqual(
      EXPECTED.filter((e) => e.issue === "#761"),
      [...KIND_CAUSES].map(([id, detail]) => ({ id, outcome: "FAIL", issue: "#761", detail })),
    );
  });

  for (const [id, cause] of KIND_CAUSES) {
    test(`${id} passing is a problem`, () => {
      const text = withLine(id, `  PASS ${id} core §X [1 ms]`).replace(
        "128 passed, 14 failed",
        "129 passed, 13 failed",
      );
      const out = judge(parseOutput(text), ok, EXPECTED);
      assert.ok(out.includes(`${id} is expected FAIL but came out PASS`), out.join("\n"));
    });

    test(`${id} failing with another status or another refusal is a problem`, () => {
      const named = cause.includes("parameter kind")
        ? cause.replace("parameter kind is", "parameter exec is")
        : cause.replace(":secret", ":other");
      for (const why of [cause.replace(/status 40\d/, "status 500"), named]) {
        assert.notEqual(why, cause);
        const text = withLine(id, `  FAIL ${id} core §X — ${why} [1 ms]`);
        assert.deepEqual(judge(parseOutput(text), ok, EXPECTED), [
          `${id} is FAIL and not on the expected list as that: core §X — ${why}`,
        ]);
      }
    });
  }
});

// The second pass's listed reds and skips (#761): the pinned binary wants a relative `Location` refused, its MCP checks
// call `invoke_verb`, and its webhook checks write the key with a PUT that the secrets mount refuses.
const MCP_CAUSE = '"message":"Unknown tool"';
const RED_CAUSES = new Map([
  ["OPT/HTTPV-LOCATION", "a relative reference: status 303 (wanted 500)"],
  ["OPT/HTTPV-MCP-RESPONSE", MCP_CAUSE],
  ["OPT/HTTPV-MCP-BINARY", MCP_CAUSE],
]);
const REDS = [...RED_CAUSES.keys()];
const WEBHOOKS = ["GITHUB", "STRIPE", "SLACK", "STANDARD", "METHOD"].map((c) => `OPT/WEBHOOK-${c}`);
// What the binary prints for each: the refusal's status and the start of its body, cut at 160 bytes.
const KEY_CAUSE = `the secrets mount refused the key (status 400): {"type":"about:blank","title":"Invalid input","status":400,"restact_code":"invalid-input","detail":"a PUT does not write \\"value\\" here; POST it to the seal ver`;
const redLine = (id: string) => new RegExp(`^  FAIL ${id} .*\\n`, "m");
// The pinned second run with one part changed; a pattern that no longer matches must not pass quietly.
const rewrite = (part: RegExp, to: string) => {
  assert.match(pinnedHttp, part);
  return pinnedHttp.replace(part, to);
};
const judgeHttp = (text: string) =>
  judge(parseOutput(text), ok, HTTPV_EXPECTED, HTTPV_PASSES, HTTPV_SKIPS);

describe("the second pass: HTTP Verbs and MCP checks (ADR 0008 amendment 2026-11-21)", () => {
  test("the pinned second run parses to its OPT/HTTPV- results", () => {
    const p = parseOutput(pinnedHttp);
    assert.equal(p.results.length, REDS.length + HTTPV_PASSES + HTTPV_SKIPS);
    assert.ok(p.results.every((r) => /^(OPT\/(HTTPV|WEBHOOK)-|OBJ\/READ-TIER-GET$)/.test(r.id)));
    assert.deepEqual(p.summary, {
      passed: HTTPV_PASSES,
      failed: 3,
      warned: 0,
      skipped: HTTPV_SKIPS,
    });
    const by = new Map(p.results.map((r) => [r.id, r.outcome]));
    assert.equal(by.get("OPT/HTTPV-DISCOVERY-SERVICE"), "PASS");
    assert.equal(by.get("OPT/HTTPV-ABSENT"), "SKIP");
    // The core serves no /props for a verb, so the read-tier check skips; its first PASS or FAIL is judged.
    assert.equal(by.get("OBJ/READ-TIER-GET"), "SKIP");
    assert.match(
      p.results.find((r) => r.id === "OBJ/READ-TIER-GET")?.reason ?? "",
      /does not expose props/,
    );
    // The MCP facet's checks are inside the prefix.
    assert.deepEqual(
      p.results.filter((r) => r.outcome === "FAIL").map((r) => r.id),
      REDS,
    );
    for (const r of p.results.filter((x) => x.outcome === "FAIL")) {
      assert.ok(r.reason.includes(RED_CAUSES.get(r.id) as string), r.reason);
    }
  });

  test("the second pass lists the three reds and the five webhook skips, with its own counts", () => {
    assert.deepEqual(
      HTTPV_EXPECTED.toSorted((a, b) => a.id.localeCompare(b.id)),
      [
        ...REDS.map((id) => ({
          id,
          outcome: "FAIL",
          issue: "#761",
          detail: RED_CAUSES.get(id),
        })),
        ...WEBHOOKS.map((id) => ({ id, outcome: "SKIP", issue: "#761", detail: KEY_CAUSE })),
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
    assert.equal(HTTPV_PASSES, 18);
    assert.equal(HTTPV_SKIPS, 7);
    assert.deepEqual(judgeHttp(pinnedHttp), []);
  });

  test("the second list stays out of the first's judgement, and the first's out of the second's", () => {
    assert.ok(judge(parseOutput(pinnedHttp), ok, EXPECTED).length > 0);
    assert.ok(judge(parseOutput(pinned), ok, HTTPV_EXPECTED, HTTPV_PASSES, HTTPV_SKIPS).length > 0);
  });

  // Negative: a red is tolerated only as listed, so a pin that starts to pass, or moves, is noticed.
  for (const id of REDS) {
    test(`${id} passing is a problem, and the counts move with it`, () => {
      const text = rewrite(redLine(id), `  PASS ${id} http-verbs §Other entries [1 ms]\n`).replace(
        "18 passed, 3 failed",
        "19 passed, 2 failed",
      );
      const out = judgeHttp(text);
      assert.ok(out.includes(`${id} is expected FAIL but came out PASS`), out.join("\n"));
      assert.match(out.join("\n"), /19 checks passed, expected 18/);
    });

    test(`${id} failing for another cause is a problem`, () => {
      const why = "http-verbs §Other entries — status 500 (wanted 200)";
      const out = judgeHttp(rewrite(redLine(id), `  FAIL ${id} ${why} [1 ms]\n`));
      assert.deepEqual(out, [`${id} is FAIL and not on the expected list as that: ${why}`]);
    });

    test(`${id} vanishing is a problem`, () => {
      const text = rewrite(redLine(id), "").replace("3 failed", "2 failed");
      assert.deepEqual(judgeHttp(text), [`${id} is expected FAIL but is absent`]);
    });
  }

  test("the second pass selects the webhook checks, which skip for the refused key", () => {
    const by = new Map(parseOutput(pinnedHttp).results.map((r) => [r.id, r]));
    for (const id of WEBHOOKS) {
      assert.equal(by.get(id)?.outcome, "SKIP", id);
      assert.ok(by.get(id)?.reason.includes(KEY_CAUSE), by.get(id)?.reason);
    }
    assert.deepEqual(HTTPV_ONLY, ["OPT/HTTPV-", "OPT/WEBHOOK-", "OBJ/READ-TIER-GET"]);
  });

  // The guard on the listed skips, over a table of its own: a skip is tolerated only as listed.
  const listed = HTTPV_EXPECTED.filter((e) => e.outcome === "SKIP");
  const skipLine = (id: string, why = KEY_CAUSE) =>
    `  SKIP ${id} http-verbs §Scheme rules (${why}…) [1 ms]`;
  const judgeSkips = (lines: string[]) => {
    const n = (o: string) => lines.filter((l) => l.startsWith(`  ${o} `)).length;
    const table = `${lines.join("\n")}\n\n${n("PASS")} passed, ${n("FAIL")} failed, 0 warned, ${n("SKIP")} skipped\n`;
    const exit = { code: n("FAIL") > 0 ? 1 : 0, signal: null };
    return judge(parseOutput(table), exit, listed, 0, listed.length);
  };
  const asListed = () => WEBHOOKS.map((id) => skipLine(id));

  test("a listed skip with its cause is not a problem", () => {
    assert.equal(listed.length, 5);
    assert.deepEqual(judgeSkips(asListed()), []);
  });

  for (const [i, id] of WEBHOOKS.entries()) {
    const swap = (to: string[]) => asListed().toSpliced(i, 1, ...to);

    test(`${id} skipping for another cause is a problem`, () => {
      const why = "the secrets mount refused the key (status 403): forbidden";
      const out = judgeSkips(swap([skipLine(id, why)])).join("\n");
      assert.match(out, new RegExp(`${id} is SKIP and not on the expected list as that`));
    });

    test(`${id} passing is a problem`, () => {
      const out = judgeSkips(swap([`  PASS ${id} http-verbs §Scheme rules [1 ms]`]));
      assert.ok(out.includes(`${id} is expected SKIP but came out PASS`), out.join("\n"));
    });

    test(`${id} failing is a problem, even for the listed cause`, () => {
      const out = judgeSkips(swap([`  FAIL ${id} http-verbs §Scheme rules — ${KEY_CAUSE} [1 ms]`]));
      assert.ok(out.includes(`${id} is expected SKIP but came out FAIL`), out.join("\n"));
      assert.match(out.join("\n"), new RegExp(`${id} is FAIL and not on the expected list`));
    });

    test(`${id} being absent is a problem`, () => {
      const out = judgeSkips(swap([]));
      assert.ok(out.includes(`${id} is expected SKIP but is absent`), out.join("\n"));
    });
  }

  test("the second pass requires the first's features and those httpVerbs and webhooks add", () => {
    assert.deepEqual(
      [...HTTPV_REQUIRED_FEATURES].sort(),
      [...FEATURES, "verb-http-handler", "verb-relative-location", "webhook-verification"].sort(),
    );
  });
});

describe("the third pass: accessor checks (ADR 0039)", () => {
  test("the pinned third run parses to the twelve accessor cells, all passing", () => {
    const p = parseOutput(pinnedAccessors);
    assert.equal(p.results.length, ACCESSOR_EXPECTED.length + ACCESSOR_PASSES + ACCESSOR_SKIPS);
    assert.deepEqual(p.results.map((r) => r.id).sort(), [
      "OPT/ACCESSOR-CREATE",
      "OPT/ACCESSOR-FALLBACK",
      "OPT/ACCESSOR-GET",
      "OPT/ACCESSOR-KIND",
      "OPT/ACCESSOR-LIST",
      "OPT/ACCESSOR-PATCH-FALLTHROUGH",
      "OPT/FNCOND-ACCESSOR-01",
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
    assert.equal(ACCESSOR_PASSES, 12);
    assert.equal(ACCESSOR_SKIPS, 0);
  });

  // Negative: with no expected reds, any FAIL of an accessor cell is a problem.
  test("an accessor cell that fails is a problem", () => {
    const other = pinnedAccessors
      .replace(/PASS (OPT\/ACCESSOR-GET) (.*) \[\d+ ms\]/, "FAIL $1 $2 — status 500 (wanted 200)")
      .replace("12 passed, 0 failed", "11 passed, 1 failed");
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
      judge(parseOutput(pinnedHttp), ok, ACCESSOR_EXPECTED, ACCESSOR_PASSES, ACCESSOR_SKIPS)
        .length > 0,
    );
  });

  // Negative: a cell that skips because the option is off must not read as a pass of the pass.
  test("a skipped cell is a problem, so a core without accessors cannot satisfy the pass", () => {
    const skipped = pinnedAccessors
      .replace("PASS OPT/ACCESSOR-CREATE", "SKIP OPT/ACCESSOR-CREATE")
      .replace(
        "12 passed, 0 failed, 0 warned, 0 skipped",
        "11 passed, 0 failed, 0 warned, 1 skipped",
      );
    const out = judge(
      parseOutput(skipped),
      pass,
      ACCESSOR_EXPECTED,
      ACCESSOR_PASSES,
      ACCESSOR_SKIPS,
    ).join("\n");
    assert.match(out, /11 checks passed, expected 12/);
    assert.match(out, /1 checks skipped, expected 0/);
  });

  test("the selection names the accessor prefixes and the write-scope cells, and the features add the three accessor tokens", () => {
    assert.deepEqual(ACCESSOR_ONLY, [
      "OPT/ACCESSOR-",
      "OPT/QINPUT-ACCESSOR-01",
      "OPT/FNCOND-ACCESSOR-01",
      "OPT/WSCOPE-PATCH",
      "OPT/WSCOPE-RUNS-AS-",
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
      "OPT/HTTPV-,OPT/PRES-,OPT/SECRETS-,OPT/WEBHOOK-,OBJ/READ-TIER-GET",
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
      /^ARGS=\[\] ONLY=\[OPT\/HTTPV-,OPT\/PRES-,OPT\/SECRETS-,OPT\/WEBHOOK-,OBJ\/READ-TIER-GET\] HTTP=\[\/.*\/http_probe\.wasm\] WH=\[ws\/1\/secrets,alice\]$/,
    );
    assert.match(
      runs[2] ?? "",
      /^ARGS=\[\] ONLY=\[OPT\/ACCESSOR-,OPT\/QINPUT-ACCESSOR-01,OPT\/FNCOND-ACCESSOR-01,OPT\/WSCOPE-PATCH,OPT\/WSCOPE-RUNS-AS-\] HTTP=\[/,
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
