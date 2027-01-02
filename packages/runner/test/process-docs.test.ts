// The operator's guides against the texts and jobs they repeat (ADR 0024 slice 8, task 7; ADR 0042 X7, whose rows are in
// external-guide-checks.ts). Pure: it needs no build. lint runs this file on a docs-only change.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  globSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import "./external-guide-checks.ts";
import { MIN_QUEUED_BYTES } from "../src/limits.ts";
import {
  checkProcessOptions,
  MAX_PROCESSES,
  MEMORY_LIMIT,
  MIB,
  TASK_LIMIT,
  UID_MIN_PROCESSES,
  wasmClamp,
} from "../src/process/options.ts";
import {
  REFUSAL_CODES,
  type Refusal,
  type RefusalCode,
  refusalText,
} from "../src/process/refusals.ts";
import { NOT_CONTAINED, YAMA_WARNINGS } from "../src/process/report.ts";
import { type Launch, podmanLauncher } from "./process-operator-launchers.ts";

const repo = new URL("../../../", import.meta.url);
const PAGE = "docs/process-executor.md";

function page(): string {
  const url = new URL(PAGE, repo);
  assert.ok(existsSync(url), PAGE + " does not exist");
  return readFileSync(url, "utf8");
}

// The lines under one `## ` heading, up to the next.
function section(title: string): string[] {
  const lines = page().split("\n");
  const start = lines.indexOf("## " + title);
  assert.ok(start >= 0, PAGE + ' has no "## ' + title + '" heading');
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

// These codes have a Fix that depends on what the host found, so no one sentence of theirs can be required of the page.
const VARYING: Partial<Record<RefusalCode, [object, object]>> = {
  "host-file-unreadable": [{}, { reason: "malformed" }],
  "cgroup-pids": [{}, { fitMaxProcesses: 2 }],
  "cgroup-oom-group": [{}, { fitMaxProcesses: 2 }],
  "setpriv-writable": [{}, { program: "/bin/setpriv" }],
  "bwrap-apparmor": [{}, { release: "ubuntu 24.04" }],
  "helper-start": [{}, { step: "kill" }],
  "uid-slot-ids": [{}, { uid: "unreadable" }],
  "bwrap-init": [{}, { check: "status" }],
  "proof-canary-lost": [{}, { canary: "reap shell" }],
  "proof-end": [{}, { check: "uid", pid: 0 }],
  "launcher-floor": [{}, { check: "host-read" }],
  "uid-program-unlisted": [{}, { program: "/etc/nsswitch.conf" }],
  "uid-range": [{}, { fitUidBase: 98304 }],
  "uid-range-busy": [{}, { fitUidBase: 98304 }],
};

// One or two phrases a reader needs from each of those, with the values that make refusals.ts print it, so that a
// phrase which leaves the source fails here too.
const PHRASES: Partial<Record<RefusalCode, [object, string][]>> = {
  "host-file-unreadable": [
    [{ reason: "permission" }, "let the host's uid read that file"],
    [{ reason: "no-cgroup2-mount" }, "cgroup v1 alone is not supported"],
    [
      { reason: "permission", path: "/proc/7733/environ", launcher: "operator" },
      "for children under another uid use the uid preset",
    ],
  ],
  "cgroup-pids": [[{}, "raise that cgroup's pids limit"]],
  "cgroup-oom-group": [[{}, "singleProcessOOMKill: true"]],
  "setpriv-writable": [[{ program: "/bin/setpriv" }, "apk add setpriv"]],
  "bwrap-apparmor": [
    [
      { release: "ubuntu 24.04" },
      "on the host itself, not in a container, load Ubuntu's bwrap-userns-restrict profile",
    ],
    [{}, "use the uid preset with an init"],
  ],
  "helper-start": [[{ step: "kill" }, "restart the container, not the host process"]],
  "uid-slot-ids": [
    [{ uid: "unreadable" }, "seccomp profile denies a slot its own /proc/self/status"],
  ],
  "bwrap-init": [[{ check: "status" }, "bwrap --version"]],
  "proof-canary-lost": [
    [{ canary: "reap shell" }, "start /bin/sleep and exit 0"],
    [{}, "lower memoryLimitBytes"],
  ],
  "proof-end": [
    [{}, "ends every process of the child within 1 s"],
    [{ check: "end" }, "only once nothing of that child is left"],
  ],
  // Every sentence whole.
  "uid-program-unlisted": [
    [
      {},
      "install the distribution's dynamically linked program at that path, so that the loader lists what it loads (LD_TRACE_LOADED_OBJECTS=1 on glibc, --list on musl), or use the bubblewrap preset",
    ],
    [
      { program: "/etc/nsswitch.conf" },
      "correct the passwd, group, passwd_compat and group_compat lines of /etc/nsswitch.conf, so that each holds only service names and closed [...] actions, or use the bubblewrap preset",
    ],
    [
      { program: "libnss_sss.so.2" },
      "install that library and run ldconfig, or change the account lines of /etc/nsswitch.conf so that neither they nor glibc's defaults bring in its service, or use the bubblewrap preset",
    ],
    [
      { status: "a search directory is not an absolute path" },
      "make every directory in that file an absolute path, or use the bubblewrap preset",
    ],
    [
      { status: "the loader file was replaced" },
      "restart the host, so that it runs with the loader that is installed now, or use the bubblewrap preset",
    ],
    [
      { status: "the architecture is not known" },
      "use the bubblewrap preset: under a loader named libc.so this check knows x64 and arm64 alone",
    ],
  ],
  // Both sentences whole: each is short, and the page holds both.
  "launcher-floor": [
    [
      {},
      "start the child as the host's own uid with no added capability: give `systemd-run` a `--uid` or run it as `systemd-run --user`, or use a rootless container",
    ],
    [
      { check: "host-read" },
      "start the child as the host's own uid and gid, with a Node binary that the host can read, in the host's user namespace or one that the host's uid made; for children under another uid use the uid preset",
    ],
  ],
  // The sentence without a figure whole, so that the page still holds what 8.D02 required.
  "uid-range": [
    [
      {},
      "set a uidBase whose maxProcesses + 1 ids are all at most 4294967294, mapped in uid_map and gid_map, none of them the host's own uid or gid or one of its supplementary groups, and named by no account file (as an id, a primary gid or a decimal account name) and no subordinate range",
    ],
    [
      { fitUidBase: 98304 },
      "passes this check on this host, and files that its ids own are not looked for",
    ],
  ],
  "uid-range-busy": [
    [
      {},
      "restart the container or the systemd unit (systemctl restart UNIT), not the host process alone. If the pids belong to another running pool, leave it running and set a different uidBase after checking that the new range owns no files and overlaps no other pool, including idle slots",
    ],
    [{ fitUidBase: 98304 }, "the host saw no process in the range starting at uidBase 98304"],
  ],
};

// Any value a text reads is present; the optional keys are present only when a variant names them. program is optional
// except in the uid-program codes.
function textFor(code: RefusalCode, over: object = {}): string {
  const given: Record<string, unknown> = {
    reason: "absent",
    helper: "no",
    ownUserNamespace: "yes",
    died: "yes",
    ...over,
  };
  const has = (k: string) =>
    Object.hasOwn(given, k) ||
    !(k.startsWith("fit") || k === "last" || (k === "program" && !code.startsWith("uid-program-")));
  const value = (k: string) => (Object.hasOwn(given, k) ? given[k] : 1);
  const values = new Proxy(
    {},
    {
      get: (_, k) => (has(String(k)) ? value(String(k)) : undefined),
      getOwnPropertyDescriptor: (_, k) =>
        has(String(k)) ? { configurable: true, value: value(String(k)) } : undefined,
    },
  );
  return refusalText({ code, values } as unknown as Refusal);
}

function lineOf(code: RefusalCode, label: "Fix" | "Opt-out", over: object = {}): string {
  const line = textFor(code, over)
    .split("\n")
    .find((l) => l.startsWith(label + ": "));
  assert.ok(line !== undefined, code + " prints no " + label + " line");
  return line.slice(label.length + 2);
}

const fixOf = (code: RefusalCode, over: object = {}) => lineOf(code, "Fix", over).slice(0, -1);

// The lines of one `### ` entry, up to the next heading of its level or above.
function entry(lines: string[], title: string): string[] {
  const start = lines.indexOf("### " + title);
  assert.ok(start >= 0, PAGE + ' has no "### ' + title + '" heading');
  const end = lines.findIndex((l, i) => i > start && /^##(#)? /.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

const plain = (s: string) => s.replaceAll("`", "").toLowerCase();

// The system of a job's machine as a reader knows it: ubuntu-26.04 is Ubuntu 26.04.
function systemOf(job: string): string {
  const ci = readFileSync(new URL(".github/workflows/ci.yml", repo), "utf8");
  const text = ci.slice(ci.indexOf("\njobs:\n")).split(/^(?= {2}[\w-]+:$)/m);
  const own = text.find((t) => t.startsWith(`  ${job}:\n`)) ?? "";
  const version = /^ {4}runs-on: ubuntu-([\d.]+)$/m.exec(own)?.[1];
  assert.ok(version, `ci.yml has no job ${job} on an Ubuntu machine`);
  return `Ubuntu ${version}`;
}

describe("the process executor's guide", () => {
  test('8.D01 the headings under "Refusals" are the refusal codes, each once and in order', () => {
    const headings = section("Refusals")
      .filter((l) => l.startsWith("### "))
      .map((l) => l.slice(4));
    assert.deepEqual(headings, [...REFUSAL_CODES]);
  });

  // A host that installed the package has no docs directory, so only a full URL opens.
  test("9a.09 every refusal's last Docs line is an https URL to a heading of the guide", () => {
    const url = "https://github.com/restact/restact-js/blob/main/docs/process-executor.md";
    const anchors = new Set(
      page()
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
    assert.ok(anchors.has("choose-by-host"), "the control: the headings were read");
    const bad: string[] = [];
    for (const code of REFUSAL_CODES) {
      const text = textFor(code);
      const last = text
        .split("\n")
        .filter((l) => l.startsWith("Docs: "))
        .at(-1);
      if (last !== "Docs: " + url + "#" + code || !anchors.has(code)) {
        bad.push(code + ": " + String(last));
      }
      // The Fix lines that send a reader to the table of hosts name the guide too.
      for (const m of text.matchAll(/[^\s`]*process-executor\.md#([a-z0-9_-]+)/g)) {
        if (m[0] !== url + "#" + m[1] || !anchors.has(m[1] as string)) {
          bad.push(code + ": " + m[0]);
        }
      }
    }
    assert.deepEqual(bad, []);
  });

  test("8.D02 each static Fix sentence is under its code's heading", () => {
    for (const [code, [a, b]] of Object.entries(VARYING) as [RefusalCode, [object, object]][]) {
      assert.notEqual(fixOf(code, a), fixOf(code, b), code + " no longer varies: require its Fix");
    }
    const lines = section("Refusals");
    const missing = REFUSAL_CODES.filter((code) => {
      if (Object.hasOwn(VARYING, code)) return false;
      return !entry(lines, code).join("\n").includes(fixOf(code));
    });
    assert.deepEqual(missing, [], "codes whose Fix sentence is not under their heading");
  });

  test("8.D02b each entry's opt-out is the one refusals.ts gives its code", () => {
    const lines = section("Refusals");
    const wrong = REFUSAL_CODES.filter((code) => {
      // The page states the opt-out alone; its cost is told once for all of them.
      const want =
        "Opt-out: " + lineOf(code, "Opt-out").split(". Its cost: ")[0]?.replace(/\.$/, "");
      const got = entry(lines, code).filter((l) => l.startsWith("Opt-out: "));
      return got.length !== 1 || got[0] !== want + ".";
    });
    assert.deepEqual(wrong, [], "codes whose Opt-out line differs");
  });

  test("8.D02c each varying Fix is described, and nothing says to turn AppArmor's restriction off", () => {
    assert.deepEqual(Object.keys(PHRASES).sort(), Object.keys(VARYING).sort());
    const lines = section("Refusals");
    const missing: string[] = [];
    for (const [code, wanted] of Object.entries(PHRASES) as [RefusalCode, [object, string][]][]) {
      const text = plain(entry(lines, code).join("\n"));
      for (const [over, phrase] of wanted) {
        assert.ok(
          plain(fixOf(code, over)).includes(plain(phrase)),
          code + ": refusals.ts no longer says " + phrase,
        );
        if (!text.includes(plain(phrase))) missing.push(code + ": " + phrase);
      }
    }
    assert.deepEqual(missing, []);

    // The sysctl is machine wide: at 0 every unprivileged program gets the namespaces, not bubblewrap alone.
    const advice = page()
      .split("\n")
      .filter((l) => /apparmor|restrict_unprivileged/i.test(l))
      .filter((l) =>
        /(=\s*|\bto\s+)[`"']?0\b(?!\.\d)|\bdisabl|\bturn(ing)? (it )?off\b/i.test(plain(l)),
      );
    assert.deepEqual(advice, []);
  });

  // The kernel also refuses the read for a child with less than the host, so that case is not told as the launcher
  // giving more.
  test("8.D02d the launcher-floor entry names why the host's read is refused, in a sentence of its own", () => {
    const sentences = plain(entry(section("Refusals"), "launcher-floor").join("\n")).split(
      /(?<=\.)\s+/,
    );
    const refused = sentences.filter((s) => s.includes("refuses the host's read"));
    assert.ok(refused.length > 0, "the entry names the refused read");
    for (const s of refused) assert.doesNotMatch(s, /gives the child more/, s);
    const text = sentences.join(" ");
    for (const phrase of [
      "another uid or gid",
      "not dumpable",
      "user namespace that is neither the host's nor one that the host's uid made",
    ]) {
      assert.ok(text.includes(phrase), "the entry does not name: " + phrase);
    }
  });

  test("8.D03 each preset's heading holds what it does not contain, and the page the Yama report lines", () => {
    const lines = page().split("\n");
    const missing: string[] = [];
    for (const preset of ["bubblewrap", "uid"] as const) {
      const own = entry(lines, "What an escape keeps under " + preset);
      for (const line of NOT_CONTAINED[preset]) {
        if (!own.includes("- " + line)) missing.push(preset + ": " + line);
      }
    }
    const operator = entry(lines, "What an escape keeps under an operator's launcher");
    const operatorLines = (NOT_CONTAINED as Record<string, readonly string[]>)["operator"] ?? [];
    assert.ok(operatorLines.length > 0, "report.ts has no lines for an operator's launcher");
    for (const line of operatorLines) {
      if (!operator.includes("- " + line)) missing.push("operator: " + line);
    }
    const text = page();
    for (const w of Object.values(YAMA_WARNINGS)) {
      if (!text.includes(w.line)) missing.push(w.line);
    }
    assert.deepEqual(missing, []);
  });

  // A container service can still create the container after its client is gone.
  test("6d.D01 the guide says that end must not end the client alone and report that nothing is left", () => {
    const paragraphs = page().split("\n\n");
    const said = paragraphs.filter(
      (p) => p.includes("`end`") && /\bclient\b/.test(p) && /(podman|docker) rm\b/.test(p),
    );
    assert.ok(said.length > 0, "no paragraph on end names the client and podman rm or docker rm");
  });

  test("6d.D02 the guide says what the floor compares and what it does not judge", () => {
    const text = plain(section("Your own launcher").join("\n"));
    const sentences = text.split(/(?<=\.)\s+/);
    const missing = ["uid 0", "capabilit", "nonewprivs", "shell", "/proc"].filter(
      (w) => !text.includes(w),
    );
    // What passes the floor is told in sentences that say it is not judged.
    const unjudged = sentences.filter((s) => /\b(not|nor) judged?\b/.test(s)).join(" ");
    for (const w of ["group", "file", "network", "service"]) {
      if (!unjudged.includes(w)) missing.push("not judged: " + w);
    }
    if (!text.includes("docker group")) missing.push("docker group");
    assert.deepEqual(missing, []);
  });

  // Without --force, rm refuses a running container and leaves it.
  test("6d.D03 the guide's end example removes a running container, and says when end may exit 0", () => {
    const text = plain(section("Your own launcher").join("\n"));
    for (const phrase of [
      "podman rm --force",
      "docker rm --force",
      "only when nothing of that child is left or will start",
    ]) {
      assert.ok(text.includes(phrase), "the section does not say: " + phrase);
    }
  });

  // A child can have said hello and still not be identified.
  test('6d.D04 the guide says "was not identified" of the child whose end waits for the client', () => {
    const own = plain(section("Your own launcher").join("\n"));
    const row = plain(section("Events").find((l) => l.startsWith("| `end-rerun`")) ?? "");
    assert.ok(own.includes("was not identified"), "Your own launcher");
    assert.ok(row.includes("was not identified"), "the end-rerun row");
    assert.ok(!plain(page()).includes("never said hello"), "the page still says never said hello");
  });

  test("6d.D05 the guide gives a floor that cannot be judged its own event, apart from a refused child", () => {
    const sentences = plain(section("Your own launcher").join(" ")).split(/(?<=\.)\s+/);
    const unjudged = sentences.filter(
      (s) => s.includes("cannot judge") || s.includes("cannot be judged"),
    );
    const text = unjudged.join(" ");
    for (const phrase of [
      "start-failed",
      "security: false",
      "host-file-unreadable",
      "proof-canary-lost",
    ]) {
      assert.ok(text.includes(phrase), "of a child that cannot be judged, not said: " + phrase);
    }
  });

  // CI's two commands keep the containers inside the test's limits; a reader's host needs neither.
  test("6d.D07 the guide's recipe is the launcher the hosted tests run, less the two flags the guide names", () => {
    const own = section("Your own launcher").join("\n");
    const blocks = [...own.matchAll(/^```js\n([\s\S]*?)^```$/gm)].map((m) => m[1] as string);
    assert.equal(blocks.length, 1, "one js block, the recipe, under Your own launcher");
    // Through JSON, so that deepEqual does not compare the other realm's prototypes.
    const recipe = JSON.parse(JSON.stringify(runInNewContext("(" + blocks[0] + ")"))) as {
      trustedLauncher?: boolean;
      launcher: Launch;
    };
    assert.equal(recipe.trustedLauncher, true);
    // No other option beside them: the reader copies the block whole.
    assert.deepEqual(Object.keys(recipe).sort(), ["launcher", "trustedLauncher"]);
    const got = recipe.launcher;
    // The values are the reader's, but rootless podman needs these four names.
    assert.deepEqual(Object.keys(got.env ?? {}).sort(), [
      "HOME",
      "PATH",
      "USER",
      "XDG_RUNTIME_DIR",
    ]);
    // A tag can be moved to another image; a digest cannot.
    assert.match(got.argv.at(-1) ?? "", /@sha256:[0-9a-f]{64}$/);
    // The three values that are the reader's: two directories and the image.
    const mounted = (inside: string): string => {
      const word = got.argv.find((w) => w.endsWith(":" + inside + ":ro")) ?? "";
      assert.ok(word.startsWith("--volume=/"), "no read-only volume at " + inside);
      return word.slice("--volume=".length, -(inside.length + 4));
    };
    const ci = podmanLauncher({
      image: got.argv.at(-1) ?? "",
      nodeDir: mounted("/opt/node"),
      packageDir: mounted("/opt/restact"),
      home: "",
      user: "",
      runtimeDir: "",
    });
    const ciOnly = ["--cgroup-manager=cgroupfs", "--cgroups=disabled"];
    const strip = (words: string[] = []) => words.filter((w) => !ciOnly.includes(w));
    assert.deepEqual(
      { argv: got.argv, end: got.end, node: got.node, root: got.root },
      { argv: strip(ci.argv), end: strip(ci.end), node: ci.node, root: ci.root },
    );

    const said = own.split("\n\n").filter((p) => p.includes("CI runs this launcher"));
    assert.equal(said.length, 1, "one paragraph says what CI runs");
    const paragraph = said[0] as string;
    const named = [...paragraph.matchAll(/--[a-z][a-z-]*(?:=[a-z]+)?/g)].map((m) => m[0]);
    assert.deepEqual([...new Set(named)].sort(), ciOnly);
    assert.ok(plain(paragraph).includes("has not been run"), "of the printed recipe");
  });

  test("6d.D08 the guide's launcher section names each member of the launcher and each event word", () => {
    // Read from the source, so that a new member fails here until the guide has its row.
    const source = readFileSync(new URL("packages/runner/src/process/options.ts", repo), "utf8");
    const type = /export type OperatorLauncher = (?:Readonly<)?\{\n([\s\S]*?)\n\}>?;/.exec(
      source,
    )?.[1];
    const members = [...(type ?? "").matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1] as string);
    assert.ok(members.length >= 5, "OperatorLauncher was not read: " + members.join(", "));
    const lines = section("Your own launcher");
    const missing = members.filter((m) => !lines.some((l) => l.startsWith("| `" + m + "`")));
    for (const word of ["end-failed", "end-not-started", "child-left", "end-running"]) {
      if (!lines.join("\n").includes("`" + word + "`")) missing.push(word);
    }
    assert.deepEqual(missing, []);
  });

  test('8.D04 each row under "Choose by host" names the system it was tested on, or says "by reading"', () => {
    const table = section("Choose by host").filter((l) => l.startsWith("|"));
    const rows = table.map((l) =>
      l
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim()),
    );
    const column = rows[0]?.indexOf("Tested on") ?? -1;
    assert.ok(column >= 0, 'the table has no "Tested on" column');
    const body = rows.slice(2);

    // Which job tested which host, held here. Checked: each cell names that job's Ubuntu and no other version number. A
    // system written without a number, such as Alpine, is not checked.
    const expected: [RegExp, string | undefined][] = [
      [/not as root/, "ci"],
      [/Ubuntu 24\.04/, "presets-2404"],
      [/User namespaces off/, "uid"],
      [/bubblewrap before/, undefined],
      [/Rootless podman/, "uid"],
      [/Alpine/, "uid"],
      [/no root, capabilities/, undefined],
      [/macOS/, undefined],
    ];
    assert.equal(body.length, expected.length, "a host row was added or removed");
    for (const [host, job] of expected) {
      const found = body.filter((r) => host.test(r[0] ?? ""));
      assert.equal(found.length, 1, `one row for ${host}`);
      const cell = found[0]?.[column] ?? "";
      const system = job === undefined ? undefined : systemOf(job);
      if (system !== undefined) assert.ok(cell.includes(system), String(host) + ": " + system);
      // Every number that is left belongs to another system, or to another release of this one.
      const rest = system === undefined ? cell : cell.replaceAll(system, "");
      assert.doesNotMatch(rest, /\d/, String(host));
      if (job === undefined) assert.match(cell, /by reading/i, String(host));
      // A job's name says nothing to an operator.
      assert.doesNotMatch(cell, /`(ci|uid|presets-2404|test-node24)`/, String(host));
    }
  });
});

// Each code's table of steps: the platform rows, the job that ran each, whether any part of the row is by reading only,
// and what its step must say. Held here so that the page cannot move or widen a credit, or loosen a step.
type StepRow = [
  platform: RegExp,
  job: string | undefined,
  byReading: boolean,
  step: (s: string) => void,
];

const says =
  (...phrases: string[]) =>
  (step: string): void => {
    for (const p of phrases) assert.ok(step.includes(p), `the step does not say ${p}: ${step}`);
  };
// Every mode the step sets, so that a second, looser one cannot stand beside 0700.
const only0700 =
  (flag: RegExp, ...phrases: string[]) =>
  (step: string): void => {
    says(...phrases)(step);
    const modes = [...step.matchAll(flag)].map((m) => m[1]);
    assert.ok(modes.length > 0, "the step sets no mode: " + step);
    assert.deepEqual([...new Set(modes)], ["0700"], step);
  };
const FOUR = ["KILL", "SETGID", "SETPCAP", "SETUID"];
// A step must not hand the container more than the four.
const noMore = (step: string): void => {
  assert.doesNotMatch(
    step,
    /--privileged|unconfined|SYS_[A-Z]+|--cap-add=(?!SETUID|SETGID|KILL|SETPCAP)/,
    step,
  );
};
const dockerCaps = (step: string): void => {
  says("--cap-drop=ALL", "four `--cap-add`")(step);
  noMore(step);
};
const kubernetesCaps = (step: string): void => {
  says("runAsUser: 0")(step);
  const lists = (key: string) =>
    [...step.matchAll(new RegExp(key + ": \\[([^\\]]*)\\]", "g"))].map((m) =>
      (m[1] as string).split(",").map((c) => c.trim()),
    );
  assert.deepEqual(lists("drop"), [["ALL"]], step);
  assert.deepEqual(
    lists("add").map((l) => l.sort()),
    [FOUR],
    step,
  );
  noMore(step);
};
const systemdCaps = (step: string): void => {
  says("AmbientCapabilities=", "CapabilityBoundingSet=", "of the four")(step);
  noMore(step);
};
const STEPS: Partial<Record<RefusalCode, StepRow[]>> = {
  "uid-capabilities": [
    [/Docker/, "uid", false, dockerCaps],
    [/Kubernetes/, undefined, true, kubernetesCaps],
    [/systemd/, undefined, true, systemdCaps],
    [/another user/i, "uid", false, says("setpriv")],
  ],
  "setpriv-absent": [
    [/Alpine/, "uid", false, says("apk add setpriv dash-binsh")],
    [
      /Debian/,
      undefined,
      true,
      says("apt-get update && apt-get install -y --reinstall util-linux"),
    ],
  ],
  "uid-proc-hidden": [
    [/systemd/, undefined, true, says("Remove `ProtectProc=`")],
    [/a machine/i, undefined, true, says("hidepid=0", "/etc/fstab")],
  ],
  "uid-tmp-writable": [
    [
      /Docker/,
      "uid",
      true,
      only0700(
        /(?:-m |\bmode=)(\w+)/g,
        "RUN install -d",
        "ENV TMPDIR=/restact-tmp",
        "--tmpfs",
        "TMPDIR=",
      ),
    ],
    [/Kubernetes/, undefined, true, only0700(/(?:-m |--mode=|chmod )(\w+)/g, "ENV TMPDIR=")],
    [/systemd/, undefined, true, only0700(/Mode=(\w+)/g, "RuntimeDirectory=", "TMPDIR=")],
    [
      /a machine/i,
      "uid",
      false,
      only0700(/(?:-m |--mode=|chmod )(\w+)/g, "-o UID -g GID", "TMPDIR="),
    ],
  ],
  "host-pid-one": [
    [/Docker/, "uid", true, says("--init")],
    [/Kubernetes/, undefined, true, says("apt-get update && apt-get install -y tini")],
  ],
};

describe('673.D01 each step in a platform table names the system it was tested on, or says "by reading"', () => {
  for (const [code, expected] of Object.entries(STEPS) as [RefusalCode, StepRow[]][]) {
    test(code, () => {
      const rows = entry(section("Refusals"), code)
        .filter((l) => l.startsWith("|"))
        .map((l) =>
          l
            .split("|")
            .slice(1, -1)
            .map((c) => c.trim()),
        );
      assert.ok(rows.length > 0, code + " has no platform table");
      assert.deepEqual(rows[0], ["Platform", "Step", "Tested on"]);
      const body = rows.slice(2);
      assert.equal(body.length, expected.length, "a platform row is missing or was added");

      for (const [platform, job, byReading, check] of expected) {
        const found = body.filter((r) => platform.test(r[0] ?? ""));
        assert.equal(found.length, 1, "one row for " + String(platform));
        const [, step = "", mark = ""] = found[0] as string[];
        check(step);
        const system = job === undefined ? undefined : systemOf(job);
        if (system !== undefined)
          assert.ok(mark.includes(system), String(platform) + ": " + system);
        // Every number that is left belongs to a system that no job here ran.
        const rest = system === undefined ? mark : mark.replace(system, "");
        assert.doesNotMatch(rest, /\d|`/, String(platform));
        assert.equal(/by reading/i.test(mark), byReading, String(platform) + ": " + mark);
      }
      // The reader of this table mounts /proc anew, so the page says what that opens.
      if (code === "uid-proc-hidden") {
        assert.ok(
          entry(section("Refusals"), code)
            .join(" ")
            .includes(
              "Without `hidepid`, every local user can list every process and its command line.",
            ),
          "the entry does not say what a mount without hidepid shows",
        );
      }
    });
  }
});

test("673 the container guide starts with the image recipe and explains when to mount tmpfs", () => {
  const text = entry(section("The uid preset"), "In a container").join("\n");
  const image = text.indexOf("RUN install -d -m 0700 /restact-tmp\nENV TMPDIR=/restact-tmp");
  assert.ok(image >= 0 && image < text.indexOf("--tmpfs"));
  says(
    "Docker",
    "podman",
    "Kubernetes",
    "by reading",
    "-o UID -g GID",
    "read-only",
    "cannot write",
  )(text);
});

test("673 the guide points to the uid tests on the official Node images", () => {
  const text = entry(section("The uid preset"), "In a container").join("\n");
  says(
    "../.github/workflows/ci.yml",
    "official Node",
    "bookworm-slim",
    "Alpine",
    "7h.K01",
    "8.K02",
  )(text);
});

test("673 the preflight example prints the report on success and every fix on failure", async () => {
  const text = section("Testing your setup").join("\n");
  says("docker run -i", "podman run -i", "kubectl exec -i", "empty script")(text);
  const code =
    /node --input-type=module <<'JS'\nimport \{ preflightProcessPool \} from "@restact\/runner\/process";\n(.+?)\nJS\n/s.exec(
      text,
    )?.[1];
  assert.ok(code);
  const output: unknown[] = [];
  const report = { preset: "uid" };
  const run = async (preflightProcessPool: () => Promise<unknown>) => {
    let status = 0;
    let flushed = false;
    const process = {
      stderr: {
        write(text: string, done: () => void) {
          output.push(text);
          queueMicrotask(() => {
            flushed = true;
            done();
          });
        },
      },
      exit(code: number) {
        assert.ok(flushed, "the command exited before stderr finished writing");
        status = code;
      },
    };
    const print = (v: unknown) => output.push(v);
    await runInNewContext(`(async () => { ${code} })()`, {
      preflightProcessPool,
      process,
      console: { log: print, error: print },
      Error,
    });
    return status;
  };
  assert.equal(await run(async () => report), 0);
  assert.deepEqual(output.splice(0), [report]);
  const message = "Cause: first\nFix: one\nCause: second\nFix: two";
  assert.equal(
    await run(async () => {
      throw new Error(message);
    }),
    1,
  );
  assert.deepEqual(output, [message + "\n"]);
});

// The pages a user of the package reads. Records, plans and the CHANGELOG tell history, so they are not among them.
const USER_PAGES = [
  "README.md",
  "SECURITY.md",
  ...["docs/*.md", "packages/*/README.md", "examples/*/README.md"].flatMap((p) =>
    globSync(p, { cwd: fileURLToPath(repo) }).map((path) => path.split(sep).join("/")),
  ),
].sort();
const EVIDENCE = "docs/isolation-evidence.md";
const RUNNER_README = "packages/runner/README.md";
const POOL_SECTION = "Node on Linux, process pool";

const readRepo = (path: string): string => readFileSync(new URL(path, repo), "utf8");

// The text under one `## ` heading of the runner README.
function poolSection(): string {
  const lines = readRepo(RUNNER_README).split("\n");
  const start = lines.indexOf("## " + POOL_SECTION);
  assert.ok(start >= 0, RUNNER_README + ' has no "## ' + POOL_SECTION + '" heading');
  let fenced = false;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i]?.startsWith("```")) fenced = !fenced;
    else if (!fenced && lines[i]?.startsWith("## ")) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

// Every table of a text, as rows of trimmed cells, the header first and the rule line left out.
function tables(text: string): string[][][] {
  const out: string[][][] = [];
  let rows: string[][] = [];
  for (const line of [...text.split("\n"), ""]) {
    if (line.startsWith("|")) {
      rows.push(
        line
          .split(/(?<!\\)\|/)
          .slice(1, -1)
          .map((c) => c.trim()),
      );
    } else if (rows.length > 0) {
      out.push(rows.filter((_, i) => i !== 1));
      rows = [];
    }
  }
  return out;
}

const tsBlocks = (text: string): string[] =>
  [...text.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map((m) => m[1] as string);

// Type-checks one block against the entry's source and returns the compiler's lines about the block. lint runs this
// with no generated file, so errors inside the package's own sources are left to `pnpm typecheck`; the block is still
// checked there, which the probe in assertSafeStart shows.
function blockErrors(block: string): string[] {
  const root = fileURLToPath(repo);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "restact-9g-")));
  try {
    writeFileSync(join(dir, "block.ts"), block);
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        extends: join(root, "tsconfig.base.json"),
        compilerOptions: {
          noEmit: true,
          typeRoots: [join(root, "node_modules/@types")],
          paths: {
            "@restact/runner/process": [join(root, "packages/runner/src/node/process/index.ts")],
          },
        },
        include: ["block.ts"],
      }),
    );
    const r = spawnSync(
      process.execPath,
      [join(root, "node_modules/typescript/bin/tsc"), "-p", dir, "--pretty", "false"],
      { cwd: dir, encoding: "utf8", timeout: 60_000 },
    );
    const output = r.stdout + r.stderr;
    assert.ok(
      r.status === 0 || output.includes("error TS"),
      `tsc: ${r.status} ${r.signal} ${output}`,
    );
    return output.split("\n").filter((l) => l.startsWith("block.ts(") || l.startsWith("error TS"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The block a reader copies first: it must compile and pass the pool nothing.
function assertSafeStart(block: string): void {
  assert.match(block, /from "@restact\/runner\/process"/);
  const calls = [...block.matchAll(/\bcreateProcessPool\b\s*(?:<[^>]*>)?\(([^)]*)/g)];
  assert.ok(calls.length > 0, "the block does not call createProcessPool");
  for (const c of calls) assert.equal(c[1]?.trim(), "", "the first call passes options");
  assert.doesNotMatch(block, /uncontained|trustedLauncher|launcher:/);
  // Without gen/ a type taken from it is any, and any member would pass. The last line is wrong on purpose, so its error
  // has to be there, and be the only one.
  const errors = blockErrors(block + ";(await createProcessPool()).noSuchMember;\n");
  assert.equal(errors.length, 1, errors.join("\n"));
  assert.match(errors[0] as string, /'noSuchMember' does not exist/);
}

describe("the documents of the process pool (ADR 0024 slice 9, task 8)", () => {
  test("9g.01 the options table has each option with its default and range from options.ts", () => {
    const source = readRepo("packages/runner/src/process/options.ts");
    const order = [
      ...(/^const ORDER = \[\n([\s\S]*?)\n\];/m.exec(source)?.[1] ?? "").matchAll(/"(\w+)"/g),
    ].map((m) => m[1] as string);
    assert.ok(order.length >= 16, "ORDER was not read");

    const d = checkProcessOptions({});
    const mib = (n: number) => `${n / MIB} MiB`;
    // [what the Default cell holds, what the Range cell holds]
    const want: Record<string, [string[], string[]]> = {
      launcher: [["bubblewrap"], ["bubblewrap", "uid", "argv"]],
      trustedLauncher: [[String(d.trustedLauncher)], ["boolean"]],
      uncontained: [[String(d.uncontained)], ["boolean"]],
      taskLimit: [[String(d.taskLimit)], [String(TASK_LIMIT.min), String(TASK_LIMIT.max)]],
      uidBase: [["none"], ["1"]],
      memoryLimitBytes: [
        [mib(d.memoryLimitBytes)],
        [String(MEMORY_LIMIT.min / MIB), mib(MEMORY_LIMIT.max)],
      ],
      size: [[String(d.size)], ["1", "maxProcesses"]],
      maxProcesses: [
        [String(d.maxProcesses)],
        ["1", String(MAX_PROCESSES), String(UID_MIN_PROCESSES)],
      ],
      maxQueue: [[String(d.maxQueue)], ["0", "4096"]],
      maxQueuedBytes: [[mib(d.maxQueuedBytes)], [mib(MIN_QUEUED_BYTES)]],
      maxRunningPerKey: [
        ["size", "1"],
        ["1", "size"],
      ],
      maxTicks: [["none"], ["1"]],
      wasmMaxMemoryBytes: [
        [mib(d.wasmMaxMemoryBytes)],
        [mib(wasmClamp(MEMORY_LIMIT.min)), mib(wasmClamp(MEMORY_LIMIT.max))],
      ],
      precompile: [[d.precompile], ["none", "js", "wasm-run", "compile"]],
      onLog: [["none"], ["function"]],
      onEvent: [["none"], ["function"]],
    };
    assert.deepEqual(Object.keys(want).sort(), [...order].sort(), "an option has no expectation");

    const found = tables(poolSection()).filter((t) => t[0]?.[0] === "Option");
    assert.equal(found.length, 1, 'one table whose first column is "Option"');
    const [head, ...rows] = found[0] as string[][];
    const column = (name: string) => {
      const i = head?.indexOf(name) ?? -1;
      assert.ok(i >= 0, 'the options table has no "' + name + '" column');
      return i;
    };
    const at = [column("Default"), column("Range")];
    assert.deepEqual(rows.map((r) => r[0]?.replaceAll("`", "")).sort(), [...order].sort());
    const wrong: string[] = [];
    for (const row of rows) {
      const name = row[0]?.replaceAll("`", "") as string;
      for (const [k, tokens] of (want[name] as [string[], string[]]).entries()) {
        const cell = (row[at[k] as number] ?? "").replace(/(\d),(\d{3})/g, "$1$2");
        for (const token of tokens) {
          if (!new RegExp(`(?<![\\w.-])${token}(?![\\w-]|\\.\\d)`).test(cell)) {
            wrong.push(`${name} ${k === 0 ? "default" : "range"}: no "${token}" in "${cell}"`);
          }
        }
      }
    }
    assert.deepEqual(wrong, []);
  });

  test("9g.02 the table of drivers has the rows of ADR 0023's Runtimes", () => {
    const adr = readRepo("docs/decisions/0023-executor-family.md");
    const runtimes = adr.slice(adr.indexOf("\n## Runtimes\n"));
    const want = tables(runtimes)[0]
      ?.slice(1)
      .map((r) => r[0]);
    assert.ok((want?.length ?? 0) >= 9, "the ADR's table was not read");
    const found = tables(readRepo(RUNNER_README)).filter(
      (t) => t[0]?.[0] === "Driver" && t[0][1] === "Runtimes",
    );
    assert.equal(found.length, 1, 'one table whose first columns are "Driver" and "Runtimes"');
    assert.deepEqual(
      found[0]?.slice(1).map((r) => r[0]),
      want,
    );
  });

  test("9g.03 no user page says that the process pool is still to come", () => {
    assert.ok(USER_PAGES.includes("docs/process-executor.md"), "the pages were not listed");
    const about = /process pool|process executor|createProcessPool|that pool/i;
    const waiting =
      /\bnot (yet )?(exported|available|published|finished|ready for production)\b|\bplanned\b|still in development|once the pool is exported|tests? (are|is) (still )?(open|not finished)|\b(is|are) coming\b(?! from)|\bnext release\b|\btoday\b.*thread pool/i;
    // A link is read as its words, so that one inside a phrase does not hide it. A link to the executor server keeps its
    // address, which the exemption below reads.
    const words = (text: string) =>
      text.replace(/\[([^\]]*)\]\(([^)]*)\)/g, (link, label: string, url: string) =>
        url.includes("process/server") ? link : label,
      );
    const said: string[] = [];
    for (const page of USER_PAGES) {
      // A table row is a unit of its own, as a paragraph is.
      for (const unit of readRepo(page).split(/\n\s*\n|\n(?=\|)/)) {
        if (!about.test(unit)) continue;
        for (const sentence of words(unit.replace(/\s+/g, " ")).split(/(?<=\.) /)) {
          // The executor server is another entry, and another package is not the pool: both have issues of their own.
          const other =
            sentence.includes("process/server") ||
            (/@restact\/(?!runner\b)/.test(sentence) && !about.test(sentence));
          if (waiting.test(sentence) && !other) {
            said.push(page + ": " + sentence);
          }
        }
      }
    }
    assert.deepEqual(said, []);
  });

  test("9g.04 the section's first code block compiles against the entry and passes no option", () => {
    const first = /^```(\w*)\n([\s\S]*?)^```$/m.exec(poolSection());
    assert.ok(first, "the section has no code block");
    assert.equal(first[1], "ts", "the first code block is not TypeScript");
    assertSafeStart(first[2] as string);
  });

  test("9g.05 the section names the two easy mistakes", () => {
    const paragraphs = poolSection()
      .split(/\n\s*\n/)
      .map((p) => plain(p.replace(/\s+/g, " ")));
    const says = (...words: RegExp[]) => paragraphs.some((p) => words.every((w) => w.test(p)));
    assert.ok(
      says(
        /refusal/,
        /ends? the process/,
        /\b(do not|don't|never) catch\b[^.]*createpool\b/,
        /contains? nothing/,
      ),
      "a refusal ends the process; do not catch it to start createPool",
    );
    assert.ok(
      says(/containment/, /at boot/, /never send/, /client/, /refusal/),
      "print containment at boot; never send it or a refusal's text to a client",
    );
  });

  // A reader cannot use one run of CI: a number stands with its machine and Node version instead. The evidence page is
  // the exception, since it says which run each result comes from.
  test("9g.06 no user page but the evidence page links to a single CI run", () => {
    const linked = USER_PAGES.filter((page) => page !== EVIDENCE).flatMap((page) =>
      [...readRepo(page).matchAll(/restact\/restact-js\/actions\/runs\/\d+/g)].map(
        (m) => page + ": " + m[0],
      ),
    );
    assert.deepEqual(linked, []);
  });

  test('9g.07 the guide starts the pool before its first table and section, and says what "by reading" means', () => {
    const text = page();
    const cut = [text.search(/^\|/m), text.search(/^## /m)].filter((i) => i >= 0);
    const top = text.slice(0, Math.min(...cut));
    const blocks = tsBlocks(top);
    assert.ok(blocks.length > 0, PAGE + " has no ts block at its top");
    assertSafeStart(blocks[0] as string);
    assert.match(blocks[0] as string, /(const )?runner = await createProcessPool\(\)/);
    const sentences = top.replace(/\s+/g, " ").split(/(?<=\.) /);
    assert.ok(
      sentences.some((s) => /by reading/i.test(s) && /\b(means|is)\b/i.test(s)),
      'no sentence at the top says what "by reading" means',
    );
  });
});
