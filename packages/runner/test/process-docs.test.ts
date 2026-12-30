// The operator's guides against the texts and jobs they repeat (ADR 0024 slice 8, task 7; ADR 0042 X7, whose rows are in
// external-guide-checks.ts). Pure: it needs no build. lint runs this file on a docs-only change.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { runInNewContext } from "node:vm";
import "./external-guide-checks.ts";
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
};

// Any value a text reads is present; the optional keys are present only when a variant names them.
function textFor(code: RefusalCode, over: object = {}): string {
  const given: Record<string, unknown> = {
    reason: "absent",
    helper: "no",
    ownUserNamespace: "yes",
    died: "yes",
    ...over,
  };
  const has = (k: string) => Object.hasOwn(given, k) || !(k.startsWith("fit") || k === "program");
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

  test('8.D04 each row under "Choose by host" credits the job that measured it, or says "by reading"', () => {
    const table = section("Choose by host").filter((l) => l.startsWith("|"));
    const rows = table.map((l) =>
      l
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim()),
    );
    const column = rows[0]?.indexOf("Measured by") ?? -1;
    assert.ok(column >= 0, 'the table has no "Measured by" column');
    const body = rows.slice(2);
    assert.ok(
      body.some((r) => r[0]?.includes("Alpine")),
      "no row for Alpine",
    );

    const ci = readFileSync(new URL(".github/workflows/ci.yml", repo), "utf8");
    const jobs = [...ci.slice(ci.indexOf("\njobs:\n")).matchAll(/^ {2}([\w-]+):$/gm)].map(
      (m) => m[1],
    );
    assert.ok(jobs.includes("uid"), "the job list of ci.yml was not read");
    // Which job measured which host, held here so that the page cannot move the credit to another job.
    const expected: [RegExp, string[]][] = [
      [/not as root/, ["ci"]],
      [/Ubuntu 24\.04/, ["presets-2404"]],
      [/User namespaces off/, ["uid"]],
      [/bubblewrap before/, []],
      [/Rootless podman/, ["uid"]],
      [/Alpine/, ["uid"]],
      [/no root, capabilities/, []],
      [/macOS/, []],
    ];
    assert.equal(body.length, expected.length, "a host row was added or removed");
    for (const [host, want] of expected) {
      const rows = body.filter((r) => host.test(r[0] ?? ""));
      assert.equal(rows.length, 1, "one row for " + String(host));
      const credited = [...(rows[0]?.[column] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]);
      assert.deepEqual(credited, want, String(host));
    }
    for (const row of body) {
      const cell = row[column] ?? "";
      const named = [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
      for (const name of named) assert.ok(jobs.includes(name), row[0] + ": no job " + name);
      assert.ok(
        named.length > 0 || /by reading/i.test(cell),
        row[0] + ': no job and no "by reading"',
      );
    }
  });
});

// #673 PR 1. Each code's table of steps: the platform rows, the job that measured each, and whether any part of the
// row is by reading only, and what its step must say. Held here so that the page cannot move or widen a credit, or
// loosen a step.
type StepRow = [platform: RegExp, jobs: string[], byReading: boolean, step: (s: string) => void];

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
    [/Docker/, ["uid"], false, dockerCaps],
    [/Kubernetes/, [], true, kubernetesCaps],
    [/systemd/, [], true, systemdCaps],
    [/another user/i, ["uid"], false, says("setpriv")],
  ],
  "setpriv-absent": [
    [/Alpine/, ["uid"], false, says("apk add setpriv")],
    [/Debian/, [], true, says("apt-get update && apt-get install -y --reinstall util-linux")],
  ],
  "uid-proc-hidden": [
    [/systemd/, [], true, says("Remove `ProtectProc=`")],
    [/a machine/i, [], true, says("hidepid=0", "/etc/fstab")],
  ],
  "uid-tmp-writable": [
    [/Docker/, ["uid"], true, only0700(/\bmode=(\w+)/g, "--tmpfs", "TMPDIR=")],
    [/Kubernetes/, [], true, only0700(/(?:-m |--mode=|chmod )(\w+)/g, "ENV TMPDIR=")],
    [/systemd/, [], true, only0700(/Mode=(\w+)/g, "RuntimeDirectory=", "TMPDIR=")],
    [
      /a machine/i,
      ["uid"],
      false,
      only0700(/(?:-m |--mode=|chmod )(\w+)/g, "-o UID -g GID", "TMPDIR="),
    ],
  ],
  "host-pid-one": [
    [/Docker/, ["uid"], true, says("--init")],
    [/Kubernetes/, [], true, says("apt-get update && apt-get install -y tini")],
  ],
};

describe("673.D01 each step in a platform table is marked with a job or by reading", () => {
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
      assert.deepEqual(rows[0], ["Platform", "Step", "Measured by"]);
      const body = rows.slice(2);
      assert.equal(body.length, expected.length, "a platform row is missing or was added");

      const ci = readFileSync(new URL(".github/workflows/ci.yml", repo), "utf8");
      const jobs = [...ci.slice(ci.indexOf("\njobs:\n")).matchAll(/^ {2}([\w-]+):$/gm)].map(
        (m) => m[1],
      );
      assert.ok(jobs.includes("uid"), "the job list of ci.yml was not read");

      for (const [platform, want, byReading, check] of expected) {
        const found = body.filter((r) => platform.test(r[0] ?? ""));
        assert.equal(found.length, 1, "one row for " + String(platform));
        const [, step = "", mark = ""] = found[0] as string[];
        check(step);
        const named = [...mark.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
        for (const name of named) assert.ok(jobs.includes(name), "no job " + name);
        assert.deepEqual(named, want, String(platform));
        if (byReading) assert.match(mark, /by reading/i, String(platform));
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
