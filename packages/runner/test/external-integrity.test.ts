// X1c (ADR 0042 R10): gen/integrity.js carries integrityDigest, a SHA-256 over an injective canonical text of its other
// exports, and gen/version.js carries runnerVersion. The child recomputes the digest at load and refuses a stale one
// before it writes a hello. digest.ts and gen/version.js are loaded inside each test, so a missing export fails that
// test and not the file.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import * as gen from "../gen/integrity.js";
import { decodeFromChild } from "../src/process/frames.ts";
import { PKG } from "./helpers.ts";

const NAMES = [
  "component",
  "glue",
  "jco",
  "default",
  "wasmCompiler",
  "wasmRunner",
  "wasmCompilerGlue",
  "wasmRunnerGlue",
  "jspiRunner",
  "jspiRunnerGlue",
  "wasmRunnerJspi",
  "wasmRunnerJspiGlue",
  "pin",
  "generator",
  "jsChild",
  "wrChild",
  "ccChild",
  "childBuild",
];
// A variable specifier: gen/version.js does not exist until the generator writes it.
const VERSION_JS = "../gen/version.js";
const digest = () => import("../src/workerd/digest.ts") as Promise<Record<string, any>>;
const base = (): Record<string, unknown> => ({ ...gen });

test("X1c.01 gen.integrityDigest is the recomputed digest of the other exports", async () => {
  const { integrityDigestOf } = await digest();
  const d = (gen as Record<string, unknown>).integrityDigest;
  assert.match(String(d), /^[0-9a-f]{64}$/);
  assert.equal(await integrityDigestOf?.(gen), d);
});

test("X1c.02 values that concatenate to the same bytes give different texts and digests", async () => {
  const { integrityText, integrityDigestOf } = await digest();
  const pairs: [Record<string, unknown>, Record<string, unknown>][] = [
    [
      { ...base(), glue: "ab", jco: "c" },
      { ...base(), glue: "a", jco: "bc" },
    ],
    [
      { ...base(), default: { a: "bc" } },
      { ...base(), default: { ab: "c" } },
    ],
    [
      { ...base(), glue: "x" },
      { ...base(), glue: { x: "" } },
    ],
  ];
  for (const [a, b] of pairs) {
    assert.notEqual(integrityText(a), integrityText(b));
    assert.notEqual(await integrityDigestOf(a), await integrityDigestOf(b));
  }
});

test("X1c.03 a map's key order does not change the text", async () => {
  const { integrityText } = await digest();
  const map = { a: "1", b: "2", c: "3" };
  const rev = { c: "3", b: "2", a: "1" };
  assert.equal(
    integrityText({ ...base(), default: map }),
    integrityText({ ...base(), default: rev }),
  );
});

test("X1c.04 integrityDigest itself is left out of the text", async () => {
  const { integrityText } = await digest();
  assert.equal(integrityText({ ...base(), integrityDigest: "z" }), integrityText(base()));
});

test("X1c.05 an extra, a missing and a wrong-shaped export each throw a TypeError naming it", async () => {
  const { integrityText } = await digest();
  const missing = base();
  delete missing.pin;
  const cases: [Record<string, unknown>, string][] = [
    [{ ...base(), x: "1" }, "x"],
    [missing, "pin"],
    [{ ...base(), jco: 1 }, "jco"],
  ];
  for (const [ns, name] of cases) {
    assert.throws(
      () => integrityText(ns),
      (e: unknown) => e instanceof TypeError && e.message.includes(name),
      name,
    );
  }
});

test("X1c.06 INTEGRITY_EXPORTS is the 18 names in order and matches the generated module", async () => {
  const { INTEGRITY_EXPORTS } = await digest();
  assert.deepEqual(INTEGRITY_EXPORTS, NAMES);
  assert.deepEqual(
    Object.keys(gen)
      .filter((k) => k !== "integrityDigest")
      .sort(),
    [...NAMES].sort(),
  );
});

test("X1c.07 the text opens with the versioned domain tag", async () => {
  const { integrityText } = await digest();
  assert.ok(integrityText(base()).startsWith('["restact-js/integrity-digest/v1",'));
});

// ---- the child --------------------------------------------------------------------------------------------------

// Everything the child loads is under src/ plus gen/integrity.js, so a copy of both is a package the test may alter.
function childCopy(t: TestContext, tamper: boolean | "malformed"): string {
  const root = mkdtempSync(join(tmpdir(), "x1c-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(PKG, "src"), join(root, "src"), { recursive: true });
  cpSync(join(PKG, "package.json"), join(root, "package.json"));
  const integrity = readFileSync(join(PKG, "gen", "integrity.js"), "utf8");
  // A changed component hash with an untouched integrityDigest is a gen/ edited after it was generated.
  const edited =
    tamper === "malformed"
      ? integrity.replace(/^export const jco = .*$/m, "export const jco = 1;")
      : tamper
        ? integrity.replace(
            /^(export const component = ")(.)/m,
            (_m, a: string, c: string) => a + (c === "0" ? "1" : "0"),
          )
        : integrity;
  if (tamper) assert.notEqual(edited, integrity, "the copy was altered");
  cpSync(join(PKG, "gen"), join(root, "gen"), {
    recursive: true,
    filter: (s) => !s.endsWith("integrity.js"),
  });
  writeFileSync(join(root, "gen", "integrity.js"), edited);
  return root;
}

// The first frame the child writes: 4-byte length, type, 4-byte id, body (the length counts all after itself).
function firstFrame(t: TestContext, root: string): Promise<Uint8Array> {
  const child = spawn(
    process.execPath,
    [
      join(root, "src/node/process/child.ts"),
      `--restact-id=${"0123456789abcdef".repeat(2)}`,
      "--restact-fds=",
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const stop = () => child.kill("SIGKILL");
  t.after(stop);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error("the child wrote no frame within 10 s"));
    }, 10_000);
    let buf = Buffer.alloc(0);
    child.stdout.on("data", (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
        clearTimeout(timer);
        stop();
        resolve(new Uint8Array(buf.subarray(0, 4 + buf.readUInt32LE(0))));
      }
    });
    child.on("exit", () => {
      clearTimeout(timer);
      reject(new Error("the child exited before it wrote a frame"));
    });
  });
}

test("X1c.08 the child refuses a stale digest with a start-error before any hello", async (t) => {
  const frame = await firstFrame(t, childCopy(t, true));
  assert.deepEqual([...frame], [0x06, 0, 0, 0, 0x02, 0, 0, 0, 0, 0x00], "start-error integrity");
  const d = decodeFromChild({ type: frame[4] as number, id: 0, body: frame.slice(9) });
  assert.deepEqual(d, { k: "start-error", reason: "integrity" });
});

test("X1c.08b a malformed gen/ also gets the start-error frame", async (t) => {
  const frame = await firstFrame(t, childCopy(t, "malformed"));
  assert.deepEqual([...frame], [0x06, 0, 0, 0, 0x02, 0, 0, 0, 0, 0x00], "start-error integrity");
});

test("X1c.09 an unaltered child's hello carries gen.integrityDigest", async (t) => {
  const frame = await firstFrame(t, childCopy(t, false));
  const d = decodeFromChild({ type: frame[4] as number, id: 0, body: frame.slice(9) });
  assert.equal(d.k, "hello");
  assert.equal(
    (d as { integrity?: string }).integrity,
    (gen as Record<string, unknown>).integrityDigest,
  );
});

test("X1c.10 runnerVersion is package.json's version", async () => {
  const { runnerVersion } = (await import(VERSION_JS)) as { runnerVersion: string };
  const v = (JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { version: string })
    .version;
  assert.equal(runnerVersion, v);
});

// ---- the child's synchronous digest (ADR 0042 R10, RLIMIT_NPROC) ------------------------------------------------

// crypto.subtle starts libuv's thread pool, and RLIMIT_NPROC counts threads, so the Node child hashes with node:crypto.
const INTEGRITY_SYNC = "../src/node/process/integrity.ts";
const syncDigest = () => import(INTEGRITY_SYNC) as Promise<Record<string, any>>;

test("X1c.14 integrityDigestSync equals integrityDigestOf for gen/ and for crafted tables", async () => {
  const { integrityDigestOf } = await digest();
  const { integrityDigestSync } = await syncDigest();
  const tables: Record<string, unknown>[] = [
    { ...gen },
    { ...base(), glue: "ab", jco: "c" },
    { ...base(), glue: "a", jco: "bc" },
    { ...base(), default: { a: "bc" } },
    { ...base(), default: { ab: "c" } },
    { ...base(), glue: "x" },
    { ...base(), glue: { x: "" } },
  ];
  for (const ns of tables) assert.equal(integrityDigestSync(ns), await integrityDigestOf(ns));
  assert.equal(integrityDigestSync(gen), (gen as Record<string, unknown>).integrityDigest);
});

test("X1c.15 integrityDigestSync is synchronous and rejects a malformed table by throwing", async () => {
  const { integrityDigestSync } = await syncDigest();
  const d = integrityDigestSync(gen);
  assert.equal(typeof d, "string");
  assert.match(d, /^[0-9a-f]{64}$/);
  assert.throws(() => integrityDigestSync({ ...base(), jco: 1 }), TypeError);
});

test("X1c.16 the start-path digest check starts no thread", {
  skip: process.platform !== "linux" && "reads /proc/self/task",
}, async () => {
  const script = join(PKG, "test/fixtures/integrity-threads.mjs");
  const out = await new Promise<string>((resolve, reject) => {
    execFile(process.execPath, [script], { timeout: 20_000 }, (err, stdout, stderr) =>
      err ? reject(new Error(`script failed: ${stderr}`)) : resolve(stdout),
    );
  });
  const r = JSON.parse(out) as { before: number; after: number; matches: boolean };
  assert.equal(r.matches, true);
  assert.equal(r.after, r.before, "thread count unchanged by the digest");
});
