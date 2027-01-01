// CONTRACT, one failure to build the runner does not poison later calls (see contract.ts): the failing
// call resolves `unavailable` (minted), it never rejects, and later calls succeed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RunnerIntegrityError } from "../src/load.ts";
import type { CreateRunner } from "./contract.ts";
import { ensureGen, fileUrl } from "./helpers.ts";
import { bytes, fail, ok, text, verb } from "./invoke-helpers.ts";

const D = 30_000;
const create = async () =>
  ((await import("../src/index.ts")) as unknown as { createRunner: CreateRunner }).createRunner;
const read = (n: string) => new Uint8Array(readFileSync(join(ensureGen(), n)));

test("a bytes source that rejects once fails that call as unavailable, and later calls succeed", async () => {
  let calls = 0;
  const r = (await create())({
    wasm: {
      bytes: async (n) => {
        if (calls++ === 0) throw new Error("network blip");
        return read(n);
      },
    },
  });
  const e = fail(await r.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }));
  assert.equal(e.code, "unavailable");
  assert.equal(e.minted, true);
  assert.ok(calls > 0, "the rejecting source must have been used");
  assert.equal(text(ok(await r.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }))), "up");
  assert.equal(text(ok(await r.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }))), "up");
});

// Making an instance reads a core module by name; a modules map that throws once makes one spare fail.
test("a spare instance that fails to build costs at most one call, as unavailable", async () => {
  const gen = ensureGen();
  const names = Object.keys(
    ((await import(fileUrl(gen, "integrity.js"))) as { default: Record<string, string> }).default,
  );
  const real = Object.fromEntries(
    await Promise.all(names.map(async (n) => [n, await WebAssembly.compile(read(n))])),
  ) as Record<string, WebAssembly.Module>;
  let armed = false;
  let thrown = 0;
  const modules = new Proxy(real, {
    get(t, k) {
      if (armed && typeof k === "string" && k in t) {
        armed = false;
        thrown++;
        throw new Error("transient instantiate failure");
      }
      return t[k as string];
    },
  });
  const r = (await create())({ wasm: { modules }, asyncImports: false });
  ok(await r.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }));
  await new Promise((res) => setTimeout(res, 1000)); // let the first spare finish building
  armed = true;
  const outcomes = [];
  for (let i = 0; i < 4; i++) {
    outcomes.push(await r.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }));
  }
  assert.equal(thrown, 1, "the injected failure must have fired once");
  const failures = outcomes.filter((o) => !o.ok);
  assert.ok(failures.length <= 1, "one failed build must not poison later calls");
  for (const o of failures) assert.equal(fail(o).code, "unavailable");
  assert.equal(outcomes.at(-1)?.ok, true);
});

// Only the cause's class goes in the message, never its text, so a source cannot inject into the response.
test("an unavailable build failure names the cause's class", async () => {
  const r = (await create())({
    wasm: {
      bytes: async () => {
        throw new TypeError("secret-source-detail");
      },
    },
  });
  const e = fail(await r.invoke(verb("return 1"), bytes(""), { deadlineMs: D }));
  assert.equal(e.code, "unavailable");
  assert.match(e.message, /TypeError/);
  assert.doesNotMatch(e.message, /secret-source-detail/);
});

// Tampered bytes never get better on retry: host-error (permanent), not unavailable (503, retry).
test("a tampered source is host-error naming RunnerIntegrityError, not unavailable", async () => {
  assert.equal(typeof RunnerIntegrityError, "function");
  let served = 0;
  const r = (await create())({
    wasm: {
      bytes: async (n) => {
        served++;
        const b = read(n);
        b[b.length - 1] = (b[b.length - 1] ?? 0) ^ 0xff;
        return b;
      },
    },
  });
  const e = fail(await r.invoke(verb("return 1"), bytes(""), { deadlineMs: D }));
  assert.ok(served > 0, "the tampering source must have been used");
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
  assert.match(e.message, /RunnerIntegrityError/);
});
