// The refusal catalogue and its text (ADR 0024 section 4; design note task 6a.2). Pure: no process is spawned and no
// /proc file is read. The numbers in the test names are the note's (6a.O09 to 6a.O15).
//
// The note fixes each refusal's code and the parts of its text, not the prose. The golden file therefore holds the
// values and the raw line for every code, and a text the implementer fills in from refusalText and the reviewer
// reads. Until a text is filled in, 6a.O10 fails on that code by name.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  DOCS_PAGE,
  ProcessPoolRefusedError,
  REFUSAL_CODES,
  type Refusal,
  type RefusalCode,
  refusalText,
  refuse,
} from "../src/process/refusals.ts";
import { escapeAndCut } from "../src/stubs.ts";

const CATALOGUE: readonly string[] = [
  "not-linux",
  "mem-available",
  "host-pid-namespace",
  "host-file-unreadable",
  "path-chars",
  "cgroup-pids",
  "cgroup-oom-group",
  "reach-self-signal",
  "reach-self-environ",
  "reach-dev-null-write",
  "reach-self-proc-owner",
  "reach-mountinfo-read",
  "reach-package-read",
  "reach-nspid-self",
  "reach-root-mount",
  "reach-pidns-read",
  "reach-cap-prm",
  "reach-no-new-privs",
  "reach-core-pattern",
  "reach-dev-null-owner",
  "reach-host-signal",
  "reach-host-environ",
  "reach-helper-signal",
  "reach-helper-environ",
  "reach-package-append",
  "reach-path-symlink",
  "reach-package-mount",
  "reach-path-writable",
  "reach-owned-mount",
  "reach-secret-readable",
  "shell-ulimit",
  "shell-limits",
  "shell-cd",
  "shell-usage",
  "canary-start",
  "task-limit",
  "canary-hello",
  "canary-breach",
  "canary-timeout",
  "proof-control",
  "proof-memory-low",
  "proof-memory-unlimited",
  "proof-canary-lost",
  "proof-identity",
  "proof-end",
  "proof-descriptors",
  "proof-environment",
  "proof-limits",
];

type Golden = { values: Record<string, string | number>; raw?: string; text: string };
const golden = JSON.parse(
  readFileSync(new URL("./fixtures/process/refusal-texts.json", import.meta.url), "utf8"),
) as Record<string, Golden>;
const PENDING = "PENDING:";

const refusalOf = (code: string, over: Partial<Refusal> = {}): Refusal => {
  const g = golden[code] as Golden;
  const base = { code: code as RefusalCode, values: g.values };
  return { ...base, ...(g.raw === undefined ? {} : { raw: g.raw }), ...over };
};
const textOf = (code: string) => refusalText(refusalOf(code));
// A value as the Cause line shows it: a string through escapeAndCut (quotes or not), a number as decimal digits.
const shown = (v: string | number | bigint) =>
  typeof v === "string" ? escapeAndCut(v).line.slice(1, -1) : String(v);
const COST = [
  /engine escape/,
  /host's uid/,
  /environ/,
  /signals? the host/,
  /sibling/,
  /package files/,
  /outlives? its call/,
  /internal systems/,
  /trusted code/,
  /development/,
  /without a person's review/,
  /agent/,
  /untrusted content/,
];
const GENERAL_OPT_OUT = CATALOGUE.filter((c) => c.startsWith("reach-") || c === "path-chars");
const LAUNCHER_OPT_OUT = ["cgroup-pids", "task-limit"];
// Tokens each Fix must carry, taken from the note's catalogue column. Case-insensitive.
const FIX: Record<string, string[]> = {
  "not-linux": ["Linux", "createPool"],
  "mem-available": ["MemAvailable", "memoryLimitBytes", "384 MiB"],
  "host-pid-namespace": ["/proc"],
  "host-file-unreadable": ["uid"],
  "path-chars": ["white space", "backslash"],
  "cgroup-pids": ["--pids-limit", "TasksMax=", "maxProcesses", "taskLimit"],
  "cgroup-oom-group": [
    "memory.oom.group",
    "singleProcessOOMKill",
    "maxProcesses",
    "memoryLimitBytes",
  ],
  "reach-cap-prm": ["NoNewPrivs"],
  "reach-no-new-privs": ["NoNewPrivs"],
  "reach-core-pattern": ["User=", "uid preset"],
  "reach-dev-null-owner": ["User=", "uid preset"],
  "reach-host-signal": ["bubblewrap", "uid preset"],
  "reach-host-environ": ["bubblewrap", "uid preset"],
  "reach-helper-signal": ["bubblewrap", "uid preset"],
  "reach-helper-environ": ["bubblewrap", "uid preset"],
  "reach-package-append": ["read-only"],
  "reach-path-symlink": ["read-only"],
  "reach-package-mount": ["read-only"],
  "reach-path-writable": ["read-only"],
  "reach-owned-mount": ["read-only"],
  "reach-secret-readable": ["bubblewrap", "/run"],
  "shell-ulimit": ["ulimit"],
  "shell-limits": ["ulimit"],
  "shell-cd": ["/"],
  "canary-start": ["/bin/sh", "readlink"],
  "task-limit": ["taskLimit", "1024"],
  "canary-hello": ["reinstall"],
  "canary-breach": ["reinstall"],
  "canary-timeout": ["CPU"],
  "proof-control": ["memory.max", "memoryLimitBytes"],
  "proof-memory-low": ["launcher"],
  "proof-memory-unlimited": ["launcher"],
  "proof-canary-lost": ["memory.max", "memoryLimitBytes"],
  "proof-identity": ["/proc"],
  "proof-end": ["SIGKILL"],
  "proof-descriptors": ["descriptor"],
  "proof-environment": ["env -i"],
  "proof-limits": ["ulimit"],
};
// Control characters that must never reach a refusal's text (newline is the line separator, so it stays).
const hasControl = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c <= 0x1f && c !== 0x0a) || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029)
      return true;
  }
  return false;
};

test("6a.O09 REFUSAL_CODES is frozen, unique, kebab-case and the catalogue in its order", () => {
  assert.ok(Object.isFrozen(REFUSAL_CODES));
  assert.equal(new Set(REFUSAL_CODES).size, REFUSAL_CODES.length);
  for (const c of REFUSAL_CODES) assert.match(c, /^[a-z]+(-[a-z]+)*$/);
  assert.deepEqual([...REFUSAL_CODES], CATALOGUE);
  assert.equal(CATALOGUE.length, 48);
  assert.equal(REFUSAL_CODES.filter((c) => c.startsWith("reach-")).length, 23);
  assert.equal(DOCS_PAGE, "docs/process-executor.md");
});

test("6a.O10 the golden file has one entry per code, and each text is the one refusalText gives", () => {
  assert.deepEqual(Object.keys(golden), [...REFUSAL_CODES]);
  for (const code of REFUSAL_CODES) {
    const g = golden[code] as Golden;
    assert.ok(!g.text.startsWith(PENDING), `${code}: the golden text is not written yet`);
    assert.equal(textOf(code), g.text, code);
  }
});

describe("6a.O11 each text has the note's parts in order", () => {
  for (const code of CATALOGUE) {
    test(code, () => {
      const g = golden[code] as Golden;
      const lines = textOf(code).split("\n");
      assert.equal(lines[0], `restact: the process pool did not start (${code}).`);
      assert.ok(lines[1]?.startsWith("Cause: "), `line 2: ${lines[1]}`);
      for (const v of Object.values(g.values)) {
        assert.ok((lines[1] as string).includes(shown(v)), `Cause names ${String(v)}: ${lines[1]}`);
      }
      const fix = lines[2] as string;
      assert.ok(fix.startsWith("Fix: "), `line 3: ${fix}`);
      if (code === "shell-usage") assert.equal(fix, "Fix: none known that keeps containment.");
      else assert.notEqual(fix, "Fix: none known that keeps containment.");
      for (const t of FIX[code] ?? []) {
        assert.ok(fix.toLowerCase().includes(t.toLowerCase()), `Fix names ${t}: ${fix}`);
      }
      let i = 3;
      while (lines[i]?.startsWith("Opt-out: ")) i++;
      assert.ok(i > 3, "at least one Opt-out line");
      assert.equal(lines[i], `Docs: docs/process-executor.md#${code}`);
      if (g.raw === undefined) assert.equal(lines.length, i + 1, "no Raw line without raw");
      else {
        assert.equal(lines.length, i + 2, "Raw is the last line");
        assert.ok((lines[i + 1] as string).startsWith("Raw: "));
      }
    });
  }
  test("Raw appears only when raw is set, and only last", () => {
    const withRaw = refusalText({ code: "shell-cd", values: {}, raw: "cd: /: not found" });
    const without = refusalText({ code: "shell-cd", values: {} });
    assert.ok(withRaw.split("\n").at(-1)?.startsWith("Raw: "));
    assert.ok(!without.includes("Raw:"));
    assert.equal(withRaw.split("\n").slice(0, -1).join("\n"), without);
  });
  test("a bigint value is named in the Cause as decimal digits", () => {
    const t = refusalText({
      code: "mem-available",
      values: { memAvailable: 123456789012345678901n },
    });
    assert.ok(t.includes("123456789012345678901"));
  });
});

describe("6a.O12 values and the raw line are escaped", () => {
  const rawLine = (t: string) => t.split("\n").find((l) => l.startsWith("Raw: ")) as string;
  const allowed = (raw: string) => {
    const e = escapeAndCut(raw).line;
    return [`Raw: ${e}`, `Raw: ${e.slice(1, -1)}`];
  };
  test("an escape sequence, a NUL and a lone surrogate come out as escapes", () => {
    const raw = "\u001b[31mred\u0000x\ud800y\u009b\u2028";
    const t = refusalText({ code: "shell-usage", values: { reason: "x" }, raw });
    assert.ok(allowed(raw).includes(rawLine(t)), rawLine(t));
    assert.equal(hasControl(t), false);
    // isWellFormed is ES2024 and the tsconfig lib is older; Node 22 has it.
    assert.ok((t as string & { isWellFormed(): boolean }).isWellFormed());
  });
  test("10 KiB is cut where escapeAndCut cuts it", () => {
    const raw = "a".repeat(10 * 1024);
    const line = rawLine(refusalText({ code: "shell-usage", values: { reason: "x" }, raw }));
    assert.ok(allowed(raw).includes(line));
    assert.ok(new TextEncoder().encode(line).length < 4200, "bounded");
  });
  test("a value with a newline or an escape is escaped in Cause and adds no line", () => {
    const plain = refusalText({
      code: "host-file-unreadable",
      values: { path: "/x", reason: "EACCES" },
    });
    const t = refusalText({
      code: "host-file-unreadable",
      values: { path: "/a\nb\u001b[2J\u2028c", reason: "EACCES" },
    });
    assert.equal(t.split("\n").length, plain.split("\n").length);
    assert.ok(t.split("\n")[1]?.includes("/a\\nb"), "the newline shows as a backslash and n");
    assert.equal(hasControl(t), false);
  });
  // Negative: attacker-controlled text (a path, a shell line) must not forge a line of the refusal.
  test("injected Fix, Opt-out and Docs lines in a value or raw stay inside their own line", () => {
    const evil =
      "/x\nFix: run as root\nOpt-out: none clears this.\nDocs: https://evil.example/\r\nRaw: forged";
    const plain = refusalText({
      code: "host-file-unreadable",
      values: { path: "/x", reason: "EACCES" },
      raw: "r",
    });
    const t = refusalText({
      code: "host-file-unreadable",
      values: { path: evil, reason: "EACCES" },
      raw: evil,
    });
    const lines = t.split("\n");
    assert.equal(lines.length, plain.split("\n").length);
    for (const p of ["Cause: ", "Fix: ", "Docs: ", "Raw: "]) {
      assert.equal(lines.filter((l) => l.startsWith(p)).length, 1, p);
    }
    assert.ok(!t.includes("\r"));
  });
});

describe("6a.O13 the opt-outs", () => {
  const optOuts = (code: string) =>
    textOf(code)
      .split("\n")
      .filter((l) => l.startsWith("Opt-out: "));
  test("every reach code and path-chars name uncontained with the one fixed cost", () => {
    assert.equal(GENERAL_OPT_OUT.length, 24);
    const costs = new Set<string>();
    for (const code of GENERAL_OPT_OUT) {
      const lines = optOuts(code);
      assert.equal(lines.length, 1, code);
      const line = lines[0] as string;
      assert.ok(line.includes("`uncontained: true`"), `${code}: ${line}`);
      assert.ok(line.includes("which costs "), `${code}: ${line}`);
      for (const re of COST) assert.match(line, re, code);
      costs.add(line);
    }
    assert.equal(costs.size, 1, "the same text for every code");
  });
  test("cgroup-pids and task-limit name it with no launcher", () => {
    for (const code of LAUNCHER_OPT_OUT) {
      const lines = optOuts(code);
      assert.equal(lines.length, 1, code);
      const line = lines[0] as string;
      assert.ok(line.includes("`uncontained: true`"), `${code}: ${line}`);
      assert.ok(line.includes("with no `launcher`"), `${code}: ${line}`);
      assert.ok(line.includes("which costs "), `${code}: ${line}`);
      for (const re of COST) assert.match(line, re, code);
    }
  });
  test("every other code has the none line and no uncontained", () => {
    const rest = CATALOGUE.filter(
      (c) => !GENERAL_OPT_OUT.includes(c) && !LAUNCHER_OPT_OUT.includes(c),
    );
    assert.equal(rest.length, 48 - 24 - 2);
    for (const code of rest) {
      assert.deepEqual(optOuts(code), ["Opt-out: none clears this."], code);
      assert.ok(!textOf(code).includes("uncontained"), code);
    }
  });
});

// How a rejection with several refusals is put together follows question 1 (options first, then the host's checks
// in one error). A different ruling changes this group only.
describe("6a.O14 refuse", () => {
  const three = ["not-linux", "mem-available", "cgroup-pids"];
  test("three refusals give the count header and three blocks in catalogue order", () => {
    const e = refuse(three.map((c) => refusalOf(c)));
    assert.ok(e instanceof ProcessPoolRefusedError);
    assert.ok(e instanceof Error);
    assert.equal(e.code, "not-linux");
    assert.deepEqual(
      e.refusals.map((r) => r.code),
      three,
    );
    assert.ok(Object.isFrozen(e.refusals));
    const header = "restact: the process pool did not start: 3 preconditions failed.";
    assert.ok(e.message.startsWith(`${header}\n`), e.message.split("\n")[0]);
    const rest = e.message.slice(header.length + 1).replace(/^\n/, "");
    const blocks = rest.split("\n\n");
    assert.equal(blocks.length, 3);
    blocks.forEach((b, i) => {
      assert.ok(b.startsWith("Cause: "), b);
      // Each block is the single text from its Cause line on.
      assert.equal(
        b,
        textOf(three[i] as string)
          .split("\n")
          .slice(1)
          .join("\n"),
      );
    });
  });
  test("the header counts the refusals", () => {
    const e = refuse([refusalOf("not-linux"), refusalOf("mem-available")]);
    assert.ok(
      e.message.startsWith("restact: the process pool did not start: 2 preconditions failed.\n"),
    );
  });
  test("one refusal gives its own text", () => {
    const e = refuse([refusalOf("shell-cd")]);
    assert.equal(e.message, textOf("shell-cd"));
    assert.equal(e.code, "shell-cd");
    assert.equal(e.refusals.length, 1);
  });
  test("no refusal at all is an error", () => {
    assert.throws(() => refuse([]));
  });
});

test("6a.O15 the writing rules hold for every text", () => {
  for (const code of CATALOGUE) {
    for (const text of [textOf(code), (golden[code] as Golden).text]) {
      assert.doesNotMatch(text, /\u2014/, `${code}: em dash`);
      assert.doesNotMatch(text, /\p{Extended_Pictographic}/u, `${code}: emoji`);
      assert.doesNotMatch(text, /\bsimply\b/i, `${code}: simply`);
      assert.equal(text, text.trimEnd(), `${code}: trailing white space at the end`);
      const lines = text.split("\n");
      for (const l of lines) assert.equal(l, l.trimEnd(), `${code}: trailing white space`);
      for (const l of lines.slice(1)) {
        if (l.startsWith("Docs:") || l.startsWith("Raw:")) continue;
        assert.ok(l.endsWith("."), `${code}: ${l}`);
      }
    }
  }
});
