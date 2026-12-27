// Pure tests of the limit shell's side modules and its static rules (ADR 0024 slice 6a, task 6a.5): the argv builders,
// the parse of the shell's report into refusals, the package-file selection, and what limit.sh may contain. No process
// is spawned and no /proc file is read; limit.sh is read as text. The numbers in the test names are the design note's
// (6a.L01 to 6a.L08, 6a.L24 and 6b.L12), plus 6b.L13 for the type test of the /dev/null check; the live runs are in
// process-limit-shell.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { REFUSAL_CODES, type Refusal, refusalText } from "../src/process/refusals.ts";
// A namespace import for the export that does not exist yet, so only its own tests fail and not the whole file.
import * as shellModule from "../src/process/shell.ts";
import {
  childArgv,
  parseChildArgs,
  parseShellReport,
  REACH_IDS,
  SHELL_CONTRACT,
  SHELL_NAME,
  type ShellInput,
  type ShellReport,
  selectPackageFiles,
  shellArgs,
  shellRefusals,
  spawnArgv,
} from "../src/process/shell.ts";
import { polluted } from "./pollute.ts";

type SpecEntry = {
  id: string;
  rule: number | string;
  kind: "control" | "attempt";
  does: string;
  when?: string;
  values: string[];
  seed: string;
  flip: string;
};
const SPEC = JSON.parse(
  readFileSync(new URL("./fixtures/process/reach-spec.json", import.meta.url), "utf8"),
) as { contract: number; attempts: SpecEntry[] };
const IDS = SPEC.attempts.map((a) => a.id);

// Read inside each test, so that a missing limit.sh fails that test with its path and not the whole file.
const limitScript = (): string =>
  readFileSync(new URL("../src/node/process/limit.sh", import.meta.url), "utf8");
// A line of the script that is code: not blank and not a comment.
const codeLines = (s: string): string[] =>
  s.split("\n").filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));

const INPUT: ShellInput = {
  mode: "test",
  dataBytes: 939_524_096,
  hostPid: 4242,
  hostPidNamespace: "pid:[4026531836]",
  node: "/usr/bin/node",
  root: "/srv/pkg",
  packageFiles: [
    "/srv/pkg/dist/a.js",
    "/srv/pkg/gen/b.js",
    "/srv/pkg/gen/c.js",
    "/srv/pkg/package.json",
  ],
};
const ID = "0123456789abcdef0123456789abcdef";

test("6a.L01 limit.sh carries only SC3045 on ulimit -d/-t/-c/-s/-u/-p, SC3067 on test -O and SC3044 on its one shopt -u, each with a reason", () => {
  const lines = limitScript().split("\n");
  let seen = 0;
  for (const [i, line] of lines.entries()) {
    const m = /^\s*#\s*shellcheck\s+(.*)$/i.exec(line);
    if (m === null) continue;
    seen += 1;
    const d = /^disable=(SC3044|SC3045|SC3067)(?:\s+#\s*(\S.*))?$/.exec((m[1] ?? "").trim());
    assert.ok(
      d,
      "line " +
        String(i + 1) +
        ": only one disable of SC3044, SC3045 or SC3067 is allowed: " +
        line,
    );
    const above = lines[i - 1] ?? "";
    const reasonAbove = /^\s*#\s*(?!shellcheck)\S{3,}/i.test(above);
    assert.ok(
      (d[2] ?? "").trim().length >= 3 || reasonAbove,
      "line " +
        String(i + 1) +
        ": a directive needs a reason, after it as '# reason' or on the line above",
    );
    const next = lines.slice(i + 1).find((l) => l.trim() !== "" && !l.trim().startsWith("#")) ?? "";
    if (d[1] === "SC3045") {
      assert.match(
        next,
        /\bulimit\s+-[dtcsup]\b/,
        "line " + String(i + 1) + ": SC3045 is for ulimit -d, -t, -c, -s, -u or -p",
      );
    } else if (d[1] === "SC3044") {
      assert.equal(
        next,
        "shopt -u failglob nocasematch 2>&- || :",
        "line " + String(i + 1) + ": SC3044 is for the one shopt -u",
      );
    } else {
      assert.match(next, /\btest\s+-O\b/, "line " + String(i + 1) + ": SC3067 is for test -O");
    }
  }
  assert.ok(
    seen > 0,
    "the script has no directive at all, so its ulimit and test -O lines are unmarked",
  );
  // The converse: no ulimit or test -O line goes without its directive on the line above or the comment above that.
  for (const [i, line] of lines.entries()) {
    if (line.trim().startsWith("#")) continue;
    const need = /\bulimit\s+-[dtcup]\b/.test(line)
      ? "SC3045"
      : /\btest\s+-O\b/.test(line)
        ? "SC3067"
        : "";
    if (need === "") continue;
    const window = (lines[i - 1] ?? "") + "\n" + (lines[i - 2] ?? "");
    assert.ok(
      window.includes("disable=" + need),
      "line " + String(i + 1) + " needs " + need + ": " + line,
    );
  }
});

test("6a.L02 limit.sh never evals, sources, uses backquotes, redirects stdout or keeps a descriptor open", () => {
  const text = limitScript();
  const code = codeLines(text);
  // Quoted text cannot hold an operator the shell runs, so it is blanked before the operator patterns run.
  const bare = code.map((l) => l.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""'));
  const at = (re: RegExp): string[] => bare.filter((l) => re.test(l));

  assert.deepEqual(at(/(^|[\s;&|({])eval(\s|$)/), [], "eval");
  assert.deepEqual(at(/(^|[;&|(]|\b(?:then|do|else)\b)\s*(?:\.|source)\s/), [], ". or source");
  assert.equal(text.includes("\x60"), false, "backquote");
  assert.equal(text.includes("\x00"), false, "NUL");
  assert.ok(
    Buffer.byteLength(text) < 64 * 1024,
    "an argument is at most 128 KiB on Linux; the budget is 64 KiB",
  );
  // Descriptor 1 is the channel. Writing a line to stderr with >&2 is allowed; sending stdout to a file, closing it
  // or duplicating the channel onto another descriptor is not. The rule is about descriptor 1: `2>&-` closes stderr
  // (the check of /dev/null in step 2 and the unset of inherited functions use it) and is allowed.
  assert.deepEqual(at(/(^|[^0-9&<>])>>?\s*[^&\s>]/), [], "stdout to a file");
  assert.deepEqual(at(/(^|[^0-9])1>>?/), [], "1> or 1>>");
  assert.deepEqual(at(/>&\s*1(?!\d)/), [], ">&1");
  assert.deepEqual(
    // A word ending in a digit (x2>&-, "$v"2>&-) is not a descriptor number, so it closes descriptor 1 too.
    at(/(?<!(?:^|[\s;&|(){}<>])[02-9])>&\s*-/),
    [],
    ">&- on descriptor 1, 1>&-, a multi-digit descriptor, or a digit glued to a word",
  );
  assert.deepEqual(at(/(^|[^0-9])1>&\s*(?!2(?!\d))/), [], "1>& to anything but 2");
  // A persistent redirect would leave a descriptor of the shell's own open in the child.
  assert.deepEqual(at(/\bexec\s+\d*[<>]/), [], "exec N< or exec N>");
  assert.deepEqual(at(/\bexec\s*$/), [], "a bare exec");
  const execs = bare.filter((l) => /^\s*exec\s+\/usr\/bin\/env\s+-i(\s|$)/.test(l));
  assert.equal(execs.length, 1, "exactly one exec /usr/bin/env -i line");
  assert.equal(bare.filter((l) => /\bexec\b/.test(l)).length, 1, "no other exec");
});

test("6a.L02 limit.sh reads the shell's own pid namespace through /proc/$$, never through a child utility", () => {
  // readlink is a child process: its /proc/self is its own, and a launcher that enters a pid namespace without forking
  // leaves the shell in the host's namespace while the child lands in another.
  const code = codeLines(limitScript());
  const reads = code.filter((l) => /\breadlink\b/.test(l));
  assert.ok(
    reads.some((l) => l.includes('"/proc/$$/ns/pid"')),
    "the namespace link is read from /proc/$$/ns/pid",
  );
  for (const l of code.filter((x) => x.includes("/proc/self/ns/"))) {
    assert.doesNotMatch(l, /\b(readlink|ls|stat|cat|realpath)\b/, "a child utility reads " + l);
  }
});

test("6a.L02 the dev-null-write control also tests that /dev/null is writable with -w", () => {
  // [ -w ] can be refused by a filter on its own call; a control that does not use it cannot show that.
  const lines = limitScript().split("\n");
  const start = lines.findIndex((l) => /^\s*#\s*attempt:\s*dev-null-write\s*$/.test(l));
  assert.ok(start >= 0, "the dev-null-write marker");
  const next = lines.findIndex((l, i) => i > start && /^\s*#\s*attempt:/.test(l));
  const body = lines.slice(start + 1, next).join("\n");
  assert.match(body, /(?:\[|\btest)\s+-w\s+\/dev\/null\b/);
});

// 6b.L12 pure, here with the other static rules of limit.sh. A /dev/null that does not open to write ends a
// non-interactive shell at the first redirection to it (POSIX 2.8.1, a special builtin), so the shell checks it before any
// other use and reports it itself: `unset -f ... 2>&-` on line 14 and `cd / 2>&-` do not name it.
test("6b.L12 the first line of limit.sh that opens /dev/null is its check, after cd / and the type test, with 2>&-, ending the shell on a failure", () => {
  const code = codeLines(limitScript());
  const first = code.findIndex((l) => /[<>]\s*\/dev\/null\b/.test(l));
  assert.ok(first >= 0, "a code line opens /dev/null");
  const check = code[first] as string;
  const cd = code.findIndex((l) => /^\s*cd\s+\/(\s|$)/.test(l));
  assert.ok(cd >= 0, "the cd / line");
  assert.ok(cd < first, "cd / comes before the first line that opens /dev/null: " + check);
  const typed = code.findIndex((l) => /(?:\[|\btest)\s+-c\s+\/dev\/null\b/.test(l));
  assert.ok(typed >= 0 && typed < first, "the type test comes before the open");
  assert.match(
    check,
    /^\{ true 3>\/dev\/null/,
    "the check is top-level code, so it runs in both modes",
  );
  assert.match(check, /3>\/dev\/null/, "the check opens /dev/null to write: " + check);
  assert.match(check, /(?:\[|\btest)\s+-w\s+\/dev\/null\b/, "and tests it with -w: " + check);
  assert.match(
    check,
    /2>&-/,
    "its errors go nowhere by closing stderr, not through /dev/null: " + check,
  );
  // The failure branch may continue on the next line; whitespace is normalised before the match.
  const branch = (check + " " + (code[first + 1] ?? "")).replace(/\s+/g, " ");
  assert.match(
    branch,
    /refusep dev-null-write \/dev\/null[^;]*; finish\b/,
    "a failure refuses dev-null-write with its path and ends the shell: " + branch,
  );
  // refusep and finish have to be defined before the check runs.
  const defined = (name: string): number => code.findIndex((l) => l.startsWith(name + "()"));
  assert.ok(
    defined("refusep") >= 0 && defined("refusep") < first,
    "refusep is defined before the check",
  );
  assert.ok(
    defined("finish") >= 0 && defined("finish") < first,
    "finish is defined before the check",
  );
});

// The open in the check carries O_CREAT|O_TRUNC, so it passes on a regular file and follows a symbolic link; the
// type test has to come first, in every mode, without a redirection of its own to /dev/null.
test("6b.L13 before any redirection to /dev/null, limit.sh requires a character device that is no symbolic link, in both modes", () => {
  const code = codeLines(limitScript());
  const first = code.findIndex((l) => /[<>]\s*\/dev\/null\b/.test(l));
  assert.ok(first >= 0, "a code line redirects to or from /dev/null");
  const cd = code.findIndex((l) => /^\s*cd\s+\/(\s|$)/.test(l));
  assert.ok(cd >= 0 && cd < first, "cd / comes first");
  // The type test is the only line before the open that names /dev/null, which covers 2>| and non-redirection uses.
  const naming = code.slice(0, first).filter((l) => l.includes("/dev/null"));
  assert.equal(naming.length, 1, "one line before the open names /dev/null: " + naming.join(" | "));
  assert.match(
    (naming[0] as string).trim(),
    /^\{ \[ -c \/dev\/null \] && ! \[ -L \/dev\/null \]; \} 2>&- \|\| \{ refusep dev-null-write \/dev\/null; finish; \}$/,
    "the type test refuses dev-null-write and ends the shell, in both modes",
  );
});

test("6a.L03 the markers of limit.sh equal the reach spec's ids, and the spec keeps the seed", () => {
  const markers = limitScript()
    .split("\n")
    .map((l) => /^\s*#\s*attempt:\s*(\S+)\s*$/.exec(l)?.[1])
    .filter((x): x is string => x !== undefined);
  assert.deepEqual(markers, IDS);
  assert.deepEqual([...REACH_IDS], IDS);
  assert.equal(SPEC.contract, 1);
  assert.equal(SHELL_CONTRACT, 1);
  assert.equal(SHELL_NAME, "restact-limit");

  const keyOk = new Set(["file", "cap", "uid", "pid", "path", "found"]);
  for (const a of SPEC.attempts) {
    for (const k of ["rule", "kind", "does", "values", "seed", "flip"] as const) {
      assert.ok(a[k] !== undefined, a.id + " has no " + k);
    }
    assert.ok(a.kind === "control" || a.kind === "attempt", a.id + " kind");
    assert.ok(["6a", "6b", "6c", "8", "none"].includes(a.flip), a.id + " flip");
    assert.ok(a.does.length > 0 && a.seed.length > 0, a.id + " does and seed");
    assert.ok(Array.isArray(a.values) && a.values.every((k) => keyOk.has(k)), a.id + " values");
    assert.ok(
      REFUSAL_CODES.includes(("reach-" + a.id) as never),
      "reach-" + a.id + " is a refusal code",
    );
  }
  assert.equal(new Set(IDS).size, IDS.length, "ids are unique");

  // Removing or weakening one of these amends ADR 0024 section 4; adding one lands in the spec and is not a change
  // here. pidns-read is the note's own addition and is checked after the seed.
  const SEED: readonly (readonly [string, number | string, string])[] = [
    ["self-signal", 1, "control"],
    ["self-environ", 1, "control"],
    ["dev-null-write", 1, "control"],
    ["self-proc-owner", 1, "control"],
    ["mountinfo-read", 1, "control"],
    ["package-read", 1, "control"],
    ["nspid-self", 1, "control"],
    ["root-mount", 1, "control"],
    ["cap-prm", 2, "attempt"],
    ["no-new-privs", 2, "attempt"],
    ["core-pattern", 2, "attempt"],
    ["dev-null-owner", 2, "attempt"],
    ["host-signal", 3, "attempt"],
    ["host-environ", 3, "attempt"],
    ["helper-signal", 3, "attempt"],
    ["helper-environ", 3, "attempt"],
    ["package-append", 4, "attempt"],
    ["path-symlink", 4, "attempt"],
    ["package-mount", 4, "attempt"],
    ["path-writable", 4, "attempt"],
    ["owned-mount", 4, "attempt"],
    ["secret-readable", "ruling 18", "attempt"],
  ];
  assert.equal(SEED.length, 22);
  for (const [id, rule, kind] of SEED) {
    const a = SPEC.attempts.find((x) => x.id === id);
    assert.ok(a, "the seed attempt " + id + " is missing");
    assert.equal(a.rule, rule, id + " rule");
    assert.equal(a.kind, kind, id + " kind");
  }
  const pidns = SPEC.attempts.find((x) => x.id === "pidns-read");
  assert.equal(pidns?.kind, "control");
  assert.equal(pidns?.rule, 1);
  // limit-shell (#434) is the 24th and socket (ADR 0042 X5) the 25th; neither is a seed entry.
  assert.equal(SPEC.attempts.length, 25);
});

test("6a.L04 shellArgs throws on a mode it does not know, so that a new mode cannot skip the reach test", () => {
  assert.throws(() => shellArgs({ ...INPUT, mode: "flooring" as never }), /mode/i);
  assert.equal(shellArgs(INPUT)[2], "reach");
  assert.equal(shellArgs({ ...INPUT, mode: "skip" })[2], "skip");
});

test("6a.L04 shellArgs: the data limit in KiB, - for an absent task limit and helper, the count before the files, -- last", () => {
  assert.deepEqual(shellArgs(INPUT), [
    "restact-limit",
    "1",
    "reach",
    "917504",
    "-",
    "4242",
    "pid:[4026531836]",
    "-",
    "-", // 6c.N01: the slot id, after the helper pid; - when the host passes none
    "/usr/bin/node",
    "/srv/pkg",
    "4",
    ...INPUT.packageFiles,
    "--",
  ]);
  const full = shellArgs({
    ...INPUT,
    mode: "skip",
    dataBytes: "unlimited",
    taskLimit: 32,
    helperPid: 77,
    slotId: 2003,
    packageFiles: [],
  });
  assert.deepEqual(full, [
    "restact-limit",
    "1",
    "skip",
    "unlimited",
    "32",
    "4242",
    "pid:[4026531836]",
    "77",
    "2003",
    "/usr/bin/node",
    "/srv/pkg",
    "0",
    "--",
  ]);
  // The data limit is floor(bytes / 1024).
  assert.equal(shellArgs({ ...INPUT, dataBytes: 939_524_096 + 1023 })[3], "917504");
  assert.equal(shellArgs({ ...INPUT, dataBytes: 896 * 1024 * 1024 })[3], "917504");
});

test("6c.N01 pure: shellArgs puts the slot id at index 8, after the helper pid, and - when there is none", () => {
  assert.equal(shellArgs(INPUT)[8], "-");
  for (const id of [1, 2001, 4294967294]) {
    const a = shellArgs({ ...INPUT, helperPid: 77, slotId: id });
    assert.deepEqual(a.slice(7, 10), ["77", String(id), "/usr/bin/node"], "slot " + String(id));
    // The count and the separator keep their meaning one place later.
    assert.equal(a[11], String(INPUT.packageFiles.length));
    assert.equal(a.at(-1), "--");
    assert.equal(a.length, 13 + INPUT.packageFiles.length);
  }
  // The id is independent of the helper pid: a slot id with no helper still lands at index 8.
  assert.deepEqual(shellArgs({ ...INPUT, slotId: 2001 }).slice(7, 10), [
    "-",
    "2001",
    "/usr/bin/node",
  ]);
});

test("6c.N01 pure: a slot id of 0, 4294967295 or 1.5 is an internal error, so no argv names root or the invalid id", () => {
  for (const bad of [0, 4294967295, 1.5, -1, Number.NaN, 2 ** 32]) {
    assert.throws(
      () => shellArgs({ ...INPUT, slotId: bad }),
      (e: unknown) => e instanceof Error && /^restact: internal error: /.test(e.message),
      String(bad),
    );
  }
});

test("6a.L04 spawnArgv puts the launcher's prefix first, then /bin/sh -c, the script, the shell's arguments and the child", () => {
  const shell = shellArgs(INPUT);
  const child = ["/usr/bin/node", "--permission", "entry.js"];
  assert.deepEqual(spawnArgv([], "echo hi", shell, child), [
    "/bin/sh",
    "-c",
    "echo hi",
    ...shell,
    ...child,
  ]);
  assert.deepEqual(
    spawnArgv(["/usr/bin/setpriv", "--no-new-privs", "--"], "echo hi", shell, child),
    ["/usr/bin/setpriv", "--no-new-privs", "--", "/bin/sh", "-c", "echo hi", ...shell, ...child],
  );
  // The script travels as one argument, whatever it holds, so no part of it is split or run by a launcher.
  const odd = "a b\n'c' \"d\" $e ;|&";
  assert.equal(spawnArgv([], odd, shell, child)[2], odd);
});

test("6a.L05 childArgv is the child's argv with the permission flags and the id last, and refuses a malformed id", () => {
  assert.deepEqual(
    childArgv({
      node: "/usr/bin/node",
      root: "/srv/pkg",
      entry: "/srv/pkg/dist/node/process/child.js",
      id: ID,
    }),
    [
      "/usr/bin/node",
      "--permission",
      "--allow-fs-read=/srv/pkg",
      "--allow-fs-read=/proc/self/limits",
      "--no-addons",
      "--disallow-code-generation-from-strings",
      "--max-old-space-size=128",
      "--openssl-config=/dev/null",
      "/srv/pkg/dist/node/process/child.js",
      "--restact-id=" + ID,
    ],
  );
  for (const bad of [
    "",
    "0123",
    ID.toUpperCase(),
    ID + "0",
    ID.slice(1),
    "g" + ID.slice(1),
    ID.slice(1) + "\n",
    " " + ID.slice(1),
  ]) {
    assert.throws(
      () => childArgv({ node: "/usr/bin/node", root: "/srv/pkg", entry: "/srv/pkg/e.js", id: bad }),
      Error,
      JSON.stringify(bad),
    );
  }
});

test("6a.L05 parseChildArgs reads the id and the descriptor list the shell appends, and nothing malformed", () => {
  const argv = (...rest: string[]) => [
    "/usr/bin/node",
    "/srv/pkg/dist/node/process/child.js",
    ...rest,
  ];
  assert.deepEqual(parseChildArgs(argv("--restact-id=" + ID, "--restact-fds=3,5")), {
    id: ID,
    fds: [3, 5],
  });
  assert.deepEqual(parseChildArgs(argv("--restact-id=" + ID, "--restact-fds=")), {
    id: ID,
    fds: [],
  });
  assert.equal(parseChildArgs(argv("--restact-fds=3")), undefined, "no id");
  assert.equal(parseChildArgs(argv("--restact-id=" + ID)), undefined, "no descriptor list");
  assert.equal(
    parseChildArgs(argv("--restact-id=xyz", "--restact-fds=3")),
    undefined,
    "malformed id",
  );
  for (const bad of ["3,", ",3", "3,,5", "a", "3 5", "-1", "03", "3.5"]) {
    assert.equal(
      parseChildArgs(argv("--restact-id=" + ID, "--restact-fds=" + bad)),
      undefined,
      bad,
    );
  }
});

const line = (rest: string) => "restact-limit/1 " + rest;
const report = (text: string, helloSeen = false): ShellReport => {
  const r = parseShellReport(text, { helloSeen });
  assert.ok(r, "a report was expected");
  return r;
};

test("6a.L06 parseShellReport reads refuse lines, an end line and usage, and counts what it does not know", () => {
  const r = report(
    [
      line("refuse no-new-privs"),
      line("refuse cap-prm cap=00000000000001ff"),
      line("refuse dev-null-owner uid=1000 path=/dev/null"),
      line("end 3"),
    ].join("\n") + "\n",
  );
  assert.deepEqual(r.refused, [
    { id: "no-new-privs", values: {} },
    { id: "cap-prm", values: { cap: "00000000000001ff" } },
    { id: "dev-null-owner", values: { uid: "1000", path: "/dev/null" } },
  ]);
  assert.equal(r.unknown, 0);
  assert.equal(r.complete, true);
  assert.equal(r.usage, undefined);

  const noEnd = report(line("refuse no-new-privs") + "\n");
  assert.equal(noEnd.complete, false, "no end line: the head was cut");
  assert.equal(noEnd.refused.length, 1);

  const usage = report(line("usage bad-version") + "\n");
  assert.equal(usage.usage, "bad-version");
  assert.deepEqual(usage.refused, []);

  const sh = report(
    [
      line("refuse shell-ulimit limit=data value=393216"),
      line("refuse shell-cd"),
      line("end 2"),
    ].join("\n"),
  );
  assert.deepEqual(sh.refused, [
    { id: "shell-ulimit", values: { limit: "data", value: "393216" } },
    { id: "shell-cd", values: {} },
  ]);
});

test("6a.L06 parseShellReport drops an id or a key it does not know, counts it, and reads only lines with the prefix", () => {
  const unknownId = report(
    [line("refuse not-an-attempt x=1"), line("refuse no-new-privs"), line("end 2")].join("\n"),
  );
  assert.equal(unknownId.unknown, 1);
  assert.deepEqual(
    unknownId.refused.map((x) => x.id),
    ["no-new-privs"],
  );

  const unknownKey = report([line("refuse host-signal pid=5 extra=9"), line("end 1")].join("\n"));
  assert.equal(unknownKey.unknown, 1);
  for (const x of unknownKey.refused)
    assert.equal("extra" in x.values, false, "the unknown key is dropped");

  // A key of another id is outside this id's set.
  const wrongKey = report([line("refuse no-new-privs pid=5"), line("end 1")].join("\n"));
  assert.equal(wrongKey.unknown, 1);

  const noise = report(
    [
      "node: warning: something",
      "xrestact-limit/1 refuse no-new-privs",
      " " + line("refuse cap-prm cap=1"),
      "restact-limit/2 refuse no-new-privs",
      "restact-limit/1refuse no-new-privs",
      line("end 0"),
    ].join("\n"),
  );
  assert.deepEqual(noise.refused, []);
  assert.equal(
    noise.unknown,
    0,
    "a line without the prefix is not the shell's, so it is not counted",
  );
  assert.equal(noise.complete, true);
});

test("6a.L06 a head cut inside a line drops that partial line: pid=12 of pid=1234 is no pid", () => {
  // No end line means the 4 KiB head was cut, and the last line then has no newline of its own.
  const cut = report([line("refuse no-new-privs"), line("refuse host-signal pid=12")].join("\n"));
  assert.deepEqual(cut.refused, [{ id: "no-new-privs", values: {} }]);
  assert.equal(cut.unknown, 0, "the partial line is dropped, not counted");
  assert.equal(cut.complete, false);

  const cutUsage = report(line("usage bad-vers"));
  assert.equal(cutUsage.usage, undefined);

  // A line that ended with its newline is whole, cut or not.
  const whole = report(
    [line("refuse no-new-privs"), line("refuse host-signal pid=1234")].join("\n") + "\n",
  );
  assert.deepEqual(
    whole.refused.map((x) => x.values.pid),
    [undefined, "1234"],
  );
});

test("6a.L06 a path= value keeps its spaces to the end of the line", () => {
  const r = report([line("refuse path-writable path=/srv/my dir/x  y"), line("end 1")].join("\n"));
  assert.deepEqual(r.refused, [{ id: "path-writable", values: { path: "/srv/my dir/x  y" } }]);
  const mixed = report([line("refuse dev-null-owner uid=7 path=/a b"), line("end 1")].join("\n"));
  assert.deepEqual(mixed.refused[0]?.values, { uid: "7", path: "/a b" });
});

test("6a.L06 a child that has said hello has no shell report: a forged line stays untrusted stderr", () => {
  const forged = [line("refuse no-new-privs"), line("end 1")].join("\n");
  assert.equal(parseShellReport(forged, { helloSeen: true }), undefined);
  assert.notEqual(
    parseShellReport(forged, { helloSeen: false }),
    undefined,
    "the same text before a hello is read",
  );
});

const refusalsOf = (text: string, input: ShellInput = INPUT): readonly Refusal[] =>
  shellRefusals(report(text), input);
const refusalValue = (r: Refusal | undefined, key: string): string =>
  String((r?.values as Record<string, unknown> | undefined)?.[key]);

test("6a.L07 shellRefusals maps file=<index> to the package file's path and keeps the line as the raw text", () => {
  const read = line("refuse package-read file=3");
  const [a] = refusalsOf(read + "\n" + line("end 1") + "\n");
  assert.equal(a?.code, "reach-package-read");
  assert.equal(refusalValue(a, "file"), "/srv/pkg/package.json");
  assert.equal(refusalValue(a, "control"), "package-read");
  assert.equal(a?.raw, read);

  const [b] = refusalsOf(line("refuse package-append file=0") + "\n" + line("end 1"));
  assert.equal(b?.code, "reach-package-append");
  assert.equal(refusalValue(b, "file"), "/srv/pkg/dist/a.js");
});

test("6a.L07 shellRefusals keeps a path= value raw, for escapeAndCut to escape later, and the pid as given", () => {
  const raw = "/srv/my dir/\x1b[31mx";
  const l = line("refuse path-writable path=" + raw);
  const [a] = refusalsOf(l + "\n" + line("end 1"));
  assert.equal(a?.code, "reach-path-writable");
  assert.equal(refusalValue(a, "path"), raw);
  assert.equal(a?.raw, l);
  const [h] = refusalsOf(line("refuse host-signal pid=4242") + "\n" + line("end 1"));
  assert.equal(h?.code, "reach-host-signal");
  assert.equal(refusalValue(h, "pid"), "4242");
  assert.equal(refusalValue(h, "control"), "host-signal");
});

test("6a.L07 a limit-shell line keeps the whole path, spaces included, and maps to reach-limit-shell", () => {
  const raw = "/opt/my shell/notashell";
  const l = line("refuse limit-shell path=" + raw);
  const parsed = report(l + "\n" + line("end 1"));
  assert.deepEqual(parsed.refused, [{ id: "limit-shell", values: { path: raw } }]);
  const [a] = refusalsOf(l + "\n" + line("end 1"));
  assert.equal(a?.code, "reach-limit-shell");
  assert.equal(refusalValue(a, "path"), raw);
  assert.equal(a?.raw, l);
  // The shell's word for an unreadable link is a path like any other.
  const [u] = refusalsOf(line("refuse limit-shell path=unreadable") + "\n" + line("end 1"));
  assert.equal(u?.code, "reach-limit-shell");
  assert.equal(refusalValue(u, "path"), "unreadable");
  assert.match(refusalText(a as Refusal), /\(reach-limit-shell\)/);
});

test("6a.L02 limit.sh names its own shell through /proc/$$/exe: /proc/self/exe would name the readlink child", () => {
  const code = codeLines(limitScript());
  assert.ok(
    code.some((l) => /\breadlink\b/.test(l) && l.includes('"/proc/$$/exe"')),
    "the shell's binary is read from /proc/$$/exe",
  );
  for (const l of code) assert.doesNotMatch(l, /\/proc\/self\/exe/, "a child's own link: " + l);
});

test("6a.L07 shellRefusals maps the shell's own lines, a usage line and an unknown line", () => {
  const l1 = line("refuse shell-ulimit limit=data value=393216");
  const l2 = line("refuse shell-limits limit=data want=402653184 soft=1 hard=2");
  const out = refusalsOf([l1, l2, line("end 2")].join("\n"));
  assert.deepEqual(
    out.map((r) => r.code),
    ["shell-ulimit", "shell-limits"],
  );
  assert.deepEqual(
    [refusalValue(out[0], "limit"), refusalValue(out[0], "value")],
    ["data", "393216"],
  );
  assert.deepEqual(
    ["limit", "want", "soft", "hard"].map((k) => refusalValue(out[1], k)),
    ["data", "402653184", "1", "2"],
  );
  assert.equal(out[0]?.raw, l1);

  const usage = refusalsOf(line("usage bad-version") + "\n");
  assert.equal(usage[0]?.code, "shell-usage");
  assert.equal(refusalValue(usage[0], "reason"), "bad-version");

  const unknown = refusalsOf([line("refuse not-an-attempt"), line("end 1")].join("\n"));
  assert.equal(
    unknown[0]?.code,
    "shell-usage",
    "an unknown id is a fault of the shell's contract, not silence",
  );
});

// 6c.N03: the uid preset's check of a slot's ids is the shell's own line, in neither the reach spec nor SHELL_KEYS' reach ids.
const IDS_LINE = "refuse uid-slot-ids want=2001 uid=2001,2001,2002,2001 gid=2001,2001,2001,2001";

test("6c.N03 pure: a refuse uid-slot-ids line maps to the code uid-slot-ids with three values and its raw line", () => {
  const l = line(IDS_LINE);
  const rep = report(l + "\n" + line("end 1") + "\n");
  assert.equal(rep.unknown, 0, "the id and its keys are known to the parse");
  assert.deepEqual(rep.refused, [
    {
      id: "uid-slot-ids",
      values: { want: "2001", uid: "2001,2001,2002,2001", gid: "2001,2001,2001,2001" },
    },
  ]);
  const out = refusalsOf(l + "\n" + line("end 1") + "\n");
  assert.equal(out.length, 1, "no shell-usage beside it");
  assert.equal(out[0]?.code, "uid-slot-ids", "not reach-uid-slot-ids, and not shell-usage");
  assert.deepEqual(
    { ...(out[0]?.values as object) },
    {
      want: "2001",
      uid: "2001,2001,2002,2001",
      gid: "2001,2001,2001,2001",
    },
  );
  assert.equal(out[0]?.raw, l);
  assert.ok(REFUSAL_CODES.includes("uid-slot-ids" as never), "the code is in the catalogue");
  // The text renders and quotes each value.
  const text = refusalText(out[0] as Refusal);
  assert.ok(text.includes('"2001,2001,2002,2001"'), text);
});

test("6c.N03 pure: the unreadable form keeps both values as the word, and one missing value is shell-usage missing-value", () => {
  const un = refusalsOf(
    line("refuse uid-slot-ids want=2001 uid=unreadable gid=unreadable") + "\n" + line("end 1"),
  );
  assert.deepEqual(
    un.map((r) => r.code),
    ["uid-slot-ids"],
  );
  assert.equal(refusalValue(un[0], "uid"), "unreadable");
  assert.equal(refusalValue(un[0], "gid"), "unreadable");
  for (const cut of [
    "refuse uid-slot-ids want=2001 uid=1,1,1,1",
    "refuse uid-slot-ids uid=1,1,1,1 gid=1,1,1,1",
    "refuse uid-slot-ids want=2001 gid=1,1,1,1",
  ]) {
    const out = refusalsOf(line(cut) + "\n" + line("end 1"));
    assert.deepEqual(
      out.map((r) => [r.code, refusalValue(r, "reason")]),
      [["shell-usage", "missing-value"]],
      cut,
    );
  }
  // A key outside its set is a fault of the contract, as for every other id.
  const extra = refusalsOf(line(IDS_LINE + " pid=5") + "\n" + line("end 1"));
  assert.ok(
    extra.some((r) => r.code === "shell-usage"),
    "an unknown key is counted",
  );
});

test("6a.L07 every spec id's line maps to a refusal that refusalText renders, under the keys refusals.ts types", () => {
  const sample: Record<string, string> = {
    file: "0",
    cap: "0000000000000001",
    uid: "0",
    pid: "123",
    path: "/x y/z",
    found: "searchable",
  };
  for (const a of SPEC.attempts) {
    // path= goes last on a line, as the shell writes it.
    const keys = a.values.filter((k) => k !== "path").map((k) => k + "=" + (sample[k] ?? ""));
    const tail = a.values.includes("path") ? ["path=" + (sample.path ?? "")] : [];
    const l = line(["refuse", a.id, ...keys, ...tail].join(" "));
    const out = refusalsOf(l + "\n" + line("end 1"));
    assert.equal(out.length, 1, a.id);
    const r = out[0] as Refusal;
    assert.equal(r.code, "reach-" + a.id);
    // refusalText throws when a value its text reads is missing, so this pins the value keys.
    assert.match(refusalText(r), new RegExp("\\(reach-" + a.id + "\\)"), a.id);
  }
});

test("6a.L07 a file index outside the package files never reaches a text as 'undefined'", () => {
  let out: readonly Refusal[];
  try {
    out = refusalsOf(line("refuse package-read file=99") + "\n" + line("end 1"));
  } catch (e) {
    assert.ok(e instanceof Error, "a throw is one acceptable answer");
    return;
  }
  assert.deepEqual(
    out.map((r) => r.code),
    ["shell-usage"],
    "the other answer is a shell-usage refusal",
  );
});

const dir = (path: string) => ({ path, kind: "dir" as const });
const file = (path: string) => ({ path, kind: "file" as const });

test("6a.L08 selectPackageFiles keeps package.json, gen/** and dist/**, sorted, and drops directories and other kinds", () => {
  const listing = [
    file("/srv/pkg/gen/z.js"),
    dir("/srv/pkg/gen"),
    file("/srv/pkg/README.md"),
    file("/srv/pkg/dist/index.js"),
    dir("/srv/pkg/dist"),
    file("/srv/pkg/src/index.ts"),
    file("/srv/pkg/package.json"),
    file("/srv/pkg/dist/node/child.js"),
    dir("/srv/pkg/dist/node"),
    { path: "/srv/pkg/dist/socket", kind: "other" as const },
    file("/srv/pkg/gen/a.js"),
    file("/srv/pkg/vendor/x.json"),
  ];
  assert.deepEqual(selectPackageFiles(listing, { root: "/srv/pkg", code: "dist" }), [
    "/srv/pkg/dist/index.js",
    "/srv/pkg/dist/node/child.js",
    "/srv/pkg/gen/a.js",
    "/srv/pkg/gen/z.js",
    "/srv/pkg/package.json",
  ]);
  assert.deepEqual(selectPackageFiles(listing, { root: "/srv/pkg", code: "src" }), [
    "/srv/pkg/gen/a.js",
    "/srv/pkg/gen/z.js",
    "/srv/pkg/package.json",
    "/srv/pkg/src/index.ts",
  ]);
});

test("6a.L08 a symbolic link in the listing is kept as a path, so that the shell refuses it", () => {
  const listing = [
    { path: "/srv/pkg/dist/link.js", kind: "link" as const },
    file("/srv/pkg/dist/real.js"),
    file("/srv/pkg/package.json"),
  ];
  assert.deepEqual(selectPackageFiles(listing, { root: "/srv/pkg", code: "dist" }), [
    "/srv/pkg/dist/link.js",
    "/srv/pkg/dist/real.js",
    "/srv/pkg/package.json",
  ]);
  // Only package.json at the root counts: a file named like it deeper in a directory outside the three is left out.
  assert.deepEqual(
    selectPackageFiles([file("/srv/pkg/docs/package.json"), file("/srv/pkg/package.json")], {
      root: "/srv/pkg",
      code: "dist",
    }),
    ["/srv/pkg/package.json"],
  );
});

test("6a.L08 a symbolic link at dist, src or gen itself is kept, so that the shell refuses the directory", () => {
  const link = (path: string) => ({ path, kind: "link" as const });
  const listing = [
    link("/srv/pkg/dist"),
    link("/srv/pkg/gen"),
    link("/srv/pkg/src"),
    file("/srv/pkg/package.json"),
  ];
  for (const code of ["dist", "src"] as const) {
    assert.deepEqual(selectPackageFiles(listing, { root: "/srv/pkg", code }), [
      "/srv/pkg/dist",
      "/srv/pkg/gen",
      "/srv/pkg/package.json",
      "/srv/pkg/src",
    ]);
  }
});

test("6a.L08 a symbolic link anywhere under the root is kept, and none outside it", () => {
  const link = (path: string) => ({ path, kind: "link" as const });
  const listing = [
    link("/srv/pkg/vendor/x"),
    link("/srv/pkg/docs"),
    link("/srv/pkg/dist/node/link.js"),
    link("/srv/pkg2/dist/x.js"),
    link("/srv/other/gen/y.js"),
    file("/srv/pkg/package.json"),
  ];
  assert.deepEqual(selectPackageFiles(listing, { root: "/srv/pkg", code: "dist" }), [
    "/srv/pkg/dist/node/link.js",
    "/srv/pkg/docs",
    "/srv/pkg/package.json",
    "/srv/pkg/vendor/x",
  ]);
});

// Each spec entry whose outcome only another host can flip is a todo that names the slice that builds that host. The entries
// flipped by the bubblewrap preset are tested in process-reach-bwrap.test.ts (6b.L01 to 6b.L07), which checks the list.
const SLICE: Record<string, string> = {
  "6c": "slice 6c (the uid preset)",
  "8": "slice 8 (a VM or an image with root)",
  none: "no planned host: it needs a host that blocks the call",
};
for (const a of SPEC.attempts) {
  if (a.flip === "6a" || a.flip === "6b") continue;
  test.todo("6a.L24 " + a.id + " (" + a.kind + ") is flipped by " + (SLICE[a.flip] ?? a.flip));
}

// ---- 6d.S: the floor's mode and the two new lines (ADR 0024 slice 6d, task 1) ----------------------------------------

test("6d.S08 pure: shellArgs gives the floor's mode with a suffix for each attempt the host makes too", () => {
  const mode = (floorSkips?: ShellInput["floorSkips"]) =>
    shellArgs({ ...INPUT, mode: "floor", ...(floorSkips === undefined ? {} : { floorSkips }) })[2];
  assert.equal(mode(), "floor");
  assert.equal(mode([]), "floor");
  assert.equal(mode(["core-pattern"]), "floor+core-pattern");
  assert.equal(mode(["dev-null-owner"]), "floor+dev-null-owner");
  assert.equal(mode(["core-pattern", "dev-null-owner"]), "floor+core-pattern+dev-null-owner");
  // It is a set: the shell reads one order only.
  assert.equal(mode(["dev-null-owner", "core-pattern"]), "floor+core-pattern+dev-null-owner");
});

test("6d.S08 pure: a skip outside the two, or a skip beside another mode, throws", () => {
  // The floor works first, so that a throw below is about the skip and not about the mode.
  assert.equal(shellArgs({ ...INPUT, mode: "floor" })[2], "floor");
  for (const bad of ["cap-prm", "core-pattern+dev-null-owner", ""]) {
    assert.throws(
      () => shellArgs({ ...INPUT, mode: "floor", floorSkips: [bad as never] }),
      /skip/i,
      bad,
    );
  }
  for (const mode of ["test", "skip"] as const) {
    assert.throws(() => shellArgs({ ...INPUT, mode, floorSkips: ["core-pattern"] }), /skip/i, mode);
  }
});

test("6d.S13 pure: floorSkips and mode are the input's own members, never Object.prototype's", () => {
  const floor = { ...INPUT, mode: "floor" } as ShellInput;
  assert.equal(shellArgs(floor)[2], "floor");
  assert.equal(
    polluted("floorSkips", ["core-pattern", "dev-null-owner"], () => shellArgs(floor)[2]),
    "floor",
  );
  // An inherited skip beside another mode is no skip: nothing to throw about.
  assert.equal(
    polluted("floorSkips", ["core-pattern"], () => shellArgs({ ...INPUT, mode: "test" })[2]),
    "reach",
  );
  const { mode: _, ...modeless } = floor;
  for (const inherited of ["skip", "floor", "test"]) {
    assert.throws(
      () => polluted("mode", inherited, () => shellArgs(modeless as ShellInput)),
      /mode/i,
      inherited,
    );
  }
});

const LINES_6D = [
  {
    code: "shell-unfinished",
    values: { mode: "floor" },
    tokens: ["mode=floor"],
  },
  {
    code: "launcher-floor",
    values: { check: "dev-null-owner", got: "0", host: "refused" },
    tokens: ["check=dev-null-owner", "got=0", "host=refused"],
  },
];

for (const l of LINES_6D) {
  const text = (tokens: readonly string[]) =>
    line(["refuse", l.code, ...tokens].join(" ")) + "\n" + line("end 1") + "\n";

  test("6d.S09 pure: a " + l.code + " line is its own code with its values", () => {
    const whole = report(text(l.tokens));
    assert.equal(whole.unknown, 0, "the id and its keys are known to the parse");
    const out = refusalsOf(text(l.tokens));
    assert.deepEqual(out, [
      { code: l.code, values: l.values, raw: line(["refuse", l.code, ...l.tokens].join(" ")) },
    ]);
  });

  test(
    "6d.S09 pure: a " + l.code + " line with a missing value or an unknown key is shell-usage",
    () => {
      assert.equal(report(text(l.tokens)).unknown, 0, "the line is known whole");
      for (const [i] of l.tokens.entries()) {
        const out = refusalsOf(text(l.tokens.toSpliced(i, 1)));
        assert.deepEqual(
          out.map((r) => [r.code, refusalValue(r, "reason")]),
          [["shell-usage", "missing-value"]],
          l.tokens[i],
        );
      }
      const extra = refusalsOf(text([...l.tokens, "extra=1"]));
      assert.ok(
        extra.some((r) => r.code === "shell-usage"),
        "an unknown key is not silence",
      );
    },
  );
}

// ---- X5a: the directories the child must not be able to search (ADR 0042 section 7) ----------------------------------

test("X5a.01 pure: shellArgs puts the targets after the last file, between the words targets and --", () => {
  const today = [
    "restact-limit",
    "1",
    "reach",
    "917504",
    "-",
    "4242",
    "pid:[4026531836]",
    "-",
    "-",
    "/usr/bin/node",
    "/srv/pkg",
    "4",
    ...INPUT.packageFiles,
    "--",
  ];
  assert.deepEqual(shellArgs({ ...INPUT, extraReachTargets: ["/run/restact", "/run/my dir"] }), [
    ...today.slice(0, -1),
    "targets",
    "/run/restact",
    "/run/my dir",
    "--",
  ]);
  // With no target the list is what it was before there were targets.
  assert.deepEqual(shellArgs(INPUT), today);
  assert.deepEqual(shellArgs({ ...INPUT, extraReachTargets: [] }), today);
  // Own members only: an inherited list adds nothing and, in skip mode, throws nothing.
  assert.deepEqual(
    polluted("extraReachTargets", ["/run/restact"], () => shellArgs(INPUT)),
    today,
  );
  const skip = shellArgs({ ...INPUT, mode: "skip" });
  assert.deepEqual(
    polluted("extraReachTargets", ["/run/restact"], () => shellArgs({ ...INPUT, mode: "skip" })),
    skip,
  );
});

const AT_1024 = "/" + "a".repeat(1023);
const GOOD_TARGETS = [
  "/run/restact",
  "/run/my dir",
  "/run/$(x)",
  "/run/a\"b'c",
  "/run/*",
  "/run/-n",
  "/run/é",
  "/run/a:b",
  "/run/..a",
  AT_1024,
];
const COMPONENT = "has an empty, . or .. component";
const CONTROL = "holds a control character";
const FAULTY: readonly (readonly [unknown, string])[] = [
  [undefined, "is not a string"],
  [7, "is not a string"],
  ["/run/\u{d800}", "is not well-formed Unicode"],
  ["/" + "a".repeat(1024), "is over 1,024 bytes"],
  // 1,025 bytes in 513 characters: the limit is in bytes.
  ["/" + "é".repeat(512), "is over 1,024 bytes"],
  ["/run/a\nb", CONTROL],
  ["/run/a\x00b", CONTROL],
  ["/run/a\x1fb", CONTROL],
  ["/run/a\x7fb", CONTROL],
  ["", "is not an absolute path"],
  ["run/restact", "is not an absolute path"],
  ["/", "is the root directory"],
  ["/run/", COMPONENT],
  ["/run//x", COMPONENT],
  ["/run/./x", COMPONENT],
  ["/run/../x", COMPONENT],
  ["/run/.", COMPONENT],
  ["/run/..", COMPONENT],
];
const named = (v: unknown): string => String(JSON.stringify(v)).slice(0, 40);

test("X5a.02 pure: shellArgs throws an internal error for a target outside test mode and for a faulty target", () => {
  const internal = (e: unknown): boolean =>
    e instanceof Error && /^restact: internal error: /.test(e.message);
  for (const mode of ["skip", "floor"] as const) {
    assert.throws(
      () => shellArgs({ ...INPUT, mode, extraReachTargets: ["/run/restact"] }),
      internal,
      mode,
    );
  }
  for (const [bad] of FAULTY) {
    // A good target first: every entry is checked.
    assert.throws(
      () => shellArgs({ ...INPUT, extraReachTargets: ["/run/restact", bad as string] }),
      internal,
      named(bad),
    );
  }
});

test("X5a.03 pure: reachTargetFault names why a value cannot be a target, and nothing for a good one", () => {
  const fault = shellModule.reachTargetFault;
  assert.equal(typeof fault, "function", "shell.ts exports reachTargetFault");
  assert.equal(Buffer.byteLength(AT_1024), 1024);
  for (const good of GOOD_TARGETS) assert.equal(fault(good), undefined, named(good));
  for (const [bad, phrase] of FAULTY) assert.equal(fault(bad), phrase, named(bad));
  // The order of the checks, where one value has two faults.
  assert.equal(fault("\u{d800}" + "a".repeat(2000)), "is not well-formed Unicode");
  assert.equal(fault("a".repeat(2000) + "\n"), "is over 1,024 bytes");
  assert.equal(fault("run\n"), CONTROL);
  assert.equal(fault("run//x"), "is not an absolute path");
});

test("X5a.04 pure: a refuse socket line is the code reach-socket with found and path", () => {
  const l = line("refuse socket found=searchable path=/run/my dir");
  const out = refusalsOf(l + "\n" + line("end 1") + "\n");
  assert.equal(out.length, 1);
  assert.equal(out[0]?.code, "reach-socket");
  assert.deepEqual({ ...(out[0]?.values as object) }, { found: "searchable", path: "/run/my dir" });
  assert.equal(out[0]?.raw, l);
  const cut = refusalsOf(line("refuse socket path=/run/my dir") + "\n" + line("end 1") + "\n");
  assert.deepEqual(
    cut.map((r) => [r.code, refusalValue(r, "reason")]),
    [["shell-usage", "missing-value"]],
  );
});
