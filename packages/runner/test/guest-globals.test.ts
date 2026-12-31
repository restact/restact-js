// The web-platform names the pinned runner gives a script beside the ECMAScript built-ins, and those it does not:
// docs/authoring-verbs.md ("The language") lists both, so a re-pin that changes them changes that page.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, makeRunner, ok, text, verb } from "./invoke-helpers.ts";

const D = 30_000;
const HAS = [
  "atob",
  "btoa",
  "console",
  "crypto",
  "DOMException",
  "InternalError",
  "navigator",
  "performance",
  "queueMicrotask",
  "reportError",
  "self",
  "structuredClone",
  "TextDecoder",
  "TextEncoder",
  "URL",
  "URLSearchParams",
];
const LACKS = ["AbortController", "Buffer", "fetch", "Intl", "process", "require", "setTimeout"];
const run = async (body: string) =>
  JSON.parse(text(ok(await (await makeRunner()).invoke(verb(body), bytes(""), { deadlineMs: D }))));

test("the script's web-platform globals are the documented ones", async () => {
  const names = JSON.stringify([...HAS, ...LACKS]);
  assert.deepEqual(
    await run(`return ${names}.filter((n) => typeof globalThis[n] !== "undefined");`),
    HAS,
  );
});

test("they work: text, URL, clone and random values, the last from the driver's WASI stub", async () => {
  assert.deepEqual(
    await run(`
      var u = new URL("../b?x=1&y=2", "https://h.test/a/c");
      var o = { d: new Date(0), m: new Map([[1, 2]]) };
      var c = structuredClone(o);
      var id = crypto.randomUUID();
      return [
        [...new TextEncoder().encode(String.fromCharCode(233))],
        new TextDecoder().decode(new Uint8Array([0xc3, 0xa9])).charCodeAt(0),
        u.href,
        u.searchParams.get("y"),
        c !== o && c.d.getTime() === 0 && c.m.get(1) === 2,
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) && id !== crypto.randomUUID(),
        typeof crypto.subtle,
      ];`),
    [[0xc3, 0xa9], 233, "https://h.test/b?x=1&y=2", "2", true, true, "undefined"],
  );
});

test("console writes at the method's level", async () => {
  const seen: { level?: string; line: string }[] = [];
  const r = await makeRunner({ onLog: (e) => void seen.push(e) });
  const src = verb("for (const m of ['log', 'info', 'debug', 'warn', 'error']) console[m](m, 1);");
  ok(await r.invoke(src, bytes(""), { deadlineMs: D }));
  assert.deepEqual(
    seen.map((e) => [e.level, JSON.parse(e.line)]),
    [
      ["info", "log 1"],
      ["info", "info 1"],
      ["debug", "debug 1"],
      ["warn", "warn 1"],
      ["error", "error 1"],
    ],
  );
});
