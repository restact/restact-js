// The external executor's guide against the values it must hold (ADR 0042 X7). process-docs.test.ts imports this file, so
// lint runs it on a docs-only change: no build and no generated file. It never runs sudo.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXTERNAL_CODES } from "../src/external/refusals.ts";
import { SERVER_CODES } from "../src/node/external/refusals.ts";
import { POOL_DEFAULTS } from "../src/process/options.ts";
import { blocksOf, firstLine, GUIDE, guideBlock, readGuide } from "./guide-blocks.ts";

const repo = new URL("../../../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, repo), "utf8");

const BLOCKS: readonly (readonly [string, string])[] = [
  ["sh", "# install the app dependencies"],
  ["capnp", "# config.capnp"],
  ["ts", "// executor.ts"],
  ["ts", "// app.ts"],
  ["ts", "// worker.ts"],
  ["sh", "# bundle the Worker"],
  ["conf", "# /etc/sysusers.d/restact.conf"],
  ["conf", "# /etc/tmpfiles.d/restact.conf"],
  ["sh", "# create the users and the socket's directory"],
  ["sh", "# make the front's environment file"],
  ["sh", "# install the server and the front"],
  ["sh", "# install the workerd binary"],
  ["ini", "# /etc/systemd/system/restact-executor.service"],
  ["ini", "# /etc/systemd/system/restact-front.service"],
  ["ini", "# /etc/systemd/system/restact-executor@.service"],
  ["sh", "# start both"],
  ["js", "// probe.mjs"],
  ["sql", "-- forget every compiled artifact"],
  ["js", "// restact-ext-plugin/index.mjs"],
  ["json", '{ "name": "restact-ext-plugin"'],
  ["toml", "# wrangler.toml"],
  ["ts", "// dev.ts, development only"],
  ["ts", "// executor.ts, development only"],
  ["ts", "// worker.ts, development only"],
];

const SOCKET = "/run/restact/executor.sock";
const DIR = "/run/restact";
const ENV_FILE = "/etc/restact/front.env";

const config = () => guideBlock("capnp", "# config.capnp");
const unit = (name: string) => guideBlock("ini", "# /etc/systemd/system/" + name);
const EXECUTOR_UNIT = "restact-executor.service";
const FRONT_UNIT = "restact-front.service";
const TEMPLATE_UNIT = "restact-executor@.service";

// The lines of a block that do something: no blank line and no comment.
const active = (text: string): string[] =>
  text.split("\n").filter((l) => l.trim() !== "" && !l.startsWith("#"));

// A unit's lines as systemd reads them: indentation and spaces around the first "=" change nothing.
const unitLines = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim().replace(/\s*=\s*/, "="))
    .filter((l) => l !== "" && !/^[#;]/.test(l));

const values = (text: string, key: string): string[] =>
  unitLines(text)
    .filter((l) => l.startsWith(key + "="))
    .map((l) => l.slice(key.length + 1));
function one(text: string, key: string): string {
  const found = values(text, key);
  assert.equal(found.length, 1, "exactly one " + key + "= line");
  return found[0] as string;
}

const present = (tool: string): boolean => spawnSync(tool, ["--version"]).error === undefined;

// A skip names the tool. CI must not pass by skipping the unit check.
function need(t: TestContext, ...tools: string[]): boolean {
  for (const tool of tools) {
    if (present(tool)) continue;
    assert.ok(
      !(tool === "systemd-analyze" && process.env.CI === "true"),
      tool + " is absent in CI",
    );
    t.skip(tool + " is absent");
    return false;
  }
  return true;
}

function run(tool: string, args: string[], input?: string): { status: number | null; out: string } {
  const r = spawnSync(tool, args, { encoding: "utf8", input, timeout: 10_000 });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function scratch<T>(base: string, use: (dir: string) => T): T {
  const dir = mkdtempSync(join(base, "restact-guide-"));
  try {
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- the commands, run without sudo under a temporary directory ----

const COMMANDS = new Set([
  "install",
  "cp",
  "chmod",
  "for",
  "done",
  "printf",
  "tee",
  "openssl",
  "node",
]);

// The page's commands with "sudo " removed and the system paths moved. Throws on anything that could reach outside.
function contained(block: string, root: string): string {
  let script = block.replaceAll("sudo ", "");
  for (const path of ["/etc/restact", "/srv/restact", "/usr/local/bin"]) {
    script = script.replaceAll(path, root + path);
  }
  const code = active(script).join("\n");
  assert.doesNotMatch(
    code,
    /\.\.|~|`|\$(?!name\b|\()/,
    "a path or a variable that the test cannot follow",
  );
  // Every absolute path, quoted text included.
  for (const [path] of code.matchAll(/(?<![\w.@}/-])\/[^\s'"();|&<>]*/g)) {
    assert.ok(
      path.startsWith(root + "/") || path === "/dev/null",
      "an absolute path outside the temporary directory is left: " + path,
    );
  }
  for (const segment of code.replace(/'[^']*'/g, "''").split(/[\n;|&]+|\$\(/)) {
    const word =
      segment
        .trim()
        .replace(/^do(\s+|$)/, "")
        .split(/\s+/)[0] ?? "";
    assert.ok(word === "" || COMMANDS.has(word), "a command that the test does not run: " + word);
  }
  return script;
}

function shell(script: string, cwd: string, umask: "022" | "077"): void {
  const r = spawnSync("bash", ["-euo", "pipefail", "-c", "umask " + umask + "\n" + script], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    env: { PATH: dirname(process.execPath) + ":/usr/bin:/bin", HOME: cwd },
  });
  assert.equal(r.status, 0, "the block failed:\n" + script + "\n" + r.stderr);
}

const mode = (path: string): number => statSync(path).mode & 0o7777;

function walk(path: string): string[] {
  const s = lstatSync(path);
  if (!s.isDirectory()) return [path];
  return [path, ...readdirSync(path).flatMap((n) => walk(join(path, n)))];
}

// ---- the pieces of the page that the text checks read ----

// GitHub's anchor for a heading.
function anchors(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const found = new Set<string>();
  for (const line of outsideBlocks(markdown).split("\n")) {
    const heading = /^#{1,6}\s+(.*?)\s*#*$/.exec(line)?.[1];
    if (heading === undefined) continue;
    const slug = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, "")
      .replaceAll(" ", "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    found.add(n === 0 ? slug : slug + "-" + n);
  }
  return found;
}

function outsideBlocks(markdown: string): string {
  return markdown.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, "");
}

function section(markdown: string, title: string, page: string): string {
  const lines = markdown.split("\n");
  const start = lines.indexOf("## " + title);
  assert.ok(start >= 0, page + ' has no "## ' + title + '" heading');
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

// Each table as its body rows' cells.
function tables(text: string): string[][][] {
  return (text.match(/(^\|.*\|[ \t]*\n?)+/gm) ?? []).map((t) =>
    t
      .trimEnd()
      .split("\n")
      .slice(2)
      .map((row) =>
        row
          .split(/(?<!\\)\|/)
          .slice(1, -1)
          .map((c) => c.trim()),
      ),
  );
}

function optionNames(path: string, type: string): string[] {
  const body = new RegExp("^export type " + type + " = \\{\\n([\\s\\S]*?)^\\};", "m").exec(
    read(path),
  )?.[1];
  const names = [...(body ?? "").matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1] as string);
  assert.ok(names.includes("onEvent") && names.length >= 6, type + " was not read from " + path);
  return names.sort();
}

describe("the external executor's guide", () => {
  test("X7c.01 the page has the guide's blocks and no other, by fence and first line", () => {
    const want = BLOCKS.map(([lang, first]) => lang + " " + first).sort();
    const got = blocksOf(readGuide())
      .map((b) => b.lang + " " + firstLine(b))
      .sort();
    assert.deepEqual(got, want);
  });

  test("the install command includes the server’s optional ws peer", () => {
    const { peerDependencies } = JSON.parse(read("packages/runner/package.json"));
    assert.deepEqual(active(guideBlock("sh", "# install the app dependencies")), [
      `npm install @restact/core @restact/hono @restact/runner hono ws@${peerDependencies.ws}`,
    ]);
  });

  const UNITS = [EXECUTOR_UNIT, FRONT_UNIT, TEMPLATE_UNIT];

  // verify exits 0 on an unknown key or a bad value and only warns, so the output is read too.
  function verify(texts: Record<string, string>): { status: number | null; named: string[] } {
    return scratch(tmpdir(), (dir) => {
      for (const [name, text] of Object.entries(texts)) {
        let body = text;
        for (const program of ["/usr/local/bin/workerd", "/usr/bin/node", "/usr/bin/setfacl"]) {
          if (!existsSync(program)) body = body.replaceAll(program, process.execPath);
        }
        writeFileSync(join(dir, name), body);
      }
      const r = run("systemd-analyze", [
        "verify",
        "--man=no",
        join(dir, EXECUTOR_UNIT),
        join(dir, FRONT_UNIT),
        join(dir, "restact-executor@club.service"),
      ]);
      const named = r.out
        .split("\n")
        .filter((l) => /restact-(executor(@\w*)?|front)\.service/.test(l));
      return { status: r.status, named };
    });
  }

  test("X7c.02 the three units and an instance pass systemd-analyze verify", (t) => {
    const texts = Object.fromEntries(UNITS.map((u) => [u, unit(u)]));
    if (!need(t, "systemd-analyze")) return;
    assert.deepEqual(verify(texts), { status: 0, named: [] });
    // The control: a misspelt key in one unit is seen.
    const misspelt = (texts[FRONT_UNIT] as string).replace(
      "[Service]\n",
      "[Service]\nRestrat=no\n",
    );
    assert.notEqual(misspelt, texts[FRONT_UNIT], "the control changed nothing");
    const seen = verify({ ...texts, [FRONT_UNIT]: misspelt }).named;
    assert.ok(
      seen.some((l) => l.includes("Restrat")),
      "the check does not see a misspelt key",
    );
  });

  test("X7c.03 systemd-sysusers takes the block and names both users", (t) => {
    const block = guideBlock("conf", "# /etc/sysusers.d/restact.conf");
    if (!need(t, "systemd-sysusers")) return;
    // An empty root, so a user that this host already has is still named.
    const r = scratch(tmpdir(), (root) =>
      run("systemd-sysusers", ["--dry-run", "--root=" + root, "-"], block),
    );
    assert.equal(r.status, 0, r.out);
    const users = [...r.out.matchAll(/Creating user '([^']+)'/g)].map((m) => m[1]).sort();
    assert.deepEqual(users, ["restact-executor", "restact-front"], r.out);
  });

  // The page's one tmpfiles line, its fields.
  function socketDirLine(): string[] {
    const lines = active(guideBlock("conf", "# /etc/tmpfiles.d/restact.conf"));
    assert.equal(lines.length, 1, "one tmpfiles.d line");
    return (lines[0] as string).split(/\s+/);
  }

  test("X7c.03 the tmpfiles.d line makes the directory of mode 2750", (t) => {
    const fields = socketDirLine();
    if (!need(t, "systemd-tmpfiles")) return;
    scratch(process.env.XDG_RUNTIME_DIR ?? tmpdir(), (root) => {
      const dir = join(root, "socket");
      const [type, , bits, , , age] = fields;
      const conf = join(root, "restact.conf");
      const own = [type, dir, bits, process.getuid?.(), process.getgid?.(), age];
      writeFileSync(conf, own.join(" ") + "\n");
      const r = run("systemd-tmpfiles", ["--create", conf]);
      assert.equal(r.status, 0, r.out);
      assert.equal(mode(dir).toString(8), "2750");
    });
  });

  test("X7c.03 the guide's setfacl removes an added entry and a default entry, and the mode stays", (t) => {
    const command = active(guideBlock("sh", "# create the users and the socket's directory"))
      .map((l) => l.replace(/^sudo /, ""))
      .find((l) => l.startsWith("setfacl "));
    assert.ok(
      command !== undefined && command.endsWith(" " + DIR),
      "the block has no setfacl on " + DIR,
    );
    const flags = command.split(/\s+/).slice(1, -1);
    if (!need(t, "setfacl", "getfacl")) return;
    scratch(process.env.XDG_RUNTIME_DIR ?? tmpdir(), (dir) => {
      chmodSync(dir, 0o2750);
      const entries = () => run("getfacl", ["-p", "-c", dir]).out;
      for (const args of [["-m"], ["-d", "-m"]]) {
        const r = run("setfacl", [...args, "u:0:rwx", dir]);
        assert.equal(r.status, 0, r.out);
      }
      assert.match(entries(), /^user:(root|0):rwx/m);
      assert.match(entries(), /^default:/m);
      const r = run("setfacl", [...flags, dir]);
      assert.equal(r.status, 0, r.out);
      assert.doesNotMatch(entries(), /^(user:[^:]+:|group:[^:]+:|default:)/m);
      assert.equal(mode(dir).toString(8), "2750");
    });
  });

  test("X7c.04 the environment file, the installed files and the binary, without sudo", (t) => {
    const envBlock = guideBlock("sh", "# make the front's environment file");
    const files = guideBlock("sh", "# install the server and the front");
    const binary = guideBlock("sh", "# install the workerd binary");
    if (!need(t, "openssl")) return;
    scratch(tmpdir(), (tmp) => {
      const root = join(realpathSync(tmp), "root");
      const project = join(tmp, "project");
      // The guard itself, so that a change to it cannot let a command through unseen.
      for (const bad of ["sudo cp a /etc/passwd", "sudo rm -r x", "cp a ../b", 'cp a "$HOME"']) {
        assert.throws(() => contained(bad, root), assert.AssertionError, bad);
      }
      const scripts = [envBlock, files, binary].map((b) => contained(b, root));
      const [envScript, filesScript, binaryScript] = scripts as [string, string, string];

      for (const d of ["/etc", "/srv", "/usr/local/bin"]) mkdirSync(root + d, { recursive: true });
      for (const f of [
        "package.json",
        "node_modules/ws/index.js",
        "executor.ts",
        "probe.mjs",
        "config.capnp",
        "dist/worker.js",
      ]) {
        mkdirSync(dirname(join(project, f)), { recursive: true });
        writeFileSync(join(project, f), "{}\n");
        // Open to its group and others, so that the block has to close it.
        chmodSync(join(project, f), 0o666);
      }

      // Under 022 as well: the file must be closed by the block, not by the operator's umask.
      for (const umask of ["022", "077"] as const) {
        shell(envScript, project, umask);
        const file = root + ENV_FILE;
        assert.equal(mode(file).toString(8), "600", "the environment file under umask " + umask);
        const lines = readFileSync(file, "utf8").trimEnd().split("\n");
        assert.equal(lines.length, 3);
        for (const line of lines) assert.match(line, /^[A-Z_]+=[0-9a-f]{64}$/);
        assert.equal(new Set(lines.map((l) => l.split("=")[1])).size, 3, "the keys differ");
      }
      assert.equal(mode(root + "/etc/restact") & 0o022, 0, "/etc/restact");

      shell(filesScript, project, "077");
      const srv = root + "/srv/restact";
      for (const f of [
        "server/package.json",
        "server/node_modules/ws/index.js",
        "server/executor.ts",
        "server/probe.mjs",
        "front/config.capnp",
        "front/dist/worker.js",
      ]) {
        assert.ok(existsSync(join(srv, f)), "not installed: " + f);
      }
      // Nothing else is installed: what lands here is readable by every user, the environment file included.
      const installedFiles = walk(srv).filter((p) => !lstatSync(p).isDirectory());
      assert.equal(installedFiles.length, 6, installedFiles.join("\n"));
      for (const path of walk(srv)) {
        const s = lstatSync(path);
        const all = s.isDirectory() ? 0o005 : 0o004;
        assert.equal(s.mode & 0o022, 0, "writable by group or others: " + path);
        assert.equal(s.mode & all, all, "not readable by all: " + path);
      }

      if (process.arch !== "x64") {
        t.diagnostic("the workerd block names the x64 package: not run on " + process.arch);
        return;
      }
      const workerd = fileURLToPath(new URL("../node_modules/workerd", import.meta.url));
      symlinkSync(realpathSync(workerd), join(project, "node_modules/workerd"));
      shell(binaryScript, project, "077");
      const installed = root + "/usr/local/bin/workerd";
      assert.equal(mode(installed).toString(8), "755");
      const r = run(installed, ["--version"]);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /^workerd \d{4}-\d{2}-\d{2}/);
    });
  });

  test("X7c.05 the units' limits cover the code's defaults", () => {
    const { maxProcesses, maxQueue } = POOL_DEFAULTS;
    const maxConnections = maxProcesses + maxQueue + 64;
    const files = 2 * maxConnections + 4 * maxProcesses + 64;
    assert.equal(files, 374, "the pool's defaults moved: the guide's LimitNOFILE= text too");
    // ADR 0042 section 9's sum.
    const memory =
      maxProcesses * 1_140_850_688 + 2 * 268_435_456 + 215_482_368 + 37_748_736 + 606_350_592;
    const deadline = /^export const DEFAULT_REQUEST_TIMEOUT_MS = ([\d_]+);/m.exec(
      read("packages/core/src/deadline.ts"),
    )?.[1];
    assert.ok(deadline, "the deadline's default was not read");
    const stop = Number(deadline.replaceAll("_", "")) / 1000 + 5;

    // The page's own numbers: an operator sizes the host from the text, not from the code.
    const perChild = /memoryLimitBytes: (\d+) \* (\d+) \* (\d+)/.exec(
      guideBlock("ts", "// executor.ts"),
    );
    assert.ok(perChild, "executor.ts's memoryLimitBytes was not read");
    const limit = Number(perChild[1]) * Number(perChild[2]) * Number(perChild[3]);
    assert.equal(limit + 64 * 2 ** 20, 1_140_850_688, "the sum's share of one child");
    const gib = (memory / 2 ** 30).toFixed(1);

    const rows = tables(section(readGuide(), "Set up the host", GUIDE)).flat();
    const why = (setting: string): string => {
      const found = rows.filter((r) => (r[0] ?? "").startsWith("`" + setting));
      assert.equal(found.length, 1, "one table row for " + setting);
      return (found[0] as string[])[1] as string;
    };
    const numbers = (text: string): string[] => (text.match(/\d+(\.\d+)?/g) ?? []).sort();
    const files_ = why("LimitNOFILE=");
    assert.deepEqual(
      numbers(files_),
      [files, maxConnections, 4, maxProcesses, 64].map(String).sort(),
      "the numbers in the LimitNOFILE= row",
    );
    assert.match(files_, new RegExp("maxConnections`? \\(" + maxConnections + "\\)"));
    assert.match(files_, new RegExp("maxProcesses`? \\(" + maxProcesses + "\\)"));
    assert.deepEqual(numbers(why("MemoryMax=")), [gib, "64"].sort(), "the MemoryMax= row");
    assert.match(why("MemoryMax="), new RegExp(gib.replace(".", "\\.") + " GiB"));
    assert.deepEqual(numbers(why("TimeoutStopSec=")), ["5"], "the TimeoutStopSec= row");
    // 2.5 GiB is the startup proof's floor, which process-executor.md holds.
    assert.ok(read("docs/process-executor.md").includes("2.5 GiB"), "the floor moved");
    const sizes = [...readGuide().matchAll(/([\d.]+)\s+GiB/g)].map((m) => m[1] as string);
    assert.deepEqual([...new Set(sizes)].sort(), [gib, "2.5"].sort(), "each GiB on the page");
    // A row's setting, when it has a value, is the units' value.
    for (const row of rows) {
      const setting = /^`([A-Za-z]+)=([^`]+)`$/.exec(row[0] ?? "");
      if (setting === null) continue;
      for (const name of [EXECUTOR_UNIT, TEMPLATE_UNIT]) {
        assert.equal(one(unit(name), setting[1] as string), setting[2], name + ": " + row[0]);
      }
    }

    const UNIT_OF: Record<string, number> = { K: 2 ** 10, M: 2 ** 20, G: 2 ** 30, T: 2 ** 40 };
    for (const name of [EXECUTOR_UNIT, TEMPLATE_UNIT]) {
      const text = unit(name);
      const nofile = one(text, "LimitNOFILE");
      assert.match(nofile, /^\d+$/, name);
      assert.ok(Number(nofile) >= files, name + ": LimitNOFILE=" + nofile + " is below " + files);
      const max = /^(\d+)([KMGT])$/.exec(one(text, "MemoryMax"));
      assert.ok(max, name + ": MemoryMax= is not a number with K, M, G or T");
      const bytes = Number(max[1]) * (UNIT_OF[max[2] as string] as number);
      assert.ok(bytes > memory, name + ": MemoryMax= is not above " + memory + " bytes");
      const timeout = one(text, "TimeoutStopSec");
      assert.match(timeout, /^\d+$/, name);
      assert.ok(Number(timeout) > stop, name + ": TimeoutStopSec= is not above " + stop);
    }
  });

  test("X7c.06 the table of wrong setups has one linked row for each code", () => {
    const page = readGuide();
    const codes = [
      ...EXTERNAL_CODES,
      ...SERVER_CODES.filter((c) => c.startsWith("socket-")),
    ].sort();
    assert.equal(codes.length, 14);
    const found = tables(section(page, "What refuses a wrong setup", GUIDE));
    assert.equal(found.length, 1, "one table under What refuses a wrong setup");
    const linked = (found[0] as string[][]).map((row) => {
      const link = /^\[`?([\w-]+)`?\]\(#([\w-]+)\)$/.exec(row[1] ?? "");
      assert.ok(link, "the second cell is not one linked code: " + row.join(" | "));
      assert.equal(link[2], link[1], "a code linked to another heading");
      return link[1] as string;
    });
    assert.deepEqual(linked.sort(), codes);
    const headings = page.split("\n").filter((l) => l.startsWith("### "));
    for (const code of codes) {
      assert.equal(headings.filter((h) => h === "### " + code).length, 1, "heading " + code);
    }
  });

  test("X7c.07 the socket's path, the users and the keys agree across the blocks", () => {
    const executorTs = guideBlock("ts", "// executor.ts");
    assert.equal(/address = "unix:([^"]*)"/.exec(config())?.[1], SOCKET, "the config's socket");
    assert.equal(
      /socketPath: process\.argv\[2\] \?\? "([^"]*)"/.exec(executorTs)?.[1],
      SOCKET,
      "executor.ts's socket",
    );
    const [type, path, bits, owner, group] = socketDirLine();
    assert.deepEqual([type, path, bits], ["d", DIR, "2750"], "the tmpfiles.d line");
    assert.equal(dirname(SOCKET), path);

    // Two users, and no line that puts anyone in another group.
    const users = active(guideBlock("conf", "# /etc/sysusers.d/restact.conf")).map((l) => {
      const name = /^u (\S+) - "[^"]*"$/.exec(l)?.[1];
      assert.ok(name, "not a plain user line: " + l);
      return name;
    });
    assert.deepEqual(users, ["restact-executor", "restact-front"]);
    assert.deepEqual([owner, group], users, "the directory's owner and group");

    assert.deepEqual(active(guideBlock("sh", "# create the users and the socket's directory")), [
      "sudo systemd-sysusers /etc/sysusers.d/restact.conf",
      "sudo systemd-tmpfiles --create /etc/tmpfiles.d/restact.conf",
      "sudo setfacl -b -k " + DIR,
    ]);

    // Closed lists: a unit sets no other identity, environment, command, mode or directory than these.
    const unitKeys = (name: string): string[] =>
      unitLines(unit(name))
        .filter((l) => !l.startsWith("["))
        .map((l) => l.slice(0, l.indexOf("=")))
        .sort();
    const SERVER_KEYS = [
      "Description",
      "Type",
      "User",
      "ExecStartPre",
      "ExecStart",
      "KillMode",
      "TimeoutStopSec",
      "Restart",
      "RestartSec",
      "LimitNOFILE",
      "MemoryMax",
      "OOMPolicy",
      "WantedBy",
    ].sort();

    for (const [name, suffix, user] of [
      [EXECUTOR_UNIT, "", owner],
      [TEMPLATE_UNIT, "-%i", owner + "-%i"],
    ] as const) {
      const text = unit(name);
      assert.deepEqual(unitKeys(name), SERVER_KEYS, name);
      assert.equal(one(text, "User"), user, name);
      assert.equal(
        one(text, "ExecStartPre"),
        "+/usr/bin/setfacl -b -k " + DIR + suffix,
        name + ": the one command that runs as root",
      );
      assert.equal(
        one(text, "ExecStart"),
        "/usr/bin/env -i /usr/bin/node /srv/restact" +
          suffix +
          "/server/executor.ts " +
          DIR +
          suffix +
          "/executor.sock",
        name + ": an empty environment and the server's socket",
      );
      assert.equal(one(text, "KillMode"), "mixed", name);
      assert.equal(one(text, "OOMPolicy"), "continue", name);
      assert.equal(one(text, "Restart"), "on-failure", name);
    }

    assert.deepEqual(
      unitKeys(FRONT_UNIT),
      [
        "Description",
        "Requires",
        "After",
        "Type",
        "User",
        "EnvironmentFile",
        "ExecStart",
        "Restart",
        "RestartSec",
        "WantedBy",
      ].sort(),
    );
    const front = unit(FRONT_UNIT);
    assert.equal(one(front, "Restart"), "on-failure");
    assert.equal(one(front, "Requires"), EXECUTOR_UNIT);
    assert.equal(one(front, "After"), EXECUTOR_UNIT);
    assert.equal(one(front, "User"), group);
    assert.equal(one(front, "EnvironmentFile"), ENV_FILE);
    assert.equal(
      one(front, "ExecStart"),
      "/usr/local/bin/workerd serve /srv/restact/front/config.capnp",
    );

    assert.deepEqual(active(guideBlock("sh", "# start both")), [
      "sudo systemctl daemon-reload",
      "sudo systemctl enable --now " + EXECUTOR_UNIT + " " + FRONT_UNIT,
    ]);

    // An opt-out belongs to the development blocks only.
    for (const [lang, first] of BLOCKS.slice(0, 4)) {
      assert.doesNotMatch(
        guideBlock(lang, first),
        /\b(uncontained|trustedLocalUsers|trustedVerbs|trustedLauncher|loopback)\b/,
        first,
      );
    }

    const keys = guideBlock("sh", "# make the front's environment file");
    assert.ok(keys.includes("sudo install -m 0600 /dev/null " + ENV_FILE + "\n"), "closed first");
    assert.ok(keys.includes("| sudo tee " + ENV_FILE + " > /dev/null"), "written by root, unseen");
    const made = /^for name in ([^;]*); do$/m.exec(keys)?.[1]?.split(/\s+/).sort();
    const taken = [...config().matchAll(/fromEnvironment = "([^"]*)"/g)].map((m) => m[1]).sort();
    assert.equal(taken.length, 3);
    assert.deepEqual(made, taken, "the names in the environment file and in the config");

    // Without sudo the files would belong to the reader, who could then change the next start.
    for (const first of [
      "# make the front's environment file",
      "# install the server and the front",
      "# install the workerd binary",
    ]) {
      const code = active(guideBlock("sh", first)).join("\n");
      assert.doesNotMatch(code, /(?<!sudo )\b(install|cp|chmod|tee) /, first);
      assert.doesNotMatch(code, /\bchown\b/, first);
    }

    const page = readGuide();
    const abstract = page.split(/(?<=\.)\s+|\n\n/).filter((s) => s.includes("unix-abstract:"));
    assert.equal(abstract.length, 1, "one sentence names unix-abstract:");
    assert.equal(page.split("unix-abstract:").length, 2, "unix-abstract: once");
    assert.match(abstract[0] as string, /\b(never|not)\b/i);

    let addresses = 0;
    for (const b of blocksOf(page)) {
      for (const m of b.text.matchAll(/\b(?:address|host)\s*[:=]\s*["'`]([^"'`]*)/g)) {
        addresses++;
        assert.match(m[1] as string, /^(unix:|127\.0\.0\.1(:\d+)?$)/, firstLine(b));
      }
      for (const m of b.text.matchAll(/\bhttps?:\/\/([^/:"'`\s]+)/g)) {
        assert.ok(["127.0.0.1", "restact-executor"].includes(m[1] as string), firstLine(b) + m[0]);
      }
      // An address for every interface, in any spelling of a key.
      assert.doesNotMatch(b.text, /\b0\.0\.0\.0\b|\[::\]|["'`]\*(:\d+)?["'`]/, firstLine(b));
    }
    assert.ok(addresses >= 4, "the blocks' addresses were not read");
  });

  test("X7c.11 the blocks give each directory and file its exact mode", () => {
    // chmod -R repairs some wider modes afterwards, so a run of the block does not show them.
    const set = [
      "# make the front's environment file",
      "# install the server and the front",
      "# install the workerd binary",
    ].flatMap((first) =>
      active(guideBlock("sh", first))
        .filter((l) => /\b(install|chmod)\b/.test(l))
        .map((l) => l.replace(/^sudo /, "").replace(/"\$\(.*\)"/, "<binary>")),
    );
    assert.deepEqual(set, [
      "install -d -m 0755 /etc/restact",
      "install -m 0600 /dev/null " + ENV_FILE,
      "install -d -m 0755 /srv/restact/server /srv/restact/front/dist",
      "install -m 0644 config.capnp /srv/restact/front/config.capnp",
      "install -m 0644 dist/worker.js /srv/restact/front/dist/worker.js",
      "chmod -R a+rX,go-w /srv/restact",
      "install -m 0755 <binary> /usr/local/bin/workerd",
    ]);
  });

  test("X7c.12 config.capnp has the two services and the block's bindings, and no literal value", () => {
    const code = config().replace(/#.*$/gm, "");
    // Every named thing with the kind of its value, so a third service or a text binding is one more entry.
    const named = [...code.matchAll(/\bname\s*=\s*"([^"]*)"\s*,\s*(\w+)\s*=\s*("[^"]*")?/g)].map(
      (m) => [m[1], m[2], m[3]?.slice(1, -1)].filter((v) => v !== undefined).join(" "),
    );
    assert.equal(code.match(/\bname\s*=/g)?.length, named.length, "a name that was not read");
    assert.deepEqual(named, [
      "app worker",
      "worker.js esModule",
      "EXECUTOR service restact-executor",
      "TENANT_KEY fromEnvironment RESTACT_TENANT_KEY",
      "ETAG_KEY fromEnvironment RESTACT_ETAG_KEY",
      "TOKEN_KEY fromEnvironment RESTACT_TOKEN_KEY",
      "restact-executor external",
      "http address 127.0.0.1:8080",
    ]);
    assert.doesNotMatch(code, /\b(text|data|json)\s*=/, "a literal value in the config");
  });

  // The numbered steps under a heading, each with its wrapped lines, and the inline code of a text.
  function stepsUnder(heading: string): { all: string; steps: string[] } {
    const lines = readGuide().split("\n");
    const start = lines.indexOf("### " + heading);
    assert.ok(start >= 0, 'no "### ' + heading + '" heading');
    const end = lines.findIndex((l, i) => i > start && /^###? /.test(l));
    const all = lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
    const prose = outsideBlocks(all);
    const steps = prose.match(/^\d+\. .*(?:\n(?: {2,}.*|[ \t]*(?=\n {2})))*/gm) ?? [];
    assert.ok(steps.length >= 5, "the numbered steps under " + heading + " were not read");
    return { all: prose, steps };
  }
  const spans = (text: string): string[] =>
    [...text.matchAll(/`([^`]+)`/g)].map((m) => (m[1] as string).replace(/\s+/g, " "));
  // A span that a shell takes: an operator pastes it whole, so the rows below compare it whole.
  const commandsOf = (text: string): string[] =>
    spans(text).filter((c) => /^(sudo|systemctl|journalctl|setfacl|systemd-[\w-]+) /.test(c));
  const unique = (values: string[]): string[] => [...new Set(values)].sort();

  test("X7c.13 the template's steps give an instance its own users, directory, tree, key file and front", () => {
    const { steps } = stepsUnder("One server per deployment");
    const code = spans(steps.join("\n"));
    assert.deepEqual(commandsOf(steps.join("\n")), [
      "sudo systemd-sysusers /etc/sysusers.d/restact-club.conf",
      "sudo systemd-tmpfiles --create /etc/tmpfiles.d/restact-club.conf",
      "sudo setfacl -b -k /run/restact-club",
      "sudo systemctl daemon-reload",
      "sudo systemctl enable --now restact-executor@club.service restact-front-club.service",
    ]);
    const starting = (prefix: string) => unique(code.filter((c) => c.startsWith(prefix)));

    assert.deepEqual(
      starting("u ").map((c) => c.split(" ")[1]),
      ["restact-executor-club", "restact-front-club"],
    );
    assert.deepEqual(starting("m "), [], "a user in another group");
    assert.deepEqual(starting("d "), [
      "d /run/restact-club 2750 restact-executor-club restact-front-club -",
    ]);
    for (const value of ["/srv/restact-club", "unix:/run/restact-club/executor.sock"]) {
      assert.ok(code.includes(value), "the steps do not name " + value);
    }

    const KEYS = "/etc/restact/front-club.env";
    assert.deepEqual(unique(code.filter((c) => /^\/etc\/restact\/.*\.env$/.test(c))), [
      KEYS,
      ENV_FILE,
    ]);
    // Named once where the keys are made and once in the front's unit, so neither shares the first front's file.
    assert.ok(steps.filter((s) => s.includes(KEYS)).length >= 2, "no step makes " + KEYS);

    for (const [key, value] of [
      ["User", "restact-front-club"],
      ["EnvironmentFile", KEYS],
      ["Requires", "restact-executor@club.service"],
      ["After", "restact-executor@club.service"],
      ["ExecStart", "/usr/local/bin/workerd serve /srv/restact-club/front/config.capnp"],
    ] as const) {
      // "Requires=" alone is the key's name, not a line of the unit.
      const lines = starting(key + "=").filter((c) => c !== key + "=");
      assert.deepEqual(lines, [key + "=" + value]);
    }
  });

  test("X7c.14 the upgrade names one second tree, socket and unit, and installs into no tree in use", () => {
    const { all, steps } = stepsUnder("Upgrade");
    const code = spans(steps.join("\n"));

    assert.deepEqual(commandsOf(steps.join("\n")), [
      "systemctl cat restact-front.service",
      "sudo rm -rf /srv/restact-next",
      "sudo systemctl daemon-reload",
      "sudo systemctl enable --now restact-executor-next.service",
      "journalctl -u restact-executor-next.service",
      "sudo systemctl daemon-reload",
      "sudo systemctl restart restact-front.service",
      "sudo systemctl disable --now restact-executor-next.service",
      "sudo systemctl disable --now restact-executor.service",
    ]);
    // A step taken out leaves a gap or a shorter list; the new workerd goes in before the new server starts.
    assert.deepEqual(
      steps.map((s) => Number.parseInt(s, 10)),
      [1, 2, 3, 4, 5, 6, 7, 8, 9],
    );
    const binary = steps.findIndex((s) => spans(s).includes("/usr/local/bin/workerd"));
    const started = steps.findIndex((s) =>
      spans(s).includes("sudo systemctl enable --now restact-executor-next.service"),
    );
    assert.ok(binary >= 0 && binary < started, "no step installs the new workerd first");

    // An instance's second server has no template, so its names are given outside the list.
    const listed = steps.reduce((text, step) => text.replace(step, ""), all);
    assert.deepEqual(
      unique(spans(listed).filter((c) => c.includes("club"))),
      unique([
        "club",
        "/etc/systemd/system/restact-executor-club-next.service",
        "restact-executor-club",
        "/srv/restact-club-next",
        "/run/restact-club/executor-next.sock",
        "/run/restact-club",
        "restact-front-club.service",
        "restact-executor@club.service",
      ]),
    );

    // An instance's upgrade (the -club- names) may stand beside the plain one.
    const sockets = code.flatMap((c) => c.match(/[\w/.-]*\.sock\b/g) ?? []);
    assert.ok(sockets.length >= 2, "the second socket was not read");
    for (const s of sockets) assert.match(s, /^\/run\/restact(-club)?\/executor-next\.sock$/);
    assert.ok(sockets.includes("/run/restact/executor-next.sock"));

    // A tree that is not a -next one is the one in use: a step may name it only as the thing that "for" replaces.
    let second = 0;
    for (const step of steps) {
      for (const m of step.matchAll(/(for\s+`)?(\/srv\/restact[\w-]*)/g)) {
        const tree = m[2] as string;
        if (tree.endsWith("-next")) second++;
        else assert.ok(m[1], "a step names the tree in use, " + tree + ":\n" + step);
      }
    }
    assert.ok(second >= 3, "the second tree was not read");
    assert.match(steps.join("\n"), /`\/srv\/restact-next`\s+for\s+`\/srv\/restact`/);
    for (const path of [
      "/srv/restact-next/server/executor.ts",
      "/srv/restact-next/front/config.capnp",
    ]) {
      assert.ok(
        code.some((c) => c.includes(path)),
        "no step names " + path,
      );
    }

    const OLD = EXECUTOR_UNIT;
    const NEXT = "restact-executor-next.service";
    const units = code.flatMap((c) => c.match(/restact-executor[\w@-]*\.service/g) ?? []);
    for (const u of units) {
      assert.match(
        u,
        /^restact-executor(-club)?(-next)?\.service$|^restact-executor@club\.service$/,
      );
    }
    const at = (what: string, found: (step: string) => boolean): number => {
      const i = steps.findIndex(found);
      assert.ok(i >= 0, "no step " + what);
      return i;
    };
    const command = (c: string) => (step: string) => spans(step).includes(c);
    const copy = at("copies the unit", (s) => s.includes("/etc/systemd/system/" + OLD));
    assert.ok(spans(steps[copy] as string).includes(NEXT), "the copy is not " + NEXT);
    const enable = at("starts " + NEXT, command("sudo systemctl enable --now " + NEXT));
    assert.ok(command("journalctl -u " + NEXT)(steps[enable] as string), "the second unit's log");
    const move = at("moves the front", (s) => s.includes("`Requires=`"));
    const moved = spans(steps[move] as string);
    assert.ok(moved.includes("After=") && moved.includes(NEXT) && !moved.includes(OLD));
    const disable = at("stops the old unit", command("sudo systemctl disable --now " + OLD));
    assert.ok(copy < enable && enable < move && move < disable, "the steps' order");
    // Only going back stops the new server: after the front has moved, in the step that sends the request.
    const stops = (c: string) => /systemctl (disable|stop|kill)\b/.test(c) && c.includes(NEXT);
    const back = at("goes back", (s) => spans(s).some(stops));
    assert.ok(move < back && back < disable, "going back is out of order");
    assert.deepEqual(
      code.filter(stops),
      ["sudo systemctl disable --now " + NEXT],
      "another step stops the new server",
    );
  });

  // The recovery is typed by hand during an incident, so its commands are pinned whole. A span with a space is a
  // command; a name or a setting has none.
  test("X7c.15 the recovery's commands are these, in this order, in six numbered steps", () => {
    const lines = readGuide().split("\n");
    const start = lines.indexOf("### After an escape that owns the server");
    assert.ok(start >= 0, "no recovery heading");
    const end = lines.findIndex((l, i) => i > start && /^##(#)? /.test(l));
    const body = lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
    // Inline code and fenced blocks as they come, so the SQL block keeps its place among the commands.
    const found = [...body.matchAll(/^```\w*\n([\s\S]*?)^```$|`([^`]+)`/gm)].flatMap((m) => {
      if (m[1] !== undefined) return active(m[1]).filter((l) => !l.startsWith("--"));
      const span = (m[2] as string).replace(/\s+/g, " ");
      return span.includes(" ") ? [span] : [];
    });
    const UNITS = "restact-front.service restact-executor.service";
    assert.deepEqual(found, [
      "sudo systemctl stop --no-block " + UNITS,
      "sudo systemctl kill --signal=SIGKILL restact-executor.service",
      "sudo systemctl disable " + UNITS,
      "systemctl status " + UNITS,
      "sudo journalctl -u restact-front.service -u restact-executor.service",
      "sudo systemctl poweroff",
      "SELECT count(*) FROM restact_artifacts WHERE ns = '';",
      "DELETE FROM restact_artifacts WHERE ns = '';",
      "sudo systemctl daemon-reload",
      "sudo systemctl enable --now restact-executor.service restact-front.service",
    ]);
    const numbered = [...outsideBlocks(body).matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
    assert.deepEqual(numbered, [1, 2, 3, 4, 5, 6]);
  });

  // A path cut short would take far more than the tree: each removal is one of these, whole. SQL is X7c.15's.
  test("X7c.16 each command of the page that removes files names a path that it may remove", () => {
    const page = readGuide();
    const removes =
      /\b(rm|rmdir|shred|unlink|userdel|groupdel)\s+[-/"$~.*]|(^|\s)(-delete|--delete)\b/g;
    const commands = [
      ...blocksOf(page).flatMap((b) => active(b.text)),
      ...[...outsideBlocks(page).matchAll(/`([^`]+)`/g)].map((m) =>
        (m[1] as string).replace(/\s+/g, " "),
      ),
    ].filter((c) => c.search(removes) >= 0);
    assert.equal(
      commands.flatMap((c) => c.match(removes) ?? []).length,
      page.match(removes)?.length,
      "one outside a command",
    );
    assert.deepEqual(commands, ["sudo rm -rf /srv/restact-next"]);
  });

  test("X7c.08 the plugin's files and wrangler.toml are the ones that the weekly job runs", () => {
    const xw = (file: string) => read("packages/runner/test/xw/" + file);
    const plugin = xw("plugin/index.mjs").replace(
      /^(\/\/.*\n){2}/,
      "// restact-ext-plugin/index.mjs\n",
    );
    assert.equal(guideBlock("js", "// restact-ext-plugin/index.mjs"), plugin);
    assert.equal(guideBlock("json", '{ "name": "restact-ext-plugin"'), xw("plugin/package.json"));
    const toml =
      "# wrangler.toml\n" +
      xw("wrangler.toml.template")
        .replace(/^#.*\n/gm, "")
        .replace(/^name = "restact-xw"$/m, 'name = "restact-app"')
        .replace(/^name = "EXT"$/m, 'name = "EXECUTOR"')
        .replace("__SOCKET__", SOCKET);
    for (const word of ['"restact-app"', '"EXECUTOR"', SOCKET]) {
      assert.ok(toml.includes(word), "the template moved: " + word);
    }
    const lines = (s: string) => s.split("\n").filter((l) => l !== "");
    assert.deepEqual(lines(guideBlock("toml", "# wrangler.toml")), lines(toml));

    const version = /^const WRANGLER = "wrangler@([\d.]+)";$/m.exec(xw("probe.ts"))?.[1];
    assert.ok(version, "probe.ts's wrangler version was not read");
    const named = [...readGuide().matchAll(/\bwrangler[ @](\d+\.\d+\.\d+)/gi)].map((m) => m[1]);
    assert.ok(named.length > 0, "the text names no wrangler version");
    assert.deepEqual([...new Set(named)], [version]);
  });

  test("X7c.09 the runner README's two option tables name each option once", () => {
    const readme = "packages/runner/README.md";
    const found = tables(section(read(readme), "Self-hosted workerd", readme)).map((rows) =>
      rows
        .flatMap((r) => [...(r[0] ?? "").matchAll(/`(\w+)[^`]*`/g)].map((m) => m[1] as string))
        .sort(),
    );
    const want = [
      optionNames("packages/runner/src/node/external/options.ts", "ServerOptions"),
      optionNames("packages/runner/src/external/options.ts", "ExternalDriverOptions"),
    ];
    const key = (names: string[]) => names.join();
    assert.deepEqual(found.map(key).sort(), want.map(key).sort());
  });

  test("X7c.10 each relative link leads to a file, and each anchor to a heading", () => {
    const page = readGuide();
    const links = [...outsideBlocks(page).matchAll(/\]\(([^)\s]+)\)/g)]
      .map((m) => m[1] as string)
      .filter((l) => !/^[a-z]+:/.test(l));
    const broken = links.filter((link) => {
      const [file, anchor] = link.split("#") as [string, string?];
      const url = new URL(file || "external-executor.md", new URL(GUIDE, repo));
      if (!existsSync(url)) return true;
      return anchor !== undefined && !anchors(readFileSync(url, "utf8")).has(anchor);
    });
    assert.deepEqual(broken, []);
    const needed = "mounting.md#install-the-packages";
    assert.ok(links.includes(needed), "no link to " + needed);
  });
});
