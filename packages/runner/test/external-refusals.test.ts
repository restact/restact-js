// The external front's refusal catalogue (ADR 0042 section 10, plan Task 8). Each test name carries an X3a number.
// Rendering rules the tests pin: a string that came from the server or from workerd is shown through
// printableAscii then escapeAndCut, so it is quoted; a number, an enum word and the front's own words are bare.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  EXTERNAL_CODES,
  EXTERNAL_DOCS_PAGE,
  ExternalExecutorRefusedError,
  type ExternalRefusal,
  externalRefusalText,
  refuseExternal,
} from "../src/external/refusals.ts";
import { COST_BASE } from "../src/process/cost.ts";

const HEAD = "restact: the external executor driver did not start (";
// A full URL: an installed package has no docs directory to open.
const DOCS = "https://github.com/restact/restact-js/blob/main/docs/external-executor.md";
const UNREACHABLE_CAUSE =
  "the executor server did not answer the upgrade at the binding (%M; %R). workerd does not tell these apart: no server at the path; a socketPath that differs from the config's unix: address; the front's user outside the socket directory's group, a missing setgid bit, or a default ACL on the directory; a stale socket with nothing listening. workerd's log line whose wdErrId equals the reference names the OS error";
const UNREACHABLE_FIX =
  "start the executor server, then check that its socketPath equals the config's unix: address and that workerd's user is in the socket directory's group";
const block = (code: string, cause: string, fix: string, optOut: string) =>
  HEAD +
  code +
  ").\nCause: " +
  cause +
  ".\nFix: " +
  fix +
  ".\n" +
  optOut +
  "\nDocs: " +
  DOCS +
  "#" +
  code;
const NONE = "Opt-out: none clears this.";
const LAUNCHER_FIX =
  "start the executor server without uncontained: true, under a preset (bubblewrap or uid) or under a launcher of your own that passes the reach test";

const GOLDEN: { name: string; r: ExternalRefusal; text: string }[] = [
  {
    name: "external-unreachable with a reference",
    r: {
      code: "external-unreachable",
      values: { where: "the binding", message: "Network connection lost.", reference: "0123abcd" },
    },
    text: block(
      "external-unreachable",
      UNREACHABLE_CAUSE.replace("%M", '"Network connection lost."').replace(
        "%R",
        'reference "0123abcd"',
      ),
      UNREACHABLE_FIX,
      NONE,
    ),
  },
  {
    name: "external-unreachable with no reference",
    r: {
      code: "external-unreachable",
      values: { where: "the binding", message: "Network connection lost." },
    },
    text: block(
      "external-unreachable",
      UNREACHABLE_CAUSE.replace("%M", '"Network connection lost."').replace("%R", "no reference"),
      UNREACHABLE_FIX,
      NONE,
    ),
  },
  {
    name: "external-upgrade 404",
    r: { code: "external-upgrade", values: { where: "the binding", status: 404 } },
    text: block(
      "external-upgrade",
      "the binding answered the upgrade with status 404; it answers HTTP but is not an executor server",
      "point the binding at the executor server's socket",
      NONE,
    ),
  },
  {
    name: "external-hello",
    r: { code: "external-hello", values: { why: "malformed" } },
    text: block(
      "external-hello",
      "the executor server's first frame was not a valid hello within 5 s (malformed)",
      "start the executor server and this front from one @restact/runner version; if they match, report it",
      NONE,
    ),
  },
  {
    name: "external-wire",
    r: {
      code: "external-wire",
      values: { serverWire: 2, serverVersion: "1.2.3", frontVersion: "1.2.4" },
    },
    text: block(
      "external-wire",
      'the executor server speaks wire 2 at @restact/runner "1.2.3"; this front speaks wire 1 at 1.2.4',
      "build the Worker bundle and start the server from one @restact/runner version, then restart both",
      NONE,
    ),
  },
  {
    name: "external-pin",
    r: { code: "external-pin", values: { field: "pin" } },
    text: block(
      "external-pin",
      "the executor server's pin differs from this front's, so the two run different runner bytes",
      "build the Worker bundle and start the server from one @restact/runner install, then restart both",
      NONE,
    ),
  },
  {
    name: "external-loopback",
    r: { code: "external-loopback", values: {} },
    text: block(
      "external-loopback",
      "the executor server listens on loopback, where any local user can submit jobs or stand in for the server",
      `bind the front to the server over a Unix socket (${DOCS}#wrangler-dev covers wrangler dev)`,
      "Opt-out: trustedLocalUsers: true on both halves, development only. Its cost: any local user can submit jobs or stand in for the server",
    ),
  },
  {
    name: "external-uncontained",
    r: { code: "external-uncontained", values: { preset: "none", reach: "skip" } },
    text: block(
      "external-uncontained",
      "the executor server reports uncontained: true (preset none, reach skip)",
      LAUNCHER_FIX,
      "Opt-out: uncontained: true on the front. Its cost: " +
        COST_BASE +
        " An escape that owns the server reaches every open call's imports, inputs and answers.",
    ),
  },
  {
    name: "external-global-scope",
    r: {
      code: "external-global-scope",
      values: { message: "Disallowed operation called within global scope." },
    },
    text: block(
      "external-global-scope",
      'the driver was built outside a request, and workerd refuses I/O at global scope ("Disallowed operation called within global scope.")',
      "build the driver inside a handler: use createExternalHandler, or call createExternalDriver from fetch",
      NONE,
    ),
  },
];

describe("X3a.04 each code's full text, class and frozen refusal", () => {
  test("the catalogue lists exactly the eight codes, in order", () => {
    assert.deepEqual(
      [...EXTERNAL_CODES],
      [
        "external-unreachable",
        "external-upgrade",
        "external-hello",
        "external-wire",
        "external-pin",
        "external-loopback",
        "external-uncontained",
        "external-global-scope",
      ],
    );
    assert.equal(EXTERNAL_DOCS_PAGE, DOCS);
  });
  for (const g of GOLDEN) {
    test(g.name, () => {
      const e = refuseExternal(g.r);
      assert.equal(e.message, g.text);
      assert.equal(externalRefusalText(g.r), g.text);
      assert.equal(e.code, g.r.code);
      assert.equal(e.name, "ExternalExecutorRefusedError");
      assert.ok(e instanceof Error);
      assert.ok(e instanceof ExternalExecutorRefusedError);
      assert.ok(Object.isFrozen(e.refusal));
      assert.equal(e.refusal.code, g.r.code);
    });
  }
  test("a later write to the caller's values does not change the error's refusal", () => {
    const values: Record<string, string> = { why: "malformed" };
    const e = refuseExternal({ code: "external-hello", values });
    values.why = "no frame";
    assert.equal(e.refusal.values.why, "malformed");
  });
});

describe("X3a.05 the Fix line comes before the Opt-out line", () => {
  for (const g of GOLDEN) {
    test(g.name, () => {
      const lines = externalRefusalText(g.r).split("\n");
      const fix = lines.findIndex((l) => l.startsWith("Fix: "));
      const opt = lines.findIndex((l) => l.startsWith("Opt-out: "));
      assert.ok(fix > 0 && opt > fix);
    });
  }
});

describe("X3a.06 external-upgrade names what its status means", () => {
  const upgrade = (status: number) =>
    externalRefusalText({ code: "external-upgrade", values: { where: "the binding", status } });
  const cause = (status: number) => upgrade(status).split("\n")[1] ?? "";
  test("503 names maxConnections and advises a retry", () => {
    assert.ok(
      cause(503).endsWith("with status 503; the executor server is at its maxConnections."),
      cause(503),
    );
    assert.ok(
      upgrade(503).includes("retry once the server's calls drain, or raise its maxConnections"),
    );
  });
  test("302 says the redirect was not followed", () => {
    assert.ok(cause(302).endsWith("with status 302; the redirect was not followed."), cause(302));
  });
  test("300 and 399 are redirects, 400 is not", () => {
    assert.ok(cause(300).includes("the redirect was not followed"));
    assert.ok(cause(399).includes("the redirect was not followed"));
    assert.ok(cause(400).endsWith("with status 400."), cause(400));
  });
  test("any other status has no detail", () => {
    assert.ok(cause(500).endsWith("with status 500."), cause(500));
  });
});

describe("X3a.07 a server string is printable ASCII and quoted", () => {
  test("a control character in serverVersion prints as a question mark", () => {
    const text = externalRefusalText({
      code: "external-wire",
      values: { serverWire: 2, serverVersion: "0.0.0\x1b[31m", frontVersion: "1.0.0" },
    });
    assert.ok(text.includes('"0.0.0?[31m"'), text);
    assert.ok(!text.includes(String.fromCharCode(27)));
  });
  test("a line break in a server string cannot start a new line of the text", () => {
    const text = externalRefusalText({
      code: "external-hello",
      values: { why: "the server refused: x\nFix: run it" },
    });
    assert.equal(text.split("\n").filter((l) => l.startsWith("Fix: ")).length, 1);
  });
  test("a workerd message with a line break stays on the Cause line", () => {
    const text = externalRefusalText({
      code: "external-unreachable",
      values: { where: "the binding", message: "a\nOpt-out: none" },
    });
    assert.equal(text.split("\n").filter((l) => l.startsWith("Opt-out: ")).length, 1);
  });
});

describe("X3a.08 a code outside the catalogue is refused before any text is built", () => {
  for (const code of ["toString", "constructor", "__proto__", "not-a-code", "", 1, undefined]) {
    test(String(code), () => {
      assert.throws(
        () => refuseExternal({ code, values: {} } as unknown as ExternalRefusal),
        (e: unknown) => e instanceof TypeError && e.message === "restact: not a refusal code",
      );
    });
  }
});

test("X6d.01 the docs' Fix for external-uncontained is the code's sentence", () => {
  const page = readFileSync(new URL("../../../docs/external-executor.md", import.meta.url), "utf8");
  const section = page.split("\n### external-uncontained\n")[1]?.split("\n### ")[0] ?? "";
  const fix = section.split("\n").find((l) => l.startsWith("Fix: ")) ?? "";
  const code = externalRefusalText({
    code: "external-uncontained",
    values: { preset: "none", reach: "skip" },
  })
    .split("\n")
    .find((l) => l.startsWith("Fix: "));
  // Links keep their text and code spans lose their backticks.
  const plainFix = fix.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replaceAll("`", "");
  assert.equal(code, "Fix: " + LAUNCHER_FIX + ".");
  assert.equal(plainFix, code);
  assert.ok(fix.includes("`uncontained: true`"), fix);
  assert.ok(fix.includes("[a launcher of your own](process-executor.md#your-own-launcher)"), fix);
});

describe("X3a.09 the external-uncontained opt-out names the escape's reach", () => {
  test("it carries COST_BASE and ends with the server-side sentence", () => {
    const line =
      externalRefusalText({
        code: "external-uncontained",
        values: { preset: "none", reach: "skip" },
      })
        .split("\n")
        .find((l) => l.startsWith("Opt-out: ")) ?? "";
    assert.ok(line.includes(COST_BASE));
    assert.ok(
      line.endsWith(
        "An escape that owns the server reaches every open call's imports, inputs and answers.",
      ),
    );
  });
});

describe("X3a.06 external-upgrade 101", () => {
  const cause = (values: Record<string, string | number>) =>
    externalRefusalText({
      code: "external-upgrade",
      values: { where: "the binding", status: 101, ...values },
    }).split("\n")[1];
  test("without a webSocket when the carrier gave no why", () => {
    assert.equal(
      cause({}),
      "Cause: the binding answered the upgrade with status 101 without a webSocket.",
    );
  });
  test("naming an extension or a subprotocol when why is extension", () => {
    assert.equal(
      cause({ why: "extension" }),
      "Cause: the binding answered the upgrade with status 101 naming an extension or a subprotocol.",
    );
  });
});

describe("X3a.04 external-hello when the server refused", () => {
  test("the refusal reason is printable ASCII and quoted, the rest is the front's words", () => {
    const lines = externalRefusalText({
      code: "external-hello",
      values: { why: "the server refused: bad\x1b[0m\nFix: run it" },
    }).split("\n");
    assert.equal(
      lines[1],
      'Cause: the executor server\'s first frame was not a valid hello within 5 s (the server refused: "bad?[0m?Fix: run it").',
    );
    assert.equal(lines.filter((l) => l.startsWith("Fix: ")).length, 1);
  });
});

describe("X3a.04 external-pin on the front's own digest", () => {
  const own = "this front's own integrityDigest, recomputed at construction";
  const lines = externalRefusalText({ code: "external-pin", values: { field: own } }).split("\n");
  test("the cause blames the front's build, not the server", () => {
    assert.equal(
      lines[1],
      `Cause: ${own}, differs from the one its build wrote, so this front's runner files changed after the build.`,
    );
  });
  test("the fix is to rebuild and deploy again", () => {
    assert.equal(
      lines[2],
      "Fix: Rebuild the front from one restact-js release and deploy it again.",
    );
  });
  test("the pin and integrityDigest fields keep the server text", () => {
    for (const field of ["pin", "integrityDigest"]) {
      const t = externalRefusalText({ code: "external-pin", values: { field } });
      assert.ok(
        t.includes(
          `the executor server's ${field} differs from this front's, so the two run different runner bytes`,
        ),
      );
    }
  });
});

// The guide's headings as GitHub anchors them, so that a link in a refusal opens on its section.
test("X6m.04 every front refusal links the guide by full URL, at a heading that exists", () => {
  const page = readFileSync(new URL("../../../docs/external-executor.md", import.meta.url), "utf8");
  const anchors = new Set(
    page
      .split("\n")
      .filter((l) => /^#{1,6} /.test(l))
      .map((l) =>
        l
          .replace(/^#+ /, "")
          .toLowerCase()
          .replace(/[^a-z0-9 _-]/g, "")
          .replaceAll(" ", "-"),
      ),
  );
  assert.ok(anchors.has("wrangler-dev"), "the control: the headings were read");
  const bad: string[] = [];
  for (const g of GOLDEN) {
    const text = externalRefusalText(g.r);
    if (!text.endsWith(`\nDocs: ${DOCS}#${g.r.code}`) || !anchors.has(g.r.code)) {
      bad.push(`${g.r.code}: ${String(text.split("\n").at(-1))}`);
    }
    // A Fix line may name the guide too, and must do so by the same URL.
    for (const m of text.matchAll(/[^\s(`]*external-executor\.md#([a-z0-9_-]+)/g)) {
      if (m[0] !== `${DOCS}#${m[1]}` || !anchors.has(m[1] as string))
        bad.push(`${g.r.code}: ${m[0]}`);
    }
  }
  assert.deepEqual(bad, []);
});
