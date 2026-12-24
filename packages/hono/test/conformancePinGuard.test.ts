// The entries of expected.ts listed under #761 cannot outlive the pin they describe, and no release ships with them.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { readPin } from "../../../scripts/conformance-pin.mts";
import {
  ACCESSOR_EXPECTED,
  EXPECTED,
  type Expected,
  HTTPV_EXPECTED,
} from "./conformance/expected.ts";
import { PIN, type Pkg, pinGuard } from "./conformance/pinGuard.ts";

const root = new URL("../../../", import.meta.url);
const text = (path: string) => readFileSync(new URL(path, root), "utf8");

test("no entry under #761 outlives the pin, and none is left at a release", () => {
  const packages = readdirSync(new URL("packages/", root)).map(
    (dir) => JSON.parse(text(`packages/${dir}/package.json`)) as Pkg,
  );
  assert.ok(packages.length >= 5, "the five packages are read");
  const entries = [...EXPECTED, ...HTTPV_EXPECTED, ...ACCESSOR_EXPECTED];
  assert.deepEqual(pinGuard(entries, readPin(text(".github/workflows/ci.yml")), packages), []);
});

describe("pinGuard", () => {
  const listed: Expected = { id: "A/1", outcome: "FAIL", issue: "#761" };
  const skipped: Expected = { id: "A/2", outcome: "SKIP", issue: "#761" };
  const other: Expected = { id: "B/1", outcome: "FAIL", issue: "#17" };
  const pkg = (over: Partial<Pkg> = {}): Pkg => ({
    name: "@restact/core",
    version: "0.0.0",
    private: true,
    ...over,
  });
  // One problem, which gives the reason, the entries that remain and what to do.
  const refused = (out: string[], reason: string) => {
    assert.equal(out.length, 1, out.join("\n"));
    const message = out[0] as string;
    for (const part of [reason, "A/1", "A/2", "move the pin (#761)", "remove the entries"]) {
      assert.ok(message.includes(part), `${part} not in: ${message}`);
    }
    assert.ok(!message.includes("B/1"), message);
  };
  const entries = [listed, other, skipped];

  test("passes while the pin stands and every package is private at 0.0.0", () => {
    assert.deepEqual(pinGuard(entries, PIN, [pkg()]), []);
  });

  test("fails when the pin moves while an entry remains", () => {
    refused(pinGuard(entries, "v0.1.0-rc.2", [pkg()]), "v0.1.0-rc.2");
  });

  test("fails when a version is set while an entry remains", () => {
    const packages = [pkg(), pkg({ name: "@restact/hono", version: "0.1.0" })];
    refused(pinGuard(entries, PIN, packages), "@restact/hono is at 0.1.0");
  });

  test("fails when a package is no longer private while an entry remains", () => {
    const open = pkg({ name: "@restact/hono" });
    delete open.private;
    refused(pinGuard(entries, PIN, [pkg(), open]), "@restact/hono is not private");
    refused(pinGuard(entries, PIN, [pkg({ private: false })]), "@restact/core is not private");
  });

  test("names each reason", () => {
    const out = pinGuard(entries, "v0.1.0", [pkg({ version: "0.1.0", private: false })]);
    assert.equal(out.length, 3, out.join("\n"));
  });

  test("passes with no such entry left, whatever the pin and the packages", () => {
    const released = [pkg({ version: "0.1.0", private: false })];
    assert.deepEqual(pinGuard([other], "v0.1.0", released), []);
  });
});
