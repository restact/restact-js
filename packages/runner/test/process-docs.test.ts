// The operator's guide against the texts and jobs it repeats (ADR 0024 slice 8, task 7). Pure: it needs no build.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  REFUSAL_CODES,
  type Refusal,
  type RefusalCode,
  refusalText,
} from "../src/process/refusals.ts";
import { NOT_CONTAINED, YAMA_WARNINGS } from "../src/process/report.ts";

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
};

// Any value a text reads is present; the optional keys are present only when a variant names them.
function fixOf(code: RefusalCode, over: object = {}): string {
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
  const line = refusalText({ code, values } as unknown as Refusal)
    .split("\n")
    .find((l) => l.startsWith("Fix: "));
  assert.ok(line !== undefined, code + " prints no Fix line");
  return line.slice("Fix: ".length, -1);
}

describe("the process executor's guide", () => {
  test('8.D01 the headings under "Refusals" are the refusal codes, each once and in order', () => {
    const headings = section("Refusals")
      .filter((l) => l.startsWith("### "))
      .map((l) => l.slice(4));
    assert.deepEqual(headings, [...REFUSAL_CODES]);
  });

  test("8.D02 each static Fix sentence is under its code's heading", () => {
    for (const [code, [a, b]] of Object.entries(VARYING) as [RefusalCode, [object, object]][]) {
      assert.notEqual(fixOf(code, a), fixOf(code, b), code + " no longer varies: require its Fix");
    }
    const lines = section("Refusals");
    const missing = REFUSAL_CODES.filter((code) => {
      if (Object.hasOwn(VARYING, code)) return false;
      const start = lines.indexOf("### " + code);
      if (start < 0) return true;
      const end = lines.findIndex((l, i) => i > start && l.startsWith("### "));
      return !lines
        .slice(start + 1, end < 0 ? undefined : end)
        .join("\n")
        .includes(fixOf(code));
    });
    assert.deepEqual(missing, [], "codes whose Fix sentence is not under their heading");
  });

  test("8.D03 the page holds every line both presets do not contain, and the Yama report lines", () => {
    const text = page();
    const wanted = new Set([
      ...NOT_CONTAINED.bubblewrap,
      ...NOT_CONTAINED.uid,
      ...Object.values(YAMA_WARNINGS).map((w) => w.line),
    ]);
    const missing = [...wanted].filter((line) => !text.includes(line));
    assert.deepEqual(missing, []);
  });

  test('8.D04 each row under "Choose by host" names a job of ci.yml or says "by reading"', () => {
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
