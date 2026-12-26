import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { pinProblems, readPin } from "./conformance-pin.mts";

// The alarm for a stale conformance pin: a job that says nothing must mean the pin was checked and is current.
const release = (tagName: string, publishedAt: string, isDraft = false) => ({
  tagName,
  publishedAt,
  isDraft,
});
const PIN = "v0.1.0-rc.2";
const pinned = release(PIN, "2026-11-10T00:00:00Z");

// Whole tags only: v0.1.0 is also the start of v0.1.0-rc.2.
const names = (message: string, tag: string) =>
  new RegExp(`(?<![\\w.-])${tag.replaceAll(".", "\\.")}(?![\\w-]|\\.\\w)`).test(message);

const stale = (releases: unknown, newer: string[], pin = PIN) => {
  const out = pinProblems(pin, releases);
  assert.ok(out.length > 0, "no problem reported");
  const message = out.join("\n");
  for (const tag of [pin, ...newer]) assert.ok(names(message, tag), `${tag} not in: ${message}`);
  const parts = ["RESTACT_CONFORMANCE_TAG", "asset", "sha256", "expected", "ADR 0008"];
  // The README repeats the tag, asset and sha256, so a bump moves it too.
  for (const part of [...parts, "packages/hono/README.md"]) {
    assert.ok(message.includes(part), `${part} not in: ${message}`);
  }
  return message;
};

test("the pinned release as the newest version is current", () => {
  assert.deepEqual(pinProblems(PIN, [pinned]), []);
});

test("a release candidate published after the pin is a problem", () => {
  stale([release("v0.1.0-rc.3", "2026-11-11T00:00:00Z"), pinned], ["v0.1.0-rc.3"]);
});

test("a final release published after the pinned candidate is a problem", () => {
  stale([release("v0.1.0", "2026-11-11T00:00:00Z"), pinned], ["v0.1.0"]);
});

test("every newer version release is named, and no older one or nightly", () => {
  const message = stale(
    [
      release("v0.0.9", "2026-11-01T00:00:00Z"),
      release("v0.2.0", "2026-11-13T00:00:00Z"),
      pinned,
      release("nightly-20261112", "2026-11-12T00:00:00Z"),
      release("v0.1.0", "2026-11-11T00:00:00Z"),
    ],
    ["v0.2.0", "v0.1.0"],
  );
  assert.ok(!names(message, "v0.0.9"), message);
  assert.ok(!message.includes("nightly-20261112"), message);
});

// A patch of an older line is a release the lists have not been checked against.
test("publication time decides what is newer, not the version number", () => {
  stale([pinned, release("v0.0.10", "2026-11-11T00:00:00Z")], ["v0.0.10"]);
});

test("only newer nightlies leave the pin current", () => {
  const nightlies = [
    release("nightly-20261214", "2026-12-14T02:04:39Z"),
    release("nightly-20261121.2", "2026-11-21T19:21:21Z"),
  ];
  assert.deepEqual(pinProblems(PIN, [...nightlies, pinned]), []);
});

test("a newer draft does not count", () => {
  const draft = release("v0.2.0", "2026-11-11T00:00:00Z", true);
  assert.deepEqual(pinProblems(PIN, [draft, pinned]), []);
});

test("an older version release does not count", () => {
  assert.deepEqual(pinProblems(PIN, [pinned, release("v0.0.9", "2026-11-01T00:00:00Z")]), []);
});

test("a pinned nightly with a newer version release is a problem", () => {
  const pin = "nightly-20261110";
  stale(
    [
      release(pin, "2026-11-10T00:00:00Z"),
      release("v0.1.0-rc.1", "2026-11-11T00:00:00Z"),
      release("nightly-20261112", "2026-11-12T00:00:00Z"),
    ],
    ["v0.1.0-rc.1"],
    pin,
  );
});

// Negative: every way of not having checked is a problem. A nightly is deleted after 90 days.
test("a pinned tag that is not in the list is a problem that names it", () => {
  const pin = "nightly-20260901";
  const out = pinProblems(pin, [release("nightly-20261214", "2026-12-14T00:00:00Z")]);
  assert.ok(out.length > 0, "no problem reported");
  assert.ok(names(out.join("\n"), pin), out.join("\n"));
});

test("an empty list is a problem", () => {
  assert.ok(pinProblems(PIN, []).length > 0);
});

test("input that is not a list is a problem", () => {
  const inputs = [undefined, null, "", "[]", 0, {}, { message: "Bad credentials" }];
  for (const input of inputs) {
    assert.ok(pinProblems(PIN, input).length > 0, `${JSON.stringify(input)} passed`);
  }
});

// Each bad member sits beside a current pin, so only its shape can be the problem.
test("a list with a member that is not a release is a problem", () => {
  const date = "2026-11-01T00:00:00Z";
  const members = [
    null,
    "v0.2.0",
    {},
    { tagName: "v0.2.0", isDraft: false },
    { tagName: "v0.2.0", publishedAt: null, isDraft: false },
    { tagName: "v0.2.0", publishedAt: "yesterday", isDraft: false },
    { tagName: "v0.2.0", publishedAt: "", isDraft: false },
    { publishedAt: date, isDraft: false },
    { tagName: 2, publishedAt: date, isDraft: false },
    { tagName: "v0.2.0", publishedAt: date },
    { tagName: "v0.2.0", publishedAt: date, isDraft: "false" },
  ];
  for (const member of members) {
    const out = pinProblems(PIN, [pinned, member]);
    assert.ok(out.length > 0, `${JSON.stringify(member)} passed`);
  }
});

test("a pinned release with an unreadable date is a problem", () => {
  const releases = [{ ...pinned, publishedAt: "soon" }, release("v0.2.0", "2026-12-01T00:00:00Z")];
  assert.ok(pinProblems(PIN, releases).length > 0);
});

const workflowLine = (tag: string) => `  RESTACT_CONFORMANCE_TAG: ${tag}\n`;

test("the pin is read from the one line that states it", () => {
  const text = `env:
  # A bump changes RESTACT_CONFORMANCE_TAG and its asset.
${workflowLine(PIN)}  RESTACT_CONFORMANCE_ASSET: restact-conformance-${PIN}-x86_64.tar.gz
jobs:
  a:
    steps:
      - run: gh release download "$RESTACT_CONFORMANCE_TAG"
`;
  assert.equal(readPin(text), PIN);
});

// Negative: no guess when the pin is missing or stated twice.
test("no pin line, or two, is an error", () => {
  assert.throws(() => readPin(""), /RESTACT_CONFORMANCE_TAG/);
  assert.throws(() => readPin("env:\n  RESTACT_CONFORMANCE_ASSET: a\n"), /RESTACT_CONFORMANCE_TAG/);
  assert.throws(
    () => readPin(workflowLine(PIN) + workflowLine("v0.2.0")),
    /RESTACT_CONFORMANCE_TAG/,
  );
  assert.throws(() => readPin(workflowLine(PIN) + workflowLine(PIN)), /RESTACT_CONFORMANCE_TAG/);
});

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const script = fileURLToPath(new URL("./conformance-pin.mts", import.meta.url));
// From another directory, so the program has to find ci.yml beside itself.
const cli = (input: string, path = script) => {
  const r = spawnSync(process.execPath, [path], {
    input,
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(r.error, undefined);
  assert.equal(r.signal, null);
  return r;
};
const repoPin = () => readPin(read("../.github/workflows/ci.yml"));

test("the program prints one line and exits 0 when the repository's pin is current", () => {
  const r = cli(JSON.stringify([release(repoPin(), "2026-11-10T00:00:00Z")]));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^[^\n]+\n$/);
  assert.equal(r.stderr, "");
});

test("the program prints the problems to stderr and exits 1 when the pin is stale", () => {
  const pin = repoPin();
  const releases = [
    release("v99.0.0", "2026-11-11T00:00:00Z"),
    release(pin, "2026-11-10T00:00:00Z"),
  ];
  const r = cli(JSON.stringify(releases));
  assert.equal(r.status, 1, r.stderr);
  assert.ok(names(r.stderr, "v99.0.0") && names(r.stderr, pin), r.stderr);
  assert.equal(r.stdout, "");
});

// Negative: what a failed or changed `gh` leaves on the pipe is never a pass.
test("the program exits 1 on empty, unparsable or wrong-shaped stdin", () => {
  for (const input of ["", "\n", "HTTP 401: Bad credentials\n", "[", "[]", "{}", "null"]) {
    const r = cli(input);
    assert.equal(r.status, 1, `${JSON.stringify(input)}: ${r.stdout}${r.stderr}`);
    assert.notEqual(r.stderr, "");
    assert.equal(r.stdout, "");
  }
});

// Negative: an entry point that does not recognise itself does nothing and exits 0, which reads as current.
test("the program started through a symlink still runs the check", () => {
  const dir = mkdtempSync(join(tmpdir(), "restact-pin-"));
  try {
    const link = join(dir, "pin.mts");
    symlinkSync(script, link);
    const r = cli("", link);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.notEqual(r.stderr, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The scheduled job runs without an install.
test("the program imports Node built-ins only", () => {
  const specifiers = [
    ...read("./conformance-pin.mts").matchAll(/\b(?:from|import)\s*\(?\s*"([^"]+)"/g),
  ];
  assert.ok(specifiers.length > 0);
  for (const [, specifier] of specifiers) assert.match(specifier as string, /^node:/);
});

// The lines of one job, comments dropped so that a commented-out step does not count.
const job = (workflow: string, name: string) => {
  const block = new RegExp(`^  ${name}:\\n((?:(?: {4}.*)?\\n)+)`, "m").exec(workflow)?.[1];
  assert.ok(block, `no job ${name}`);
  return block
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n")
    .replace(/\\\n\s*/g, "");
};
const uses = (block: string, action: string) =>
  new RegExp(`uses: (${action}@\\S+)`).exec(block)?.[1];

test("slow.yml runs the check on the schedule and by hand, not on push", () => {
  const slow = read("../.github/workflows/slow.yml");
  const block = job(slow, "conformance-pin");
  // The triggers and the exact conditions: an alarm that never starts turns no run red.
  assert.match(slow, /^on:\n(?:(?: .*)?\n)*? {2}schedule:\n {4}- cron: "/m);
  assert.match(slow, /^ {2}workflow_dispatch:/m);
  assert.deepEqual(block.match(/^.*\bif:.*$/gm), [
    "    if: github.repository == 'restact/restact-js' && github.event_name != 'push'",
  ]);
  assert.match(block, /^ {4}runs-on: ubuntu-26\.04$/m);
  assert.match(block, /^ {4}timeout-minutes: 5$/m);
  const other = job(slow, "interrupt");
  for (const action of ["actions/checkout", "actions/setup-node"]) {
    assert.ok(uses(other, action), action);
    assert.equal(uses(block, action), uses(other, action));
  }
  assert.match(block, /persist-credentials: false/);
  assert.match(block, /node-version-file: mise\.toml/);
  assert.match(slow.split(/^on:/m)[0] as string, /conformance/i);
});

// Negative: a failed `gh` must turn the job red, so the pipe needs pipefail and nothing may forgive the failure.
test("slow.yml pipes the release list into the script and cannot swallow a failure", () => {
  const block = job(read("../.github/workflows/slow.yml"), "conformance-pin");
  assert.match(block, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(
    block,
    /gh release list -R restact\/restactd --limit 100 --json tagName,publishedAt,isDraft\s*\|\s*node scripts\/conformance-pin\.mts/,
  );
  const pipefail = block.indexOf("set -o pipefail");
  assert.ok(pipefail >= 0 && pipefail < block.indexOf("gh release list"), block);
  assert.doesNotMatch(block, /continue-on-error|\|\|/);
});

// A waiting run is replaced by the next one in its group, and a replaced run is cancelled, not red.
test("slow.yml keeps a push from replacing a waiting scheduled run", () => {
  const slow = read("../.github/workflows/slow.yml");
  assert.match(slow, /^concurrency:\n(?: {2}#.*\n)* {2}group: .*\$\{\{ github\.event_name \}\}/m);
});

test("ci.yml's lint job tests the script on every change", () => {
  const lint = job(read("../.github/workflows/ci.yml"), "lint");
  assert.match(lint, /node --test (\S+ )*scripts\/conformance-pin\.test\.mts/);
});

test("the repository's ci.yml states one pin", () => {
  assert.match(repoPin(), /^(v\d|nightly-)[\w.-]*$/);
});
