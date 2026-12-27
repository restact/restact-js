// The executor server's open-file arithmetic (ADR 0042 slice X4b Task 2). Pure: limits are injected text, so no
// descriptor is ever opened or exhausted.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkOpenFiles, neededFiles, softOpenFiles } from "../src/node/external/open-files.ts";

// /proc/self/limits as the kernel lays it out, with the given soft column.
const limits = (soft: string): string =>
  "Limit                     Soft Limit           Hard Limit           Units     \n" +
  "Max processes             127000               127000               processes \n" +
  "Max open files            " +
  soft.padEnd(21) +
  "524288               files     \n" +
  "Max locked memory         8388608              8388608              bytes     \n";

const NEED = { acceptCap: 274, maxProcesses: 9 };

describe("X4b2.01 softOpenFiles", () => {
  test("the soft column, not the hard one", () => {
    assert.equal(softOpenFiles(limits("1024")), 1024);
  });
  test("unlimited", () => {
    assert.equal(softOpenFiles(limits("unlimited")), "unlimited");
  });
  const line = "Max open files            1024                 524288               files     \n";
  const bad: [string, string][] = [
    ["the line absent", limits("1024").replace(/Max open files.*\n/, "")],
    ["the line doubled", limits("1024") + line],
    ["-1", limits("-1")],
    ["0x400", limits("0x400")],
    ["1024x", limits("1024x")],
    ["an empty value", "Max open files            \n"],
    ["the empty text", ""],
  ];
  for (const [name, text] of bad) {
    test(name + " is undefined", () => {
      assert.equal(softOpenFiles(text), undefined);
    });
  }
});

describe("X4b2.02 neededFiles", () => {
  test("accept cap, four for each child and the server's own", () => {
    assert.equal(neededFiles(NEED), 374);
  });
});

describe("X4b2.03 checkOpenFiles", () => {
  test("a limit of the need, and unlimited, pass", () => {
    assert.equal(checkOpenFiles(limits("374"), NEED), undefined);
    assert.equal(checkOpenFiles(limits("unlimited"), NEED), undefined);
  });
  test("one below the need refuses with its arithmetic", () => {
    const r = checkOpenFiles(limits("373"), NEED);
    assert.equal(r?.code, "open-files");
    assert.deepEqual(r?.values, { soft: 373, need: 374, acceptCap: 274, children: 36, own: 64 });
  });
  const unreadable: [string, string | undefined][] = [
    ["an absent text", undefined],
    ["a value that is not a limit", limits("-1")],
  ];
  for (const [name, text] of unreadable) {
    test(name + " refuses: a limit that cannot be read is not a pass", () => {
      const r = checkOpenFiles(text, NEED);
      assert.equal(r?.code, "open-files");
      assert.deepEqual(r?.values, { why: "unreadable" });
    });
  }
});
