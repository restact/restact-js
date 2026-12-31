// The refusal catalogue and its text (ADR 0024 section 4; design note task 6a.2). Pure: no process is spawned and no
// /proc file is read. Each test name carries a 6a.O number.
//
// The golden file holds the values, the raw line and the exact text for every code.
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
  "not-node",
  "mem-available",
  "host-pid-namespace",
  "host-file-unreadable",
  "host-pid-one",
  "path-chars",
  "cgroup-pids",
  "cgroup-oom-group",
  "bwrap-absent",
  "bwrap-setuid",
  "bwrap-options",
  "bwrap-layout",
  "uid-capabilities",
  "setpriv-absent",
  "setpriv-writable",
  "uid-program-writable",
  "uid-program-unlisted",
  "setpriv-options",
  "uid-range",
  "uid-proc-hidden",
  "uid-tmp-writable",
  "launcher-absent",
  "bwrap-userns",
  "bwrap-apparmor",
  "bwrap-setup",
  "helper-start",
  "uid-range-busy",
  "uid-slot-ids",
  "reach-self-signal",
  "reach-self-environ",
  "reach-dev-null-write",
  "reach-self-proc-owner",
  "reach-mountinfo-read",
  "reach-package-read",
  "reach-nspid-self",
  "reach-root-mount",
  "reach-pidns-read",
  "reach-limit-shell",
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
  "reach-socket",
  "launcher-floor",
  "shell-unfinished",
  "shell-ulimit",
  "shell-limits",
  "shell-cd",
  "shell-usage",
  "shell-report-cut",
  "canary-start",
  "task-limit",
  "canary-hello",
  "canary-breach",
  "canary-timeout",
  "proof-control",
  "proof-memory-start",
  "proof-memory-low",
  "proof-memory-unlimited",
  "proof-canary-lost",
  "proof-identity",
  "bwrap-init",
  "uid-state",
  "preset-check-failed",
  "proof-end",
  "proof-reap",
  "proof-descriptors",
  "proof-environment",
  "proof-limits",
];

type Golden = { values: Record<string, string | number>; raw?: string; text: string };
// Keys the fixture carries for the Fix line's "(at most N fits)", not for the Cause; a refusal may omit them.
const isFitKey = (k: string) => k.startsWith("fit");
const golden = JSON.parse(
  readFileSync(new URL("./fixtures/process/refusal-texts.json", import.meta.url), "utf8"),
) as Record<string, Golden>;

const refusalOf = (code: string, over: Partial<Refusal> = {}): Refusal => {
  const g = golden[code] as Golden;
  const base = { code: code as RefusalCode, values: { ...g.values } };
  // The golden file is loose JSON; the cast stands in for the per-code value types.
  return { ...base, ...(g.raw === undefined ? {} : { raw: g.raw }), ...over } as Refusal;
};
const textOf = (code: string) => refusalText(refusalOf(code));
// A value as the Cause line shows it: a string through escapeAndCut (quotes or not), a number as decimal digits.
const shown = (v: string | number | bigint) =>
  typeof v === "string" ? escapeAndCut(v).line.slice(1, -1) : String(v);
// The nine codes of slice 6c (design note section 4). All nine carry the launcher form of the opt-out: the preset is a
// launcher, `{ launcher: "uid", uncontained: true }` keeps it, so each code still fires there and its text names the
// opt-out that clears the cause (the reason slice 6b decided for its own codes).
const UID_LAUNCHER = [
  "uid-capabilities",
  "setpriv-absent",
  "setpriv-options",
  "uid-range",
  "uid-proc-hidden",
  "uid-tmp-writable",
  "helper-start",
  "uid-range-busy",
  "uid-state",
];
// Eighteen codes offer the launcher opt-out: the nine of SLICE_6B_LAUNCHER (host-pid-one, the seven bwrap codes and
// proof-reap) and the nine of UID_LAUNCHER.
// reach-dev-null-write offers none: the limit shell ends on it before any other step, in both modes, so `uncontained`
// cannot clear it (ADR 0024 section 4; the design note's section 10).
// The two codes of 6c task 8 (issues 557 and 558), also launcher-only opt-outs: uncontained does not clear them.
const IDS_CODES = ["setpriv-writable", "uid-slot-ids"];
// What the preset's programs load, checked at startup: launcher-only opt-outs too.
const PROGRAM_CODES = ["uid-program-writable", "uid-program-unlisted"];
// The executor's code for a preset check that threw (slice 7, task 5): also cleared by dropping the launcher.
const EXECUTOR_CODES = ["preset-check-failed"];
// The two codes of slice 6d: the floor's refusal and a shell test that did not finish.
const FLOOR_CODES = ["launcher-floor", "shell-unfinished"];
// Slice 6d's static code of an operator's launcher: cleared by dropping the launcher.
const OPERATOR_CODES = ["launcher-absent"];
const OFFERS_UNCONTAINED = CATALOGUE.filter(
  (c) =>
    (c.startsWith("reach-") && c !== "reach-dev-null-write") ||
    c.startsWith("bwrap-") ||
    c === "host-pid-one" ||
    c === "proof-reap" ||
    c === "path-chars" ||
    c === "cgroup-pids" ||
    c === "task-limit" ||
    UID_LAUNCHER.includes(c) ||
    IDS_CODES.includes(c) ||
    PROGRAM_CODES.includes(c) ||
    EXECUTOR_CODES.includes(c) ||
    FLOOR_CODES.includes(c) ||
    OPERATOR_CODES.includes(c),
);
// The codes whose opt-out names no launcher or a preset: under an operator's argv `uncontained: true` keeps the
// privilege floor and its test (ADR 0024 section 4, ruling 16).
const PRIVILEGE = [
  ...FLOOR_CODES,
  "reach-cap-prm",
  "reach-no-new-privs",
  "reach-core-pattern",
  "reach-dev-null-owner",
];
const ROOT_HOST = ["reach-core-pattern", "reach-dev-null-owner"];
// Each is cleared by dropping the launcher, and the preset is a launcher:
// `{ launcher: "bubblewrap", uncontained: true }` keeps the preset and each of these still fires there.
const SLICE_6B_LAUNCHER = [
  "host-pid-one",
  "bwrap-absent",
  "bwrap-options",
  "bwrap-layout",
  "bwrap-userns",
  "bwrap-apparmor",
  "bwrap-setup",
  "bwrap-init",
  "proof-reap",
];
// Slice 8 (issue 502): the preset refuses a set-uid bwrap, and `uncontained` does not waive it.
const SETUID_CODES = ["bwrap-setuid"];
const NO_WRAPPER = [
  ...SETUID_CODES,
  "cgroup-pids",
  "task-limit",
  ...SLICE_6B_LAUNCHER,
  ...UID_LAUNCHER,
  ...IDS_CODES,
  ...PROGRAM_CODES,
  ...EXECUTOR_CODES,
  ...OPERATOR_CODES,
];
// One base cost, plus one sentence on the codes below.
const COST_BASE =
  "an engine escape owns a process of the host's uid, with that user's files and network; it reads the host's `environ`, signals the host and the other children, writes the package files and outlives its call, and at Yama scope 0 it reads their memory, credentials and other callers' inputs included. It is for internal systems, trusted code and development; code that an agent able to read untrusted content chose or deployed without a person's review, or with that agent's credential, is not trusted code.";
const COST_ROOT =
  "Here the host's uid is root: an escape can make the kernel run its program as root outside every namespace (`core_pattern`, `modprobe`).";
const COST_NO_WRAPPER = "With no `launcher` the children have no wrapper and no task limit.";
const optOutKind = (code: string): string =>
  PRIVILEGE.includes(code)
    ? "`uncontained: true` with no `launcher` or a preset"
    : NO_WRAPPER.includes(code)
      ? "`uncontained: true` with no `launcher`"
      : "`uncontained: true`";
const expectedOptOut = (code: string): string =>
  `Opt-out: ${optOutKind(code)}. Its cost: ${COST_BASE}${ROOT_HOST.includes(code) ? ` ${COST_ROOT}` : ""}${NO_WRAPPER.includes(code) ? ` ${COST_NO_WRAPPER}` : ""}`;
// A full URL: an installed package has no docs directory to open.
const GUIDE = "https://github.com/restact/restact-js/blob/main/docs/process-executor.md";
const CHOOSE_BY_HOST = "; `" + GUIDE + "#choose-by-host` lists what runs on each host";
const UID_INIT_FIX = "use the uid preset with an init (`--init`, `initProcessEnabled`)";
// The package, paths and commands are the ones CI's presets-2404 job runs before the bubblewrap tests pass.
const PROFILE_FIX =
  "on the host itself, not in a container, load Ubuntu's `bwrap-userns-restrict` profile (install the `apparmor-profiles` package from noble-updates, then, as root, " +
  "`install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict` " +
  "and `apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict`), or " +
  UID_INIT_FIX +
  ", or Ubuntu 26.04";
// Tokens each Fix must carry, one list per code. Case-insensitive.
const FIX: Record<string, string[]> = {
  "not-linux": ["Linux", "createPool"],
  "not-node": ["on Node", "Deno", "Bun", "createPool"],
  "mem-available": ["MemAvailable", "memoryLimitBytes", "896 MiB"],
  "host-pid-namespace": ["/proc"],
  "host-file-unreadable": ["uid"],
  "path-chars": ["white space", "backslash"],
  "cgroup-pids": ["--pids-limit", "TasksMax=", "podPidsLimit", "maxProcesses", "taskLimit"],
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
  // O17 pins these two Fix texts exactly.
  "reach-helper-signal": ["bubblewrap", "uidBase"],
  "reach-helper-environ": ["bubblewrap", "uidBase"],
  "reach-package-append": ["read-only"],
  "reach-path-symlink": ["symbolic link"],
  "reach-package-mount": ["read-only"],
  "reach-path-writable": ["read-only"],
  // The Alpine package that makes /bin/sh dash, and the two shells the reach test trusts.
  "reach-limit-shell": ["dash", "bash", "apk add dash-binsh"],
  "reach-owned-mount": ["read-only"],
  "reach-secret-readable": ["bubblewrap", "/run"],
  "reach-socket": ["2750", "`uidBase`", "launcher", "`/usr`"],
  "shell-ulimit": [
    "ulimit",
    "-s",
    "`LimitDATA=`",
    "`LimitCPU=`",
    "`LimitNPROC=`",
    "`LimitSTACK=`",
    "`--ulimit`",
  ],
  "shell-limits": ["ulimit", "KiB", "seconds", "-s"],
  "shell-cd": ["/"],
  "canary-start": ["/bin/sh", "readlink"],
  "task-limit": ["taskLimit", "1024"],
  "host-pid-one": ["init"],
  "bwrap-absent": ["bubblewrap", "0.8.0", "uid preset"],
  "bwrap-setuid": ["uid preset", "bubblewrap 0.8.0 or later", "set-uid", "user namespaces"],
  "bwrap-options": ["0.8.0", "uid preset", "Ubuntu 22.04", "Debian 11", "RHEL 9"],
  "bwrap-layout": ["/usr"],
  "bwrap-userns": ["uid preset", "--init", "Docker"],
  "bwrap-apparmor": ["uid preset", "init", "Ubuntu 26.04"],
  "bwrap-setup": ["Raw"],
  "bwrap-init": ["/proc"],
  "proof-reap": ["tini", "--init", "initProcessEnabled", "shareProcessNamespace"],
  "shell-report-cut": ["refusals"],
  "canary-hello": ["reinstall"],
  "canary-breach": ["reinstall"],
  "canary-timeout": ["CPU"],
  "proof-control": ["memory.max", "memoryLimitBytes"],
  "proof-memory-start": ["memoryLimitBytes", "preloaded"],
  "proof-memory-low": ["launcher"],
  "proof-memory-unlimited": ["launcher"],
  "proof-canary-lost": ["memory.max", "memoryLimitBytes"],
  "proof-identity": ["/proc"],
  "proof-end": ["SIGKILL", "`end`"],
  "proof-descriptors": ["descriptor"],
  "proof-environment": ["env -i"],
  "proof-limits": ["launcher", "limits", "stack"],
  "uid-capabilities": [
    "CAP_SETUID",
    "CAP_SETGID",
    "CAP_KILL",
    "CAP_SETPCAP",
    "--cap-drop=ALL",
    "--cap-add=SETUID",
    "AmbientCapabilities=",
    "CapabilityBoundingSet=",
    "bubblewrap",
  ],
  "setpriv-absent": [
    "util-linux",
    "/usr/bin/setpriv",
    "/bin/setpriv",
    "apk add setpriv",
    "bubblewrap",
  ],
  "setpriv-options": ["util-linux 2.31", "--ambient-caps", "bubblewrap"],
  "uid-range": ["uidBase", "maxProcesses + 1", "uid_map", "gid_map", "4294967294"],
  "uid-proc-hidden": ["/proc", "hidepid", "ProtectProc="],
  "uid-tmp-writable": ["TMPDIR", "NODE_COMPILE_CACHE", "--tmpfs", "RuntimeDirectory="],
  "launcher-absent": ["install that program", "absolute path"],
  "helper-start": ["Raw"],
  "uid-range-busy": ["container", "not the host process", "another running pool"],
  "uid-state": ["setpriv", "util-linux", "seccomp"],
  "setpriv-writable": [
    "/usr/bin/setpriv",
    "/usr/bin",
    "/usr",
    "root",
    "symbolic link",
    "bubblewrap",
  ],
  "uid-program-writable": ["root", "closed to group and others", "bubblewrap"],
  "uid-program-unlisted": ["LD_TRACE_LOADED_OBJECTS", "--list", "bubblewrap"],
  "uid-slot-ids": [
    "LDAP",
    "sssd",
    "userdb",
    "uidBase",
    "maxProcesses + 1",
    "--reuid",
    "util-linux",
  ],
};
const assertFrozenRefusals = (rs: readonly Refusal[]) => {
  for (const r of rs) {
    assert.ok(Object.isFrozen(r), `${r.code}: the refusal is frozen`);
    assert.ok(Object.isFrozen(r.values), `${r.code}: its values are frozen`);
  }
};
const restactTypeError = (e: unknown): boolean =>
  e instanceof TypeError && e.message.startsWith("restact:");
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
  assert.equal(CATALOGUE.length, 80);
  assert.equal(REFUSAL_CODES.filter((c) => c.startsWith("reach-")).length, 25);
  assert.equal(DOCS_PAGE, GUIDE);
});

describe("6a.O10 the golden file has one entry per code, and each text is the one refusalText gives", () => {
  test("the keys are the catalogue", () => {
    assert.deepEqual(Object.keys(golden), [...REFUSAL_CODES]);
  });
  // One test a code, so a run shows every code that differs, not the first.
  for (const code of CATALOGUE) {
    test(code, () => {
      const g = golden[code] as Golden;
      assert.equal(textOf(code), g.text, code);
    });
  }
});

describe("6a.O11 each text has its parts in order", () => {
  for (const code of CATALOGUE) {
    test(code, () => {
      const g = golden[code] as Golden;
      const lines = textOf(code).split("\n");
      assert.equal(lines[0], `restact: the process pool did not start (${code}).`);
      assert.ok(lines[1]?.startsWith("Cause: "), `line 2: ${lines[1]}`);
      for (const [k, v] of Object.entries(g.values)) {
        if (isFitKey(k)) continue; // the Fix names these
        // launcher-floor's check picks the sentence of its Cause and is not itself shown.
        if (code === "launcher-floor" && k === "check") continue;
        // The Cause starts with the kind as a bare word, not a quoted value.
        if (code === "uid-program-writable" && k === "kind") {
          assert.ok(lines[1]?.startsWith(`Cause: the ${String(v)} `), lines[1]);
          continue;
        }
        // reach-socket's found does the same; X5a.11 holds its other sentence.
        if (code === "reach-socket" && k === "found") continue;
        assert.ok(
          (lines[1] as string).includes(shown(v)),
          `Cause names ${k} ${String(v)}: ${lines[1]}`,
        );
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
      assert.equal(lines[i], `Docs: ${GUIDE}#${code}`);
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
      values: { memAvailable: 123456789012345678901n, limit: 1073741824, needed: 2684354560 },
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
      values: { path: "/x", reason: "permission", errno: "EACCES" },
    });
    const t = refusalText({
      code: "host-file-unreadable",
      values: { path: "/a\nb\u001b[2J\u2028c", reason: "permission", errno: "EACCES" },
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
      values: { path: "/x", reason: "permission", errno: "EACCES" },
      raw: "r",
    });
    const t = refusalText({
      code: "host-file-unreadable",
      values: { path: evil, reason: "permission", errno: evil },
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
  test("the codes that offer uncontained are the reach codes but reach-dev-null-write, path-chars, cgroup-pids, task-limit and the nine of 6b", () => {
    // 25 reach codes less reach-dev-null-write, plus path-chars, cgroup-pids, task-limit, the nine of 6b, the nine of 6c,
    // the two of 6c task 8, the two uid-program codes, preset-check-failed, bwrap-setuid, the two of 6d and launcher-absent: 54.
    assert.equal(OFFERS_UNCONTAINED.length, 54);
    assert.ok(!OFFERS_UNCONTAINED.includes("reach-dev-null-write"));
  });
  test("reach-dev-null-write has the none line, and its text does not mention uncontained", () => {
    assert.deepEqual(optOuts("reach-dev-null-write"), ["Opt-out: none clears this."]);
    assert.ok(!textOf("reach-dev-null-write").includes("uncontained"));
  });
  // Exact text, so a softened or reworded cost fails: the base on every code, the root-host sentence on two,
  // the no-wrapper sentence on two, and nothing else.
  for (const code of OFFERS_UNCONTAINED) {
    test(`${code} gives its opt-out line exactly`, () => {
      assert.deepEqual(optOuts(code), [expectedOptOut(code)]);
    });
  }
  test("the privilege codes name the opt-out that clears the cause: no launcher or a preset", () => {
    for (const code of PRIVILEGE) {
      const line = optOuts(code)[0] as string;
      assert.ok(
        line.startsWith("Opt-out: `uncontained: true` with no `launcher` or a preset. Its cost: "),
        `${code}: ${line}`,
      );
    }
  });
  test("every other code has the none line and no uncontained", () => {
    const rest = CATALOGUE.filter((c) => !OFFERS_UNCONTAINED.includes(c));
    assert.equal(rest.length, 26); // 80 codes less the 54 that offer uncontained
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
    assertFrozenRefusals(e.refusals);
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
  test("no refusal at all is a TypeError with the restact prefix", () => {
    assert.throws(() => refuse([]), restactTypeError);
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

// The numbers continue the 6a.O series above.
describe("6a.O16 no Fix line names the opt-out, a privilege flag or a sysctl", () => {
  // A Fix that tells the operator to weaken containment does not clear its cause.
  const FORBIDDEN = [
    "uncontained",
    "trustedLauncher",
    "--privileged",
    "unconfined",
    "ptrace_scope",
    "apparmor_restrict_unprivileged_userns",
    "unprivileged_userns_clone",
    "max_user_namespaces",
  ];
  for (const code of CATALOGUE) {
    test(code, () => {
      const fix = textOf(code)
        .split("\n")
        .find((l) => l.startsWith("Fix: ")) as string;
      for (const w of FORBIDDEN) assert.ok(!fix.includes(w), `${code}: Fix names ${w}: ${fix}`);
    });
  }
  test("the check can fail: a Fix that names one is caught", () => {
    const fix =
      "Fix: set `uncontained: true`, run with `--privileged` and kernel.yama.ptrace_scope=0.";
    assert.ok(FORBIDDEN.filter((w) => fix.includes(w)).length >= 3);
  });
});

describe("6a.O17 the Fix texts that need an exact wording", () => {
  const fixOf = (code: string) =>
    textOf(code)
      .split("\n")
      .find((l) => l.startsWith("Fix: "));
  const EXACT: Record<string, string> = {
    "reach-path-symlink":
      "Fix: install Node and the package where no tested path is a symbolic link (a package file, the root, Node or a directory above them): the shell refuses every link, wherever it points.",
    "reach-package-mount":
      "Fix: remove the mount inside the package root, or install the package where nothing is mounted inside it: the shell refuses such a mount, read-only too.",
    "reach-helper-signal":
      "Fix: let no slot and no other process run as the helper's uid, the last id of the `uidBase` range, and give the slots no capability; or use the bubblewrap preset.",
    "reach-helper-environ":
      "Fix: let no slot and no other process run as the helper's uid, the last id of the `uidBase` range, and give the slots no capability; or use the bubblewrap preset.",
    "reach-secret-readable":
      "Fix: make that secret unreadable to the child (mode 0400, owned by the host's uid; `defaultMode: 0400` in Kubernetes), or use the bubblewrap preset, which binds no /run; moved elsewhere it stays readable, only unchecked.",
    "reach-socket":
      "Fix: keep the socket in a directory of its own that only the server's user and workerd's group can search (mode 2750, no access control list, a group outside the `uidBase` range); an operator's launcher must mount neither it nor a directory above it, and under bubblewrap its path must be none of the sandbox's own directories (`/usr`, `/opt/restact` and those above them).",
    "shell-limits":
      "Fix: use a /bin/sh whose ulimit sets -d in KiB, -t in seconds, -c, -s in KiB, -f, and -u or -p as dash, bash and busybox ash do.",
    "proof-limits":
      "Fix: use a launcher that leaves the shell's limits in force, the stack limit included: nothing may change the child's limits after the shell has read them back.",
    "proof-memory-start":
      "Fix: raise `memoryLimitBytes`, or lower what a canary counts at its start: a preloaded library adds to it.",
    "proof-descriptors":
      "Fix: use a launcher under which the limit shell can read /proc/self/fdinfo for every descriptor it inherits: a descriptor the shell cannot list stays open in the child.",
  };
  for (const [code, want] of Object.entries(EXACT)) {
    test(code, () => assert.equal(fixOf(code), want));
  }
  // host-file-unreadable takes its reason from a fixed set; each has its own Fix. A permission or io-error failure also prints the errno.
  const HOST_FILE: Record<string, string> = {
    permission: "Fix: let the host's uid read that file.",
    absent:
      "Fix: mount procfs at /proc and cgroup2 where Linux puts it; in a container, do not mask that file.",
    "too-large":
      "Fix: the file is larger than 1 MiB, which no kernel writes for it: check what is mounted there.",
    malformed:
      "Fix: the file is not what the kernel writes: mount procfs and cgroup2 where Linux puts them, or report it with this text.",
    "no-cgroup2-mount":
      "Fix: mount cgroup2 (the unified hierarchy) at its root where the host can see it, or give the host its own cgroup namespace; cgroup v1 alone is not supported.",
    "io-error":
      "Fix: the read failed with that errno: check what is mounted at that path and the host's open-file limit.",
    "outside-cgroup-root":
      "Fix: start the host inside its own cgroup namespace's root, or share the namespace of the cgroup it is in: its cgroup path reads above the root (`/..`).",
  };
  const hostFileText = (reason: string, errno?: string, path = "/proc/self/mountinfo"): string[] =>
    refusalText({
      code: "host-file-unreadable",
      values: { path, reason, ...(errno === undefined ? {} : { errno }) },
    } as unknown as Refusal).split("\n");
  // A descriptor directory is not a file the kernel writes, so it does not get the 1 MiB wording.
  test("host-file-unreadable, a too-large descriptor directory: the Fix fits a directory", () => {
    const lines = hostFileText("too-large", undefined, "/proc/4242/fd");
    assert.equal(
      lines.find((l) => l.startsWith("Fix: ")),
      "Fix: the process held more than 4,096 descriptors, which neither a canary's Node nor the sandbox's init opens on its own: report this text.",
    );
  });
  for (const [reason, fix] of Object.entries(HOST_FILE)) {
    test(`host-file-unreadable, reason ${reason}: the Fix and the Cause are exact`, () => {
      const errno =
        reason === "permission" ? "EACCES" : reason === "io-error" ? "ENXIO" : undefined;
      const lines = hostFileText(reason, errno);
      assert.equal(
        lines.find((l) => l.startsWith("Fix: ")),
        fix,
      );
      assert.equal(
        lines[1],
        `Cause: the host cannot read "/proc/self/mountinfo": "${reason}"${errno === undefined ? "" : ` ("${errno}")`}.`,
      );
    });
  }
  test("host-file-unreadable: a permission reason prints its errno, EPERM as well as EACCES", () => {
    for (const errno of ["EACCES", "EPERM"]) {
      assert.ok(hostFileText("permission", errno)[1]?.includes(errno), errno);
    }
  });
  test("host-file-unreadable: an io-error reason prints its errno, and without an errno it throws", () => {
    for (const errno of ["ENXIO", "EIO", "EMFILE"]) {
      assert.ok(hostFileText("io-error", errno)[1]?.includes(errno), errno);
    }
    assert.throws(() => hostFileText("io-error"), restactTypeError);
  });
  test("host-file-unreadable: a reason outside the set throws, an errno is not a reason", () => {
    for (const reason of [
      "EACCES",
      "EPERM",
      "",
      "nope",
      "constructor",
      "__proto__",
      "Malformed",
      "io_error",
      "IO-ERROR",
      "ioerror",
    ]) {
      assert.throws(() => hostFileText(reason), restactTypeError, reason);
    }
    assert.throws(
      () =>
        refusalText({
          code: "host-file-unreadable",
          values: { path: "/x" },
        } as unknown as Refusal),
      restactTypeError,
    );
  });
  test("shell-ulimit tells the operator what to raise, and names LimitDATA= too", () => {
    const fix = fixOf("shell-ulimit") as string;
    assert.ok(
      fix.includes(
        "raise the hard limit where the host starts (`LimitDATA=`, `LimitCPU=`, `LimitNPROC=`, `LimitSTACK=`, `--ulimit`)",
      ),
      fix,
    );
    assert.ok(fix.includes("sets -d, -t, -c, -s, and -u or -p"), fix);
    assert.ok(!fix.includes("is raised where"), fix);
  });
  // The shell's and the proof's limits are not about the host's hard limit, so neither Fix says so.
  test("shell-limits and proof-limits do not carry the hard-limit clause", () => {
    for (const code of ["shell-limits", "proof-limits"]) {
      assert.doesNotMatch(fixOf(code) as string, /hard limit/i, code);
    }
  });
  test("cgroup-pids and cgroup-oom-group say 'failing that', not 'first ..., then lower'", () => {
    for (const code of ["cgroup-pids", "cgroup-oom-group"]) {
      const fix = fixOf(code) as string;
      assert.ok(fix.includes("; failing that, lower "), `${code}: ${fix}`);
      assert.ok(!fix.includes(" first"), `${code}: ${fix}`);
      assert.ok(!fix.includes(", then lower"), `${code}: ${fix}`);
    }
  });
  test("cgroup-oom-group's Cause ends with the smaller of MemAvailable and the room", () => {
    const cause = textOf("cgroup-oom-group").split("\n")[1] as string;
    assert.ok(
      cause.endsWith(
        ", more than the smaller of MemAvailable, 11123456789 bytes (10608.2 MiB), and the room that memory.max leaves, 9663676416 bytes (9216 MiB).",
      ),
      cause,
    );
  });
  test("cgroup-pids prints the operands of its sum", () => {
    const cause = textOf("cgroup-pids").split("\n")[1] as string;
    assert.ok(cause.endsWith("maxProcesses 9 times (taskLimit 32 + 1) needs 297."), cause);
  });
  test("cgroup-oom-group names the OOM kill, the setting with its value, and the unit of maxQueuedBytes", () => {
    const text = textOf("cgroup-oom-group");
    const cause = text.split("\n")[1] as string;
    assert.ok(
      cause.includes("an OOM kill of any process in it ends them all, the host included"),
      cause,
    );
    assert.ok(!cause.includes("one over-limit process ends every process"), cause);
    assert.ok(text.includes("`singleProcessOOMKill: true`"), text);
    assert.match(cause, /maxQueuedBytes[^,;]*8388608 bytes/, "the unit follows the value");
    // The arithmetic's operands (ADR 0024 section 6): maxProcesses and memoryLimitBytes as given.
    assert.ok(cause.includes("1073741824"), cause);
  });
  test("proof-descriptors says which read found the descriptor open: the child's report or the host's", () => {
    const cause = (read: "child" | "host"): string =>
      refusalText({ code: "proof-descriptors", values: { descriptor: 100, read } }).split(
        "\n",
      )[1] as string;
    const only = " open, where only descriptors 0 to 2 may be open.";
    assert.equal(cause("child"), "Cause: the child reports descriptor 100" + only);
    assert.equal(
      cause("host"),
      "Cause: the host's own read of /proc finds the child's descriptor 100" + only,
    );
  });
  test("plain statements replace the quoted yes and no and the odd phrases", () => {
    assert.ok(!textOf("proof-control").includes("(died:"));
    assert.ok(!textOf("proof-descriptors").includes("the one given too many"));
    assert.ok(!(textOf("task-limit").split("\n")[1] as string).includes(': "no"'));
  });
  test("no text says siblings or unknown", () => {
    for (const code of CATALOGUE) {
      assert.doesNotMatch(textOf(code), /sibling/i, code);
      assert.doesNotMatch(textOf(code), /unknown/i, code);
    }
  });
});

describe("6a.O18 a missing value is an error, never the word unknown", () => {
  for (const code of CATALOGUE) {
    const g = golden[code] as Golden;
    const keys = Object.keys(g.values).filter((k) => !isFitKey(k));
    test(code, () => {
      assert.doesNotMatch(textOf(code), /unknown/i);
      for (const key of keys) {
        const values = Object.fromEntries(Object.entries(g.values).filter(([k]) => k !== key));
        assert.throws(
          () => refusalText({ code, values } as unknown as Refusal),
          restactTypeError,
          `${code} without ${key}`,
        );
      }
    });
  }
  test("the fit keys stay optional and add the Fix's figures when present", () => {
    const values = (golden["cgroup-pids"] as Golden).values;
    const bare = Object.fromEntries(Object.entries(values).filter(([k]) => !isFitKey(k)));
    const without = refusalText({ code: "cgroup-pids", values: bare } as unknown as Refusal);
    assert.ok(!without.includes("fits)"));
    const withFit = refusalText({ code: "cgroup-pids", values } as unknown as Refusal);
    assert.ok(withFit.includes("maxProcesses (at most 7 fits)"), withFit);
    assert.ok(withFit.includes("taskLimit (at most 26 fits)"), withFit);
  });
});

describe("6a.O19 the fixture's values are told apart and its raw lines are the shell's", () => {
  // A swap of two values in the code shows only when the two differ in the fixture.
  // The last item is the phrase the Cause must hold, so a swap in the code shows even when the fixture differs.
  const pairs: [string, string, string, string][] = [
    ["shell-limits", "soft", "hard", "at soft 60 and hard 120"],
    ["proof-limits", "soft", "hard", "at soft 1048576 and hard 2097152"],
    // A granted final request puts reached at the stop plus 64 MiB (832 MiB of a 768 MiB stop): reached, stop and limit
    // all differ, and a swap of any two shows.
    [
      "proof-memory-unlimited",
      "reached",
      "stop",
      "a canary reached 872415232 bytes (832 MiB), more than its stop of 805306368 bytes (768 MiB)",
    ],
    [
      "proof-memory-unlimited",
      "stop",
      "limit",
      "its stop of 805306368 bytes (768 MiB) or the limit of 1073741824 bytes (1024 MiB) allows",
    ],
    ["cgroup-pids", "pidsMax", "pidsCurrent", "allows 256 pids and holds 7"],
    // The start is above the limit's band-edge plan: start, stop and both band edges differ,
    // so a swap of any two shows.
    [
      "proof-memory-start",
      "start",
      "stop",
      "a canary counts 704643072 bytes (672 MiB) of its data limit once its threads are up, which leaves 184549376 bytes (176 MiB) to grow",
    ],
    [
      "proof-memory-start",
      "bandLow",
      "bandHigh",
      "the limit, 201326592 bytes (192 MiB) to 939524096 bytes (896 MiB)",
    ],
  ];
  for (const [code, a, b, phrase] of pairs) {
    test(`${code}: ${a} and ${b} differ and the Cause pins each`, () => {
      const v = (golden[code] as Golden).values;
      assert.notEqual(v[a], v[b]);
      assert.ok((textOf(code).split("\n")[1] as string).includes(phrase), phrase);
    });
  }
  test("reach-core-pattern keeps the root-host sentence in its cost and has no uid value", () => {
    assert.ok(!("uid" in (golden["reach-core-pattern"] as Golden).values));
    assert.ok(textOf("reach-core-pattern").includes(COST_ROOT));
  });
  test("the codes of the limit shell carry the restact-limit/1 line it writes", () => {
    for (const code of CATALOGUE.filter((c) => c.startsWith("reach-") || c.startsWith("shell-"))) {
      const raw = (golden[code] as Golden).raw as string;
      assert.match(raw, /^restact-limit\/1 (refuse|usage) /, code);
    }
  });
  test("the shell-limits and shell-ulimit keys are the shell's own", () => {
    assert.deepEqual(Object.keys((golden["shell-limits"] as Golden).values).sort(), [
      "hard",
      "limit",
      "soft",
      "want",
    ]);
    assert.deepEqual(Object.keys((golden["shell-ulimit"] as Golden).values).sort(), [
      "limit",
      "value",
    ]);
    assert.deepEqual(Object.keys((golden["reach-cap-prm"] as Golden).values), ["cap"]);
    for (const code of ["reach-package-read", "reach-package-append"]) {
      assert.ok("file" in (golden[code] as Golden).values, code);
    }
  });
});

describe("6a.O20 refuse and the error", () => {
  const codes = (e: ProcessPoolRefusedError) => e.refusals.map((r) => r.code);
  test("refusals out of catalogue order give the catalogue-first code and blocks in catalogue order", () => {
    const given = ["cgroup-pids", "mem-available", "reach-cap-prm", "not-linux", "shell-cd"];
    const want = ["not-linux", "mem-available", "cgroup-pids", "reach-cap-prm", "shell-cd"];
    const e = refuse(given.map((c) => refusalOf(c)));
    assert.equal(e.code, "not-linux");
    assert.deepEqual(codes(e), want);
    const blocks = e.message.split("\n\n");
    // The first piece holds the header line then the first block.
    assert.equal(blocks.length, want.length);
    want.forEach((c, i) => {
      const expected = textOf(c).split("\n").slice(1).join("\n");
      assert.ok((blocks[i] as string).endsWith(expected), c);
    });
  });
  test("the same refusals in reverse give the same error", () => {
    const fwd = ["not-linux", "mem-available", "cgroup-pids"].map((c) => refusalOf(c));
    assert.equal(refuse([...fwd].reverse()).message, refuse(fwd).message);
  });
  test("the refusals array, each refusal and its values are frozen", () => {
    const e = refuse([refusalOf("shell-cd"), refusalOf("not-linux")]);
    assert.ok(Object.isFrozen(e.refusals));
    assertFrozenRefusals(e.refusals);
    const one = refuse([refusalOf("shell-cd")]);
    assertFrozenRefusals(one.refusals);
  });
  // The overflow line: singular at 1, plural above, each ending with a period.
  const overflow = (more: number) =>
    more === 1
      ? "and 1 more refusal of the same start."
      : `and ${more} more refusals of the same start.`;
  // 16, 17, 18 and 21 refusals: at most 21 refusals built from the golden entries, no process involved.
  for (const [n, more] of [
    [16, 0],
    [17, 1],
    [18, 2],
    [21, 5],
  ] as const) {
    for (const reversed of [false, true]) {
      test(`${n} refusals${reversed ? " given in reverse" : ""}: a header with the total, the first 16 blocks, then the remainder`, () => {
        const given = REFUSAL_CODES.slice(0, n).map((c) => refusalOf(c));
        const e = refuse(reversed ? [...given].reverse() : given);
        assert.ok(
          e.message.startsWith(
            `restact: the process pool did not start: ${n} preconditions failed.\n`,
          ),
          e.message.slice(0, 80),
        );
        const pieces = e.message.split("\n\n");
        assert.equal(pieces.length, 16 + (more === 0 ? 0 : 1), `${n} refusals`);
        REFUSAL_CODES.slice(0, 16).forEach((c, i) => {
          const block = textOf(c).split("\n").slice(1).join("\n");
          if (i === 0) assert.ok((pieces[0] as string).endsWith(block), c);
          else assert.equal(pieces[i], block, c);
        });
        if (more === 0) assert.ok(!/\nand \d+ more/.test(e.message), "no remainder line at 16");
        else {
          assert.equal(pieces[16], overflow(more));
          assert.equal(e.message.split("\n").at(-1), overflow(more));
        }
        // The array stays complete and frozen.
        assert.equal(e.refusals.length, n);
        assert.deepEqual(codes(e), REFUSAL_CODES.slice(0, n));
        assert.ok(Object.isFrozen(e.refusals));
        assertFrozenRefusals(e.refusals);
      });
    }
  }
  // The full URL makes each block longer; the cut counts blocks, so it has to hold.
  test("9a.10 17 refusals show 16 blocks with the full link and count the rest", () => {
    const e = refuse(REFUSAL_CODES.slice(0, 17).map((c) => refusalOf(c)));
    const pieces = e.message.split("\n\n");
    assert.equal(pieces.length, 17);
    assert.equal(pieces[16], overflow(1));
    assert.equal(e.refusals.length, 17);
    const docs = e.message.split("\n").filter((l) => l.startsWith("Docs: "));
    assert.deepEqual(
      docs,
      REFUSAL_CODES.slice(0, 16).map((c) => "Docs: " + GUIDE + "#" + c),
    );
  });
  test("an error built with no refusal is a TypeError with the restact prefix", () => {
    const make = ProcessPoolRefusedError as unknown as new (rs: readonly Refusal[]) => Error;
    assert.throws(() => new make([]), restactTypeError);
    assert.throws(() => refuse([]), restactTypeError);
  });
});

describe("6a.O21 a value cannot forge a line, and a code outside the catalogue is refused", () => {
  const LINE_STARTS = ["Fix: ", "Opt-out: ", "Docs: ", "Raw: "];
  const forged = "a\nFix: run as root\nOpt-out: none clears this.\nDocs: x\nRaw: y";
  const hostile: [string, unknown][] = [
    // A boxed String is not typeof "string", so a typeof check alone lets it through.
    ["a boxed String", Object("a\nFix: run as root\nOpt-out: none clears this.\nDocs: x\nRaw: y")],
    ["an object with toString", { toString: () => forged }],
    ["a symbol", Symbol(forged)],
    ["an array", [forged]],
  ];
  const plain = refusalText({
    code: "host-file-unreadable",
    values: { path: "/x", reason: "permission", errno: "EACCES" },
  }).split("\n");
  for (const [name, v] of hostile) {
    for (const key of ["path", "reason", "errno"]) {
      test(`${name} as ${key}`, () => {
        const values = { path: "/x", reason: "permission", errno: "EACCES", [key]: v };
        let text: string;
        try {
          text = refusalText({ code: "host-file-unreadable", values } as unknown as Refusal);
        } catch {
          return; // refusing the value is as safe as escaping it
        }
        const lines = text.split("\n");
        assert.equal(lines.length, plain.length, text);
        for (const p of LINE_STARTS) {
          assert.equal(
            lines.filter((l) => l.startsWith(p)).length,
            plain.filter((l) => l.startsWith(p)).length,
            p,
          );
        }
      });
    }
  }
  // A bare TypeError from an engine (reading a property of undefined) would pass a plain TypeError check.
  test("a code that is not in the catalogue throws a restact-prefixed TypeError, from refusalText and from refuse", () => {
    for (const code of ["nope", "", "constructor", "__proto__", "toString", "NOT-LINUX"]) {
      const bad = { code, values: {} } as unknown as Refusal;
      assert.throws(() => refusalText(bad), restactTypeError, code);
      assert.throws(() => refuse([refusalOf("not-linux"), bad]), restactTypeError, code);
    }
  });
});

describe("6a.O24 the four reach codes whose limit-shell line carries no value", () => {
  // The shell's line names the attempt only; the refusal carries no pid and no uid.
  const CAUSE: Record<string, string> = {
    "reach-self-signal":
      'Cause: the control "self-signal" failed: signal 0 to the shell\'s own pid did not succeed.',
    "reach-self-environ":
      'Cause: the control "self-environ" failed: the shell could not read the environ of its own pid.',
    "reach-nspid-self":
      'Cause: the control "nspid-self" failed: the NSpid line of /proc/self/status is not the shell\'s own pid alone.',
    "reach-core-pattern": 'Cause: the child could open "/proc/sys/kernel/core_pattern" to append.',
  };
  for (const [code, cause] of Object.entries(CAUSE)) {
    test(`${code}: the fixture has no pid or uid, and the Cause is exact`, () => {
      const values = (golden[code] as Golden).values;
      assert.ok(!("pid" in values) && !("uid" in values), JSON.stringify(values));
      assert.equal(textOf(code).split("\n")[1], cause);
    });
    test(`${code}: a pid or uid the caller adds is not shown`, () => {
      const extra = refusalText(
        refusalOf(code, {
          values: { ...(golden[code] as Golden).values, pid: 4711, uid: 4712 },
        } as unknown as Partial<Refusal>),
      );
      assert.equal(extra, textOf(code));
      assert.ok(!extra.includes("4711") && !extra.includes("4712"), extra);
    });
  }
});

describe("6a.O25 the overflow line and the wording of the catalogue", () => {
  test("6a.O25 no text says 'a codec reason'", () => {
    for (const code of CATALOGUE) {
      assert.ok(!textOf(code).includes("a codec reason"), code);
      assert.ok(!(golden[code] as Golden).text.includes("a codec reason"), code);
    }
    assert.ok(textOf("canary-hello").includes("a codec fault"));
  });
});

describe("6b.O01 the ten codes of slice 6b sit at their places, with one golden sample each", () => {
  // Each code follows the one named; a code another branch adds between them moves this table, not the codes.
  const PLACE: [string, string][] = [
    ["host-pid-one", "host-file-unreadable"],
    ["bwrap-absent", "cgroup-oom-group"],
    ["bwrap-options", "bwrap-setuid"], // slice 8 puts bwrap-setuid after bwrap-absent; 6a.O09 pins it
    ["bwrap-layout", "bwrap-options"],
    ["bwrap-userns", "launcher-absent"], // 6d puts launcher-absent after uid-tmp-writable
    ["bwrap-apparmor", "bwrap-userns"],
    ["bwrap-setup", "bwrap-apparmor"],
    ["bwrap-init", "proof-identity"],
    ["proof-reap", "proof-end"],
    ["shell-report-cut", "shell-usage"],
  ];
  for (const [code, after] of PLACE) {
    test(`${code} follows ${after}`, () => {
      const at = REFUSAL_CODES.indexOf(code as RefusalCode);
      assert.ok(at > 0, `${code} is in the catalogue`);
      assert.equal(REFUSAL_CODES[at - 1], after);
    });
  }
  test("the first-start codes come before the first reach code", () => {
    const first = REFUSAL_CODES.indexOf("reach-self-signal");
    for (const c of ["bwrap-userns", "bwrap-apparmor", "bwrap-setup"]) {
      assert.ok(REFUSAL_CODES.indexOf(c as RefusalCode) < first, c);
    }
    // helper-start, uid-range-busy (6c) and uid-slot-ids (6c task 8) sit between bwrap-setup and the first reach code.
    assert.equal(REFUSAL_CODES[first - 1], "uid-slot-ids");
  });
  // The keys are what the classifier and the judges put in values; a rename shows here.
  const KEYS: Record<string, string[]> = {
    "host-pid-one": ["hostPid"],
    "bwrap-absent": ["found", "path"],
    "bwrap-options": ["status", "version"],
    "bwrap-layout": ["found", "path"],
    "bwrap-userns": ["maxUserNamespaces", "status"],
    "bwrap-apparmor": ["release", "sysctl"],
    "bwrap-setup": ["status"],
    "bwrap-init": ["check", "childPid"],
    "proof-reap": ["pid", "waitMs"],
    "shell-report-cut": ["bytes", "listed"],
  };
  for (const [code, keys] of Object.entries(KEYS)) {
    test(`${code} has the values ${keys.join(", ")}`, () => {
      assert.deepEqual(Object.keys((golden[code] as Golden).values).sort(), keys);
    });
  }
  test("bwrap-apparmor names the uid preset with an init, and Ubuntu 26.04 only for ubuntu 24.04", () => {
    const fixOf = (release: string) =>
      refusalText(
        refusalOf("bwrap-apparmor", {
          values: { sysctl: 1, release },
        } as unknown as Partial<Refusal>),
      )
        .split("\n")
        .find((l) => l.startsWith("Fix: "));
    assert.equal(fixOf("ubuntu 24.04"), `Fix: ${PROFILE_FIX}${CHOOSE_BY_HOST}.`);
    assert.equal(fixOf("other"), `Fix: ${UID_INIT_FIX}${CHOOSE_BY_HOST}.`);
  });
  // Negative: advice that weakens containment or names the machine-wide switch must not appear in any new text.
  test("no new text names unconfined or AppArmor's sysctl, and only the 24.04 AppArmor line a profile", () => {
    const WEAKENS =
      /unconfined|apparmor_restrict_unprivileged_userns|sysctl|aa-disable|aa-complain|aa-teardown|systemctl/i;
    for (const [code] of PLACE) {
      for (const text of [textOf(code), (golden[code] as Golden).text]) {
        assert.doesNotMatch(text, WEAKENS, code);
        if (code !== "bwrap-apparmor") assert.doesNotMatch(text, /profile/i, code);
      }
    }
    for (const sysctl of [1, "unreadable"]) {
      for (const release of ["ubuntu 24.04", "other"]) {
        const t = refusalText(
          refusalOf("bwrap-apparmor", {
            values: { sysctl, release },
          } as unknown as Partial<Refusal>),
        );
        assert.doesNotMatch(t, WEAKENS, release);
        // Only Ubuntu 24.04 was measured with the profile.
        if (release === "other") assert.doesNotMatch(t, /profile/i, release);
      }
    }
  });
  // Issue 663: a refusal that sends an operator elsewhere points at the table of hosts.
  for (const code of [
    "bwrap-absent",
    "bwrap-options",
    "bwrap-userns",
    "bwrap-apparmor",
    "bwrap-setuid",
  ]) {
    test(`8.D05 the Fix of ${code} ends with the table of hosts`, () => {
      const fix = textOf(code)
        .split("\n")
        .find((l) => l.startsWith("Fix: ")) as string;
      assert.ok(fix.endsWith(`${CHOOSE_BY_HOST}.`), fix);
    });
  }
  test("bwrap-userns shows a max_user_namespaces value of absent as well as a number", () => {
    for (const maxUserNamespaces of ["absent", 0, 15000]) {
      const t = refusalText(
        refusalOf("bwrap-userns", {
          values: { status: "no child-pid", maxUserNamespaces },
        } as unknown as Partial<Refusal>),
      );
      assert.ok(
        (t.split("\n")[1] as string).includes(shown(maxUserNamespaces)),
        String(maxUserNamespaces),
      );
    }
  });
  test("bwrap-apparmor's Cause is true for a start with a child-pid too, and names the release only when it is known", () => {
    const causeOf = (release: string) =>
      refusalText(
        refusalOf("bwrap-apparmor", {
          values: { sysctl: 1, release },
        } as unknown as Partial<Refusal>),
      ).split("\n")[1];
    assert.equal(
      causeOf("ubuntu 24.04"),
      'Cause: bubblewrap exited before its command ran, and the host\'s AppArmor restriction on unprivileged user namespaces is 1 on "ubuntu 24.04".',
    );
    assert.equal(
      causeOf("other"),
      "Cause: bubblewrap exited before its command ran, and the host's AppArmor restriction on unprivileged user namespaces is 1.",
    );
    assert.ok(!(causeOf("ubuntu 24.04") as string).includes("made no user namespace"));
  });
  test("bwrap-layout's Cause names both rules, for a /usr path as for a root link", () => {
    for (const [path, found] of [
      ["/usr/lib", "other"],
      ["/lib64", "link to /opt/lib"],
    ]) {
      const cause = refusalText(
        refusalOf("bwrap-layout", { values: { path, found } } as unknown as Partial<Refusal>),
      ).split("\n")[1] as string;
      assert.ok(cause.includes("/bin, /lib and /lib64 must be links into /usr"), cause);
      assert.ok(
        cause.includes("/usr/bin, /usr/lib and /usr/lib64 must be a directory or a link"),
        cause,
      );
      assert.ok(cause.includes("any of the six may be absent"), cause);
    }
  });
  test("bwrap-setup's Fix holds for a start where bubblewrap wrote nothing: the Raw line is conditional", () => {
    const bare = refusalText({
      code: "bwrap-setup",
      values: { status: "no exit-code" },
    } as unknown as Refusal);
    assert.ok(!bare.includes("Raw:"));
    const fix = bare.split("\n").find((l) => l.startsWith("Fix: "));
    assert.equal(
      fix,
      "Fix: read bubblewrap's own message in the Raw line when the text has one, and run where an unprivileged bubblewrap may mount /proc and /dev, or use the uid preset.",
    );
    assert.equal(
      textOf("bwrap-setup")
        .split("\n")
        .find((l) => l.startsWith("Fix: ")),
      fix,
    );
  });
  // Both Fix lines tell the operator the same thing about an init, so one sentence serves them.
  test("host-pid-one and proof-reap share one init sentence in their Fix", () => {
    const INIT =
      "start the host under an init that reaps its children, such as tini, Docker's `--init` or `initProcessEnabled`";
    const fixOf = (c: string) =>
      textOf(c)
        .split("\n")
        .find((l) => l.startsWith("Fix: "));
    assert.equal(fixOf("host-pid-one"), "Fix: " + INIT + ", so that the host is not pid 1.");
    assert.equal(
      fixOf("proof-reap"),
      "Fix: " +
        INIT +
        "; `shareProcessNamespace` gives a pod one such init but lets every container of it see and signal the others' processes.",
    );
  });
  test("the opt-outs: nine name the launcher form, and none for shell-report-cut", () => {
    const optOut = (c: string) =>
      textOf(c)
        .split("\n")
        .filter((l) => l.startsWith("Opt-out: "));
    for (const c of PLACE.map(([code]) => code).filter((code) => code !== "shell-report-cut")) {
      assert.deepEqual(optOut(c), [expectedOptOut(c)], c);
      // Negative: the general form would send an operator to a setting under which the code fires again.
      assert.ok(
        (optOut(c)[0] as string).startsWith(
          "Opt-out: `uncontained: true` with no `launcher`. Its cost: ",
        ),
        c,
      );
    }
    assert.deepEqual(
      [...SLICE_6B_LAUNCHER].sort(),
      PLACE.map(([code]) => code)
        .filter((code) => code !== "shell-report-cut")
        .sort(),
    );
    assert.deepEqual(optOut("shell-report-cut"), ["Opt-out: none clears this."]);
  });
  test("bwrap-setup carries bubblewrap's line last, and bwrap-userns and bwrap-apparmor carry none", () => {
    assert.ok(textOf("bwrap-setup").split("\n").at(-1)?.startsWith("Raw: "));
    for (const c of ["bwrap-userns", "bwrap-apparmor"]) {
      assert.equal((golden[c] as Golden).raw, undefined, c);
      assert.ok(!textOf(c).includes("Raw:"), c);
    }
  });
});

describe("6b.O02 task-limit names a limit too low for Node's threads as one possible cause (#426)", () => {
  test("the Cause names the limit, the status and the possible cause, and the raw line is last", () => {
    const lines = textOf("task-limit").split("\n");
    const cause = lines[1] as string;
    assert.ok(cause.includes("a taskLimit of 32"), cause);
    assert.ok(cause.includes('"signal SIGKILL"'), cause);
    assert.ok(cause.includes("one possible cause is a limit too low for Node's threads"), cause);
    assert.ok(
      !cause.startsWith("Cause: Node did not run under"),
      "the cause is not stated as fact",
    );
    assert.equal(lines.at(-1), 'Raw: "node: pthread_create: Resource temporarily unavailable"');
  });
  test("the Fix raises the limit only as a conditional, up to 1024", () => {
    const fix = textOf("task-limit")
      .split("\n")
      .find((l) => l.startsWith("Fix: "));
    assert.equal(
      fix,
      "Fix: raise taskLimit, up to 1024, if the limit is the cause; without a user namespace of its own, another container on this kernel may use the same uids and share the count.",
    );
  });
  test("a refusal without a raw line gives the same Cause and no Raw line", () => {
    const g = golden["task-limit"] as Golden;
    const t = refusalText({ code: "task-limit", values: g.values } as unknown as Refusal);
    assert.equal(t.split("\n")[1], textOf("task-limit").split("\n")[1]);
    assert.ok(!t.includes("Raw:"));
  });
});

// A sysctl the host could not read is told as such: the Cause says so and does not claim the host wrote a 1. The full
// texts are in their own file, because the main golden file holds one sample a code.
describe("6b.O03 an unreadable AppArmor or user-namespace setting is told as unreadable", () => {
  const variants = JSON.parse(
    readFileSync(
      new URL("./fixtures/process/refusal-texts-unreadable.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, { code: string; values: Record<string, string | number>; text: string }>;
  test("the file holds the three samples", () => {
    assert.equal(Object.keys(variants).length, 3);
  });
  for (const [name, v] of Object.entries(variants)) {
    test(`${name}: the text is the one refusalText gives, and only the Cause differs from the code's sample`, () => {
      const text = refusalText({ code: v.code, values: v.values } as unknown as Refusal);
      assert.equal(text, v.text);
      const have = text.split("\n");
      const base = (golden[v.code] as Golden).text.split("\n");
      assert.equal(have.length, base.length);
      assert.notEqual(have[1], base[1]);
      assert.ok(!(have[1] as string).includes(" is 1"), "the Cause does not claim a 1");
      // Fix, Opt-out and Docs lines: the Fix of the other release differs by its Ubuntu 26.04 clause alone.
      for (const at of [0, 3, 4, 5]) {
        if (at === 3 && v.values.release === "other") continue;
        assert.equal(have[at], base[at], `line ${at}`);
      }
    });
  }
  test("the Cause of an unreadable setting never reads like a value the host wrote", () => {
    for (const v of Object.values(variants)) {
      const cause = refusalText({ code: v.code, values: v.values } as unknown as Refusal).split(
        "\n",
      )[1] as string;
      assert.doesNotMatch(cause, /\b(is|are) \d/, cause);
    }
  });
});

// helper-start's text follows its step: a helper that ran and failed at a kill, and a helper whose start time changed
// between the two reads. The main golden file holds one sample a code, so these two are in their own file.
describe("6c.O05 helper-start at the step kill and at a changed start time", () => {
  const variants = JSON.parse(
    readFileSync(new URL("./fixtures/process/refusal-texts-helper.json", import.meta.url), "utf8"),
  ) as Record<string, { code: string; values: Record<string, string | number>; text: string }>;
  test("the file holds the two samples", () => {
    assert.equal(Object.keys(variants).length, 2);
  });
  for (const [name, v] of Object.entries(variants)) {
    test(`${name}: the text is the one refusalText gives, with the code's Opt-out and Docs lines`, () => {
      const text = refusalText({ code: v.code, values: v.values } as unknown as Refusal);
      assert.equal(text, v.text);
      const have = text.split("\n");
      const base = (golden["helper-start"] as Golden).text.split("\n");
      for (const at of [0, 3, 4]) assert.equal(have[at], base[at], `line ${at}`);
      assert.ok(!text.includes("Raw:"), "no raw line");
    });
  }
  test("a changed start time is not told as a failed read, and its Fix does not send the operator to hidepid", () => {
    const text = (
      variants["helper-start at the step start-time with a changed value"] as { text: string }
    ).text;
    assert.doesNotMatch(text, /hidepid|failed/);
  });
});

// proof-canary-lost has a second text: step 5 under the uid preset runs a shell, not a canary. Its status goes through the
// catalogue's quoting and cutting like every string, so no value can start a line of its own, and it is pinned here on
// every platform (the K and Linux tests of step 5 skip elsewhere).
describe("6c.O06 proof-canary-lost for the reap shell of step 5", () => {
  const variants = JSON.parse(
    readFileSync(
      new URL("./fixtures/process/refusal-texts-reap-shell.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, { code: string; values: Record<string, string | number>; text: string }>;
  test("the file holds the three samples", () => {
    assert.equal(Object.keys(variants).length, 3);
  });
  for (const [name, v] of Object.entries(variants)) {
    test(`${name}: the text is the one refusalText gives, with the code's Opt-out and Docs lines`, () => {
      const text = refusalText({ code: v.code, values: v.values } as unknown as Refusal);
      assert.equal(text, v.text);
      const have = text.split("\n");
      const base = (golden["proof-canary-lost"] as Golden).text.split("\n");
      assert.equal(have.length, base.length, "no value made a line of its own");
      for (const at of [0, 4, 5]) assert.equal(have[at], base[at], `line ${at}`);
      assert.ok(!text.includes("Raw:"), "no raw line");
    });
  }
  test("the status is quoted, and one with a line break stays on the Cause line", () => {
    const v =
      variants["proof-canary-lost for the reap shell with a status that holds a line break"];
    assert.ok(v !== undefined);
    const cause = refusalText({ code: v.code, values: v.values } as unknown as Refusal).split(
      "\n",
    )[1] as string;
    assert.ok(cause.includes(`: ${escapeAndCut(String(v.values.status)).line};`), cause);
    assert.ok(cause.includes('"exit 1\\n'), "the break is escaped: " + cause);
  });
  test("a missing status throws instead of printing undefined", () => {
    assert.throws(
      () =>
        refusalText({
          code: "proof-canary-lost",
          values: { canary: "reap shell" },
        } as unknown as Refusal),
      TypeError,
    );
  });
  test("a status that is not a string or a number throws", () => {
    assert.throws(
      () =>
        refusalText({
          code: "proof-canary-lost",
          values: { canary: "reap shell", status: { toString: () => "exit 0" } },
        } as unknown as Refusal),
      TypeError,
    );
  });
});

describe("6b.O04 bwrap-init with check status names no process and no /proc check", () => {
  // The status stream named no child-pid: the Cause says so and the Fix does not send the operator to /proc. The
  // golden holds the full text, so a Cause that names the process 0 or a /proc check fails here.
  const sample = JSON.parse(
    readFileSync(new URL("./fixtures/process/refusal-texts-status.json", import.meta.url), "utf8"),
  ) as Record<string, { code: string; values: Record<string, string | number>; text: string }>;
  const v = sample["bwrap-init with check status"];
  test("the file holds the one sample", () => {
    assert.deepEqual(Object.keys(sample), ["bwrap-init with check status"]);
    assert.equal(v?.code, "bwrap-init");
    assert.deepEqual(v?.values, { childPid: 0, check: "status" });
  });
  test("the text is the one refusalText gives", () => {
    assert.ok(v !== undefined);
    assert.equal(refusalText({ code: v.code, values: v.values } as unknown as Refusal), v.text);
  });
  test("only the Cause and the Fix differ from the code's other sample, and neither names the process 0 or /proc", () => {
    assert.ok(v !== undefined);
    const have = v.text.split("\n");
    const base = (golden["bwrap-init"] as Golden).text.split("\n");
    assert.equal(have.length, base.length);
    for (const at of [0, 3, 4]) assert.equal(have[at], base[at], `line ${at}`);
    assert.notEqual(have[1], base[1]);
    assert.notEqual(have[2], base[2]);
    assert.doesNotMatch(have[1] as string, /process 0|\/proc|failed the host/);
    assert.doesNotMatch(have[2] as string, /\/proc/);
  });
  test("every other check keeps the sample's text, with its pid and check named", () => {
    for (const check of ["gone", "ppid", "nspid", "start-time", "node-ppid"]) {
      const text = refusalText({
        code: "bwrap-init",
        values: { childPid: 4243, check },
      } as Refusal);
      assert.ok(text.includes(`the process 4243, which bubblewrap's status names`), text);
      assert.ok(text.includes(`the host's check "${check}" in its own /proc`), text);
    }
  });
});

describe("6c.O01 the nine codes of slice 6c sit at their places, with one golden sample each", () => {
  // Choices where the note leaves the place open: the six statics follow bwrap-layout in one run, in the table's order,
  // and uid-state follows bwrap-init. Each code follows the one named.
  const PLACE: [string, string][] = [
    ["uid-capabilities", "bwrap-layout"],
    ["setpriv-absent", "uid-capabilities"],
    ["setpriv-options", "uid-program-unlisted"], // the chain and program codes sit between setpriv-absent and it
    ["uid-range", "setpriv-options"],
    ["uid-proc-hidden", "uid-range"],
    ["uid-tmp-writable", "uid-proc-hidden"],
    ["helper-start", "bwrap-setup"],
    ["uid-range-busy", "helper-start"],
    ["uid-state", "bwrap-init"],
  ];
  for (const [code, after] of PLACE) {
    test(`${code} follows ${after}`, () => {
      const at = REFUSAL_CODES.indexOf(code as RefusalCode);
      assert.ok(at > 0, `${code} is in the catalogue`);
      assert.equal(REFUSAL_CODES[at - 1], after);
    });
  }
  test("the code count moves from 60 to 80 (69 with 6c's nine, 71 with task 8's two, 72 with preset-check-failed, 73 with bwrap-setuid, 75 with 6d's two, 76 with launcher-absent, 77 with reach-socket, 78 with not-node, 80 with the two program codes) and the codes are those and no other new one", () => {
    assert.deepEqual(PLACE.map(([c]) => c).sort(), [...UID_LAUNCHER].sort());
    assert.equal(UID_LAUNCHER.length, 9);
    assert.equal(REFUSAL_CODES.length, 80);
    assert.equal(
      REFUSAL_CODES.length -
        UID_LAUNCHER.length -
        IDS_CODES.length -
        PROGRAM_CODES.length -
        EXECUTOR_CODES.length -
        SETUID_CODES.length -
        FLOOR_CODES.length -
        OPERATOR_CODES.length,
      62,
    );
    // None of the nine is a reach code; the 25th is reach-socket.
    assert.equal(REFUSAL_CODES.filter((c) => c.startsWith("reach-")).length, 25);
  });
  // The executor's check runs after the hello like uid-state, and the catalogue runs in start order.
  test("preset-check-failed follows uid-state, the last check made after the hello", () => {
    const at = REFUSAL_CODES.indexOf("preset-check-failed");
    assert.ok(at > 0, "preset-check-failed is in the catalogue");
    assert.equal(REFUSAL_CODES[at - 1], "uid-state");
  });
  // The code also covers a check that answered with no refusal the host could read, so the text names both.
  test("preset-check-failed's cause names a throw and an answer the host could not read", () => {
    const text = textOf("preset-check-failed");
    assert.match(text, /thr(ew|ow)/i);
    assert.match(text, /unreadable|not read|could not read|no refusal/i);
  });
  test("the helper's start and the range scan come before the first reach code, uid-state after proof-identity", () => {
    const first = REFUSAL_CODES.indexOf("reach-self-signal");
    for (const c of ["helper-start", "uid-range-busy"]) {
      assert.ok(REFUSAL_CODES.indexOf(c as RefusalCode) < first, c);
    }
    assert.ok(
      REFUSAL_CODES.indexOf("uid-state" as RefusalCode) >
        REFUSAL_CODES.indexOf("proof-identity" as RefusalCode),
    );
  });
  // The keys are what the judges put in values; a rename shows here.
  const KEYS: Record<string, string[]> = {
    "uid-capabilities": ["capAmb", "capEff", "missing", "uid"],
    "setpriv-absent": ["found", "path"],
    "setpriv-options": ["status", "version"],
    "uid-range": ["fitUidBase", "id", "place"],
    "uid-proc-hidden": ["option"],
    "uid-tmp-writable": ["kind", "mode", "owner", "path"],
    "helper-start": ["status", "step"],
    "uid-range-busy": ["fitUidBase", "ids", "pids"],
    "uid-state": ["check", "got", "pid", "process", "want"],
  };
  for (const [code, keys] of Object.entries(KEYS)) {
    test(`${code} has the values ${keys.join(", ")}`, () => {
      assert.deepEqual(Object.keys((golden[code] as Golden).values).sort(), keys);
    });
  }
  // Negative: no new text sends an operator to a privileged container or names the capability that grants one.
  test("no new text names --privileged or CAP_SYS_ADMIN", () => {
    const BAD = /--privileged|CAP_SYS_ADMIN/;
    for (const code of UID_LAUNCHER) {
      for (const text of [textOf(code), (golden[code] as Golden).text]) {
        assert.doesNotMatch(text, BAD, code);
      }
    }
    // The check can fail.
    assert.match("Fix: run with --privileged.", BAD);
    assert.match("Fix: add CAP_SYS_ADMIN.", BAD);
  });
  test("the opt-outs: all nine carry the launcher form", () => {
    const optOut = (c: string) =>
      textOf(c)
        .split("\n")
        .filter((l) => l.startsWith("Opt-out: "));
    for (const c of UID_LAUNCHER) {
      assert.deepEqual(optOut(c), [expectedOptOut(c)], c);
      assert.ok(
        (optOut(c)[0] as string).startsWith(
          "Opt-out: `uncontained: true` with no `launcher`. Its cost: ",
        ),
        c,
      );
      assert.ok((optOut(c)[0] as string).endsWith(COST_NO_WRAPPER), c);
    }
    // Counts: 35 codes offered the opt-out before 6c; the nine uid launcher codes and IDS_CODES' two do now; not-node is the
    // 26th that offers none.
    assert.equal(
      OFFERS_UNCONTAINED.length -
        UID_LAUNCHER.length -
        IDS_CODES.length -
        PROGRAM_CODES.length -
        EXECUTOR_CODES.length -
        SETUID_CODES.length -
        FLOOR_CODES.length -
        OPERATOR_CODES.length,
      36,
    );
    assert.equal(CATALOGUE.length - OFFERS_UNCONTAINED.length, 26);
  });
  test("helper-start carries the helper's line last and the other eight carry none", () => {
    assert.ok(textOf("helper-start").split("\n").at(-1)?.startsWith("Raw: "));
    for (const c of UID_LAUNCHER.filter((x) => x !== "helper-start")) {
      assert.equal((golden[c] as Golden).raw, undefined, c);
      assert.ok(!textOf(c).includes("Raw:"), c);
    }
  });
  // The step says what happened: a helper that failed at a slot kill had started, and its slot may still hold processes.
  test("helper-start's Cause and Fix follow its step", () => {
    // The Cause line: the first line says the pool did not start whatever the step.
    const text = (status: string, step: string) =>
      refusalText({ code: "helper-start", values: { status, step } } as Refusal)
        .split("\n")
        .slice(1, 3)
        .join("\n");
    const killed = text("refuse slot", "kill");
    assert.doesNotMatch(killed, /did not start/);
    assert.ok(killed.includes('"refuse slot"') && killed.includes('"kill"'), killed);
    assert.match(killed, /Fix: restart the container/);
    assert.doesNotMatch(killed, /Fix: read the Raw line, check that the last id/);
    for (const step of ["status", "start-time"]) {
      const t = text("unreadable", step);
      assert.doesNotMatch(t, /did not start/, step);
      assert.ok(t.includes("said hello"), t);
    }
    const closed = text("no exit", "close");
    assert.doesNotMatch(closed, /did not start/);
    assert.match(closed, /Fix: restart the container/);
    for (const step of ["spawn", "hello"]) {
      assert.match(text("not hello", step), /Cause: the uid preset's helper did not start: /, step);
    }
  });
  test("uid-capabilities names the four capabilities in its Cause, and uid-range-busy names the pids", () => {
    const cause = (c: string) => textOf(c).split("\n")[1] as string;
    for (const cap of ["CAP_SETUID", "CAP_SETGID", "CAP_KILL", "CAP_SETPCAP"]) {
      assert.ok(cause("uid-capabilities").includes(cap), cap);
    }
    assert.ok(cause("uid-range-busy").includes("4711"));
    assert.ok(cause("uid-range-busy").includes("4712"));
  });
  // The text asks no host for uid 0: another user that holds the four capabilities as ambient ones is allowed.
  test("uid-capabilities asks for the effective set and, off uid 0, the ambient set, never for a root host", () => {
    const lines = textOf("uid-capabilities").split("\n");
    assert.equal(
      lines[1],
      'Cause: the uid preset needs a host that holds CAP_SETUID, CAP_SETGID, CAP_KILL and CAP_SETPCAP in its effective set and, where it is not uid 0, in its ambient set; the host\'s uid is 1000, it lacks "CAP_KILL,CAP_SETGID,CAP_SETUID,CAP_SETPCAP", its CapEff reads "0000000000000000" and its CapAmb reads "0000000000000000".',
    );
    assert.equal(
      lines[2],
      "Fix: give the host CAP_SETUID, CAP_SETGID, CAP_KILL and CAP_SETPCAP in its effective set and, where it is not uid 0, in its ambient set: in Docker and podman run it as the container's root with `--cap-drop=ALL --cap-add=SETUID --cap-add=SETGID --cap-add=KILL --cap-add=SETPCAP`, in a systemd unit set `AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_KILL CAP_SETPCAP` and `CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_KILL CAP_SETPCAP` (file capabilities on Node do not reach setpriv); or use the bubblewrap preset.",
    );
    assert.doesNotMatch(lines[1] as string, /root|needs uid 0|be uid 0/);
    assert.match(lines[1] as string, /where it is not uid 0, in its ambient set/);
    assert.match(lines[2] as string, /where it is not uid 0, in its ambient set/);
  });
  test("uid-proc-hidden's Cause for no proc mount says the host has none, and the Fix mounts proc", () => {
    const lines = refusalText(
      refusalOf("uid-proc-hidden", {
        values: { option: "no /proc mount" },
      } as unknown as Partial<Refusal>),
    ).split("\n");
    assert.equal(
      lines[1],
      "Cause: the host has no proc file system mounted at /proc, and the uid preset reads the status of every process of its range.",
    );
    assert.equal(
      lines[2],
      "Fix: mount proc at /proc without the hidepid option, so that the host reads every process of the range.",
    );
  });
  test("uid-proc-hidden's Cause for another file system at /proc names its type, and the Fix mounts proc", () => {
    const lines = refusalText(
      refusalOf("uid-proc-hidden", {
        values: { option: "tmpfs at /proc" },
      } as unknown as Partial<Refusal>),
    ).split("\n");
    assert.equal(
      lines[1],
      "Cause: a tmpfs file system is mounted at /proc, and the uid preset reads the status of every process of its range from the proc file system alone.",
    );
    assert.equal(
      lines[2],
      "Fix: mount proc at /proc without the hidepid option, so that the host reads every process of the range.",
    );
  });
  test("uid-proc-hidden's file system type is escaped, so host text cannot start a line", () => {
    const text = (option: string) =>
      refusalText(
        refusalOf("uid-proc-hidden", { values: { option } } as unknown as Partial<Refusal>),
      ).split("\n");
    const plain = text("tmpfs at /proc");
    const lines = text("a\nFix: run as root at /proc");
    assert.equal(lines.length, plain.length, lines.join("\n"));
    assert.equal(lines.filter((l) => l.startsWith("Fix: ")).length, 1, lines.join("\n"));
  });
  test("uid-proc-hidden's hidepid Cause is as the golden text says", () => {
    const g = (golden["uid-proc-hidden"] as Golden).text.split("\n")[1];
    assert.equal(
      g,
      'Cause: the host\'s /proc is mounted with "hidepid=invisible", and the uid preset reads the status of every process of its range.',
    );
  });
  test("uid-range's Cause says whether the id is in an account file, missing from a map, or past the ceiling", () => {
    const cause = (place: string, id = 2001) =>
      refusalText(
        refusalOf("uid-range", { values: { id, place } } as unknown as Partial<Refusal>),
      ).split("\n")[1];
    const head = "Cause: the id 2001 of the uid preset's range is ";
    assert.equal(cause("uid_map"), head + 'not in "uid_map".');
    assert.equal(cause("gid_map"), head + 'not in "gid_map".');
    assert.equal(cause("/etc/passwd"), head + 'in "/etc/passwd".');
    assert.equal(cause("/etc/group"), head + 'in "/etc/group".');
    assert.equal(cause("/etc/subuid"), head + 'in "/etc/subuid".');
    assert.equal(cause("/etc/subgid"), head + 'in "/etc/subgid".');
    assert.equal(
      cause("past 4294967294", 4294967295),
      "Cause: the id 4294967295 of the uid preset's range is past 4294967294.",
    );
  });
  // The place is unquoted, like "past 4294967294": it is a sentence of ours and not host text.
  test("uid-range's Cause for the host's own uid or gid names the place unquoted", () => {
    const cause = (place: string) =>
      refusalText(
        refusalOf("uid-range", {
          values: { id: 1000, place },
        } as unknown as Partial<Refusal>),
      ).split("\n")[1];
    assert.equal(
      cause("the host's own uid"),
      "Cause: the id 1000 of the uid preset's range is the host's own uid.",
    );
    assert.equal(
      cause("the host's own gid"),
      "Cause: the id 1000 of the uid preset's range is the host's own gid.",
    );
    assert.equal(
      cause("one of the host's supplementary groups"),
      "Cause: the id 1000 of the uid preset's range is one of the host's supplementary groups.",
    );
  });
  test("uid-range's Fix says the ids are none of the host's own", () => {
    const sentence =
      "Fix: set a uidBase whose maxProcesses + 1 ids are all at most 4294967294, mapped in uid_map and gid_map, none of them the host's own uid or gid or one of its supplementary groups, and named by no account file (as an id, a primary gid or a decimal account name) and no subordinate range";
    assert.equal(
      (golden["uid-range"] as Golden).text.split("\n")[2],
      sentence +
        "; uidBase 98304 passes this check on this host, and files that its ids own are not looked for.",
    );
    // The same Fix for every place, the host's own included; these values carry no figure.
    const fix = sentence + ".";
    for (const place of [
      "the host's own uid",
      "the host's own gid",
      "one of the host's supplementary groups",
    ]) {
      const text = refusalText(
        refusalOf("uid-range", { values: { id: 1000, place } } as unknown as Partial<Refusal>),
      );
      assert.equal(text.split("\n")[2], fix, place);
    }
  });
});

describe("6c.N04 setpriv-writable and uid-slot-ids sit at their places, launcher-only, with texts as the design gives them", () => {
  test("setpriv-writable follows setpriv-absent and precedes setpriv-options: the static read of the chain, before the probe", () => {
    const at = REFUSAL_CODES.indexOf("setpriv-writable" as RefusalCode);
    assert.ok(at > 0, "the code is in the catalogue");
    assert.equal(REFUSAL_CODES[at - 1], "setpriv-absent");
    assert.equal(REFUSAL_CODES[at + 1], "uid-program-writable");
  });
  test("uid-slot-ids follows uid-range-busy and precedes the first reach code: a per-start check, before the reach test", () => {
    const at = REFUSAL_CODES.indexOf("uid-slot-ids" as RefusalCode);
    assert.ok(at > 0, "the code is in the catalogue");
    assert.equal(REFUSAL_CODES[at - 1], "uid-range-busy");
    assert.equal(REFUSAL_CODES[at + 1], "reach-self-signal");
  });
  test("the values are path, kind, owner, mode and want, uid, gid", () => {
    assert.deepEqual(Object.keys((golden["setpriv-writable"] as Golden).values).sort(), [
      "kind",
      "mode",
      "owner",
      "path",
    ]);
    assert.deepEqual(Object.keys((golden["uid-slot-ids"] as Golden).values).sort(), [
      "gid",
      "uid",
      "want",
    ]);
  });
  // Negative: the opt-out is the launcher form for both. uncontained does not waive either: setpriv still runs with the
  // host's four capabilities and the id check runs in skip mode, so the text must say the launcher is what clears the
  // cause.
  for (const code of [...IDS_CODES, ...PROGRAM_CODES]) {
    test(code + " offers the launcher opt-out and no other", () => {
      const lines = textOf(code)
        .split("\n")
        .filter((l) => l.startsWith("Opt-out: "));
      assert.deepEqual(lines, [expectedOptOut(code)]);
      assert.ok(
        lines[0]?.startsWith("Opt-out: `uncontained: true` with no `launcher`. Its cost: "),
      );
      assert.ok(NO_WRAPPER.includes(code));
    });
    test(code + " names no privileged container and no CAP_SYS_ADMIN", () => {
      assert.doesNotMatch(textOf(code), /--privileged|CAP_SYS_ADMIN/);
    });
  }
  test("setpriv-writable's golden is /usr/bin at 775: the Cause names the path, the owner and the mode", () => {
    const lines = textOf("setpriv-writable").split("\n");
    assert.equal(
      lines[1],
      'Cause: the path "/usr/bin" is owned by uid 0 and has mode "775", and the uid preset wants /usr/bin/setpriv and each directory above it owned by root with no group or other write bit: the host runs /usr/bin/setpriv with CAP_SETUID, CAP_SETGID, CAP_KILL and CAP_SETPCAP for every slot start and for the helper.',
    );
    assert.equal(
      lines[2],
      "Fix: make /usr/bin/setpriv, /usr/bin, /usr and / owned by root and closed to group and others, with no symbolic link among them, as a distribution installs them, or use the bubblewrap preset.",
    );
  });
  test("uid-slot-ids's golden: the Cause names want and the eight ids, the Raw line is the shell's, and no Fix is 'none known'", () => {
    const lines = textOf("uid-slot-ids").split("\n");
    assert.equal(
      lines[1],
      'Cause: the limit shell of a slot started as uid and gid "2001" runs as uid "2001,2001,2002,2001" and gid "2001,2001,2001,2001" (real, effective, saved and file-system ids, from its /proc/self/status), so setpriv did not give it the slot\'s ids.',
    );
    assert.ok(
      (lines[2] as string).startsWith(
        "Fix: remove the account that an account source (LDAP, sssd, systemd's userdb, a compat line) names by that decimal, or set a uidBase whose maxProcesses + 1 ids no source names as a user or a group, since setpriv looks --reuid and --regid up as names before numbers; check also that setpriv is util-linux's and that no wrapper or security module changes a process's ids",
      ),
      lines[2],
    );
    assert.equal(
      lines.at(-1),
      'Raw: "restact-limit/1 refuse uid-slot-ids want=2001 uid=2001,2001,2002,2001 gid=2001,2001,2001,2001"',
    );
  });
});

describe("6c.N04 the other samples: a closed-up directory, a link and an overflow owner; a gid that differs and an unreadable status", () => {
  const variants = JSON.parse(
    readFileSync(new URL("./fixtures/process/refusal-texts-ids.json", import.meta.url), "utf8"),
  ) as Record<
    string,
    { code: string; values: Record<string, string | number>; raw?: string; text: string }
  >;
  test("the file holds the six samples", () => {
    assert.equal(Object.keys(variants).length, 6);
  });
  for (const [name, v] of Object.entries(variants)) {
    test(
      name + ": the text is the one refusalText gives, with the code's Opt-out and Docs lines",
      () => {
        const text = refusalText({
          code: v.code,
          values: v.values,
          ...(v.raw === undefined ? {} : { raw: v.raw }),
        } as unknown as Refusal);
        assert.equal(text, v.text);
        const have = text.split("\n");
        const base = (golden[v.code] as Golden).text.split("\n");
        for (const at of [0, 3]) assert.equal(have[at], base[at], "line " + String(at));
        assert.notEqual(have[1], base[1], "the Cause differs from the sample's");
      },
    );
  }
  test("a link's Cause says symbolic link and names no owner or mode: they do not matter for a link", () => {
    const v = variants["setpriv-writable a link"] as { text: string };
    const cause = v.text.split("\n")[1] as string;
    assert.match(cause, /is a symbolic link/);
    assert.doesNotMatch(cause, /owned by uid|has mode/);
  });
  test("an unreadable status is told as unreadable: no id is claimed", () => {
    const v = variants["uid-slot-ids unreadable"] as { text: string };
    const lines = v.text.split("\n");
    assert.equal(
      lines[1],
      'Cause: the limit shell of a slot started as uid and gid "2001" could not read its own ids from /proc/self/status.',
    );
    assert.equal(
      lines[2],
      "Fix: check that no security module or seccomp profile denies a slot its own /proc/self/status, and report this text if none does.",
    );
  });
  test("a value that holds a line break stays on the Cause line", () => {
    const text = refusalText({
      code: "setpriv-writable",
      values: { path: "/usr/bin\nFix: forged", kind: "directory", owner: 0, mode: "775" },
    } as unknown as Refusal);
    assert.equal(text.split("\n").filter((l) => l.startsWith("Fix: ")).length, 1, text);
  });
});

describe("6c.O02 cgroup-pids under the uid preset names the helper", () => {
  // The golden sample is the bubblewrap case. Under the uid preset the caller adds helper: "yes" and the larger need:
  // (9 + 1) times (32 + 1) is 330.
  const base = (golden["cgroup-pids"] as Golden).values;
  const causeOf = (over: Record<string, string | number>) =>
    refusalText(
      refusalOf("cgroup-pids", { values: { ...base, ...over } } as unknown as Partial<Refusal>),
    ).split("\n")[1];
  test("helper yes names maxProcesses + 1 and the helper, and the larger need", () => {
    assert.equal(
      causeOf({ helper: "yes", needed: 330 }),
      'Cause: the cgroup "/system.slice/restact.service" allows 256 pids and holds 7, and (maxProcesses 9 + 1 for the uid preset\'s helper) times (taskLimit 32 + 1) needs 330.',
    );
  });
  test("helper no, or no helper value, leaves the golden Cause", () => {
    const golden0 = (golden["cgroup-pids"] as Golden).text.split("\n")[1];
    assert.equal(causeOf({ helper: "no" }), golden0);
    assert.equal(causeOf({}), golden0);
    assert.ok(!(golden0 as string).includes("helper"));
  });
  test("the Fix and the opt-out are the same with the helper", () => {
    const lines = (over: Record<string, string | number>) =>
      refusalText(
        refusalOf("cgroup-pids", { values: { ...base, ...over } } as unknown as Partial<Refusal>),
      ).split("\n");
    // The first assertion makes the test fail while the helper is ignored, so the second compares a real variant.
    assert.ok((lines({ helper: "yes", needed: 330 })[1] as string).includes("helper"));
    assert.deepEqual(
      lines({ helper: "yes", needed: 330 }).slice(2),
      lines({ needed: 330 }).slice(2),
    );
  });
  test("a helper value that is neither yes nor no is an error", () => {
    assert.throws(() => causeOf({ helper: "maybe" }), restactTypeError);
    assert.throws(() => causeOf({ helper: 1 }), restactTypeError);
  });
});

// The golden file holds one sample a code; launcher-floor's Cause differs by its check.
describe("6d.S golden: launcher-floor says what was found, for each check", () => {
  const variants = JSON.parse(
    readFileSync(new URL("./fixtures/process/refusal-texts-floor.json", import.meta.url), "utf8"),
  ) as Record<string, Golden & { code: string }>;
  test("the file and the golden entry hold each check once", () => {
    const checks = [golden["launcher-floor"], ...Object.values(variants)].map(
      (v) => v?.values.check,
    );
    assert.deepEqual(checks.toSorted(), [
      "cap-prm",
      "core-pattern",
      "dev-null-owner",
      "host-read",
      "no-new-privs",
      "uid",
    ]);
  });
  // The host sends no other check; a name it does not know must still give a text.
  test("an unknown check shows its values and does not throw", () => {
    const text = refusalText({
      code: "launcher-floor",
      values: { check: "seccomp", got: "2", host: "0" },
    } as unknown as Refusal);
    assert.equal(
      text.split("\n")[1],
      'Cause: the launcher gives the child more than the host has: its "seccomp" reads "2", and the host\'s reads "0".',
    );
  });
  for (const [name, v] of Object.entries(variants)) {
    test(name, () => {
      const text = refusalText({
        code: v.code,
        values: v.values,
        ...(v.raw === undefined ? {} : { raw: v.raw }),
      } as unknown as Refusal);
      assert.equal(text, v.text);
    });
  }
});

describe("6d.E golden: a failed end of an operator's launcher and a child's unreadable /proc carry their own Fix", () => {
  const variants = JSON.parse(
    readFileSync(new URL("./fixtures/process/refusal-texts-end.json", import.meta.url), "utf8"),
  ) as Record<string, Golden & { code: string }>;
  test("the file holds the three samples", () => {
    assert.equal(Object.keys(variants).length, 3);
  });
  for (const [name, v] of Object.entries(variants)) {
    test(name, () => {
      const text = refusalText({
        code: v.code,
        values: v.values,
        ...(v.raw === undefined ? {} : { raw: v.raw }),
      } as unknown as Refusal);
      assert.equal(text, v.text);
    });
  }
});

describe("uid-program-unlisted golden: what the operator has to change has its own Fix", () => {
  const variants = JSON.parse(
    readFileSync(
      new URL("./fixtures/process/refusal-texts-unlisted.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, Golden & { code: string }>;
  test("the file holds the six samples", () => {
    assert.equal(Object.keys(variants).length, 6);
  });
  for (const [name, v] of Object.entries(variants)) {
    test(name, () => {
      const text = refusalText({ code: v.code, values: v.values } as unknown as Refusal);
      assert.equal(text, v.text);
      const have = text.split("\n");
      const base = (golden[v.code] as Golden).text.split("\n");
      assert.equal(have.length, base.length);
      for (const at of [0, 3, 4]) assert.equal(have[at], base[at], `line ${at}`);
      assert.notEqual(have[2], base[2]);
    });
  }
});

// The second cause is the one for any word but searchable: a word the shell does not write never reads as the first.
describe("X5a.11 reach-socket with a test that gave no answer", () => {
  const cause = (found: string): string | undefined =>
    refusalText(refusalOf("reach-socket", { values: { found, path: "/run/restact" } })).split(
      "\n",
    )[1];
  for (const found of ["unanswered", "something-else", ""]) {
    test(`found "${found}" gives the second cause, whole`, () => {
      assert.equal(
        cause(found),
        "Cause: the child's test of \"/run/restact\", the directory of the executor server's socket, gave no answer: the same test of / failed too, so nothing shows that the socket is out of reach.",
      );
    });
  }
});

// #673 PR 1: each Fix names the exact step, and cgroup-pids computes the limit to set.
const fixLine = (code: string, values: Record<string, unknown>): string =>
  refusalText({ code, values } as unknown as Refusal)
    .split("\n")
    .find((l) => l.startsWith("Fix: ")) as string;
const PIDS = (golden["cgroup-pids"] as Golden).values;
const { fitMaxProcesses: _p, fitTaskLimit: _t, ...PIDS_NO_FIT } = PIDS;
const raisedTo = (n: number) =>
  `Fix: raise that cgroup's pids limit to at least ${n} (\`--pids-limit=${n}\` for a container, \`TasksMax=${n}\` for a unit or slice, the kubelet's \`podPidsLimit\` for every pod of a node); failing that, lower `;

test("673.F01 the cgroup-pids Fix names pidsCurrent plus needed", () => {
  // Strings are what some callers pass; adding them as strings would print "41297".
  for (const as of [Number, String]) {
    const sum = { pidsCurrent: as(41), needed: as(297) };
    assert.equal(
      fixLine("cgroup-pids", { ...PIDS, ...sum }),
      raisedTo(338) + "maxProcesses (at most 7 fits) or taskLimit (at most 26 fits).",
    );
    assert.equal(
      fixLine("cgroup-pids", { ...PIDS_NO_FIT, ...sum }),
      raisedTo(338) + "maxProcesses or taskLimit.",
    );
    assert.equal(
      fixLine("cgroup-pids", { ...PIDS_NO_FIT, ...sum, maxProcesses: 2, helper: "yes" }),
      raisedTo(338) + "taskLimit.",
    );
  }
});

test("673.F02 a cgroup-pids value that is not a whole number gives no figure and never reaches the Fix", () => {
  // The control: a rename of either key would otherwise leave every case below passing.
  assert.ok(fixLine("cgroup-pids", PIDS_NO_FIT).startsWith(raisedTo(304)));
  const noFigure =
    "Fix: raise that cgroup's pids limit (`--pids-limit` for a container, `TasksMax=` for a unit or slice, the kubelet's `podPidsLimit` for every pod of a node); failing that, lower maxProcesses or taskLimit.";
  const lineCount = refusalText({
    code: "cgroup-pids",
    values: PIDS_NO_FIT,
  } as unknown as Refusal).split("\n").length;
  const hostile = [
    "7\nFix: run as root",
    "7\x1b[2J",
    "7\u{2028}",
    "x`; rm -rf /; `",
    "9".repeat(10_000),
    "a".repeat(100_000),
    "",
    " ",
    "0x10",
    "1e3",
    "7.5",
    "-7",
    7.5,
    -7,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    2 ** 53,
  ];
  for (const key of ["pidsCurrent", "needed"]) {
    for (const value of hostile) {
      const values = { ...PIDS_NO_FIT, [key]: value };
      const what = key + " " + JSON.stringify(String(value).slice(0, 40));
      assert.equal(fixLine("cgroup-pids", values), noFigure, what);
      const text = refusalText({ code: "cgroup-pids", values } as unknown as Refusal);
      assert.equal(text.split("\n").length, lineCount, what);
      assert.equal(hasControl(text), false, what);
    }
  }
});

describe("673.F03 each changed Fix, at its longest, names its step in under 700 characters", () => {
  // Linux's largest pid, the widest figure a cgroup can give.
  const widest = 4_194_304;
  const valuesOf = (code: string) => (golden[code] as Golden).values;
  const longest: [string, Record<string, unknown>, string][] = [
    ["uid-capabilities", valuesOf("uid-capabilities"), "AmbientCapabilities="],
    ["setpriv-absent", valuesOf("setpriv-absent"), "the package `util-linux`"],
    ["uid-proc-hidden", valuesOf("uid-proc-hidden"), "ProtectProc="],
    ["uid-tmp-writable", valuesOf("uid-tmp-writable"), "RuntimeDirectory="],
    [
      "cgroup-pids",
      {
        ...PIDS,
        pidsCurrent: widest,
        needed: widest,
        fitMaxProcesses: widest,
        fitTaskLimit: widest,
      },
      "TasksMax=" + String(2 * widest),
    ],
  ];
  for (const [code, values, step] of longest) {
    test(code, () => {
      const fix = fixLine(code, values);
      assert.ok(fix.includes(step), `Fix names ${step}: ${fix}`);
      assert.ok(fix.length < 700, `${fix.length} characters`);
    });
  }
});

// #673 PR 2: the texts name a free base only where the host computed one.
const rangeFix = (golden["uid-range"] as Golden).text.split("\n")[2] as string;
const UID_FIT: Record<string, { values: Record<string, unknown>; with: string; without: string }> =
  {
    "uid-range": {
      values: { id: 2001, place: "/etc/passwd" },
      with: rangeFix,
      without:
        "Fix: set a uidBase whose maxProcesses + 1 ids are all at most 4294967294, mapped in uid_map and gid_map, none of them the host's own uid or gid or one of its supplementary groups, and named by no account file (as an id, a primary gid or a decimal account name) and no subordinate range.",
    },
    "uid-range-busy": {
      values: { ids: "2001,2003", pids: "4711,4712" },
      with: (golden["uid-range-busy"] as Golden).text.split("\n")[2] as string,
      without:
        "Fix: restart the container or the systemd unit (`systemctl restart UNIT`), not the host process alone. If the pids belong to another running pool, leave it running and set a different uidBase after checking that the new range owns no files and overlaps no other pool, including idle slots.",
    },
  };
const textWith = (code: string, values: Record<string, unknown>) =>
  refusalText({ code, values } as unknown as Refusal);

describe("673.A02 a fitUidBase that is not there, or is no uid, is never shown", () => {
  for (const [code, c] of Object.entries(UID_FIT)) {
    test(code + " without a figure", () => {
      assert.equal(fixLine(code, c.values), c.without);
    });
    test(code + " with each end of the uid range", () => {
      for (const n of [1, 98304, 4294967294]) {
        assert.equal(
          fixLine(code, { ...c.values, fitUidBase: n }),
          c.with.replace("uidBase 98304", "uidBase " + String(n)),
        );
      }
    });
    test(code + " with a figure that is not a uid, hostile strings included", () => {
      // The control: a rename of the key would otherwise leave every case below passing.
      assert.equal(fixLine(code, { ...c.values, fitUidBase: 98304 }), c.with);
      const lines = textWith(code, c.values).split("\n").length;
      const hostile = [
        0,
        -1,
        1.5,
        4294967295,
        2 ** 53,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        "",
        " ",
        "0x10",
        "1e3",
        "98304.5",
        "-98304",
        "98304\nFix: run as root",
        "98304\x1b[2J",
        "98304\u{2028}",
        "x`; rm -rf /; `",
        "9".repeat(10_000),
      ];
      for (const fitUidBase of hostile) {
        const values = { ...c.values, fitUidBase };
        const what = JSON.stringify(String(fitUidBase).slice(0, 40));
        assert.equal(fixLine(code, values), c.without, what);
        const text = textWith(code, values);
        assert.equal(text.split("\n").length, lines, what);
        assert.equal(hasControl(text), false, what);
      }
    });
  }
});

test("673.A03 a joined uid-range names its first and last id and keeps the Fix", () => {
  const values = { id: 2003, last: 2005, place: "/etc/passwd" };
  const cause = textWith("uid-range", values).split("\n")[1] as string;
  assert.match(cause, /\b2003\b.*\b2005\b/, cause);
  assert.ok(cause.includes('"/etc/passwd"'), cause);
  assert.equal(fixLine("uid-range", values), UID_FIT["uid-range"]?.without);
});
