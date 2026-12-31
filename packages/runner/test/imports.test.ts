// CONTRACT, import wiring and host.log.
// Imports come in `invoke(..., {imports})` keyed by interface (compose, event, host, llm, identity,
// object) then function (jco camelCase); see contract.ts. Calls are synchronous in process and get
// the WIT arguments (property-values as {tag:'text'|'json', val}); the result reaches the guest.
// Unsupplied functions:
//  - with a result type in the WIT (compose.invoke, invokeLimited, event.publish, llm.complete, object.set, setAt,
//    setAtIf, updateAt, updateAtIf, remove, removeAt, delete, deleteAt, removeBytes, removeBytesAt, request.query, queryAll): the guest gets
//    err(unsupported-feature), which it can catch;
//  - without one (host.log aside, identity.*, host.apiRoot, object.path/get/getAt/getBytes/getBytesAt/query/querySelect/shape/
//    shapeAt): nothing can carry an err, so the invocation aborts with unsupported-feature
//    (minted) even if the verb tries to catch it, and the next invocation is unaffected.
// host.log is the runner's own: entries reach onLog as {stream:'log', level, line, truncated}, `line`
// being JSON.stringify(message), with DEL, C1 and U+2028/U+2029 also \u-escaped, cut to at most 4096
// UTF-8 bytes on a code-point boundary (never inside an escape). host.log and runner stderr share 64
// lines per invocation; the stderr half of that budget is NOT exercised through invoke, since no verb
// can write stderr.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogEntry } from "./contract.ts";
import { bytes, fail, makeRunner, ok, text, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const D = 30_000;

test("a supplied import is called with the WIT arguments and its result reaches the guest", async () => {
  const calls: unknown[][] = [];
  const r = await makeRunner();
  const src = verb(`
    var out = compose('child', 'in');
    obj.set('k', 'v');
    obj.set('j', {a: 1});
    obj.setAt('/p', 'n', 'w');
    return [out, caller.subject(), obj.get('k')].join('|');`);
  const o = await r.invoke(src, bytes(""), {
    deadlineMs: D,
    imports: {
      compose: {
        invoke: (v, input) => {
          calls.push(["compose", v, text(input)]);
          return bytes("OUT");
        },
      },
      identity: { subject: () => "alice" },
      object: {
        get: (name) => ({ tag: "text", val: `v-${name}` }),
        set: (...a) => void calls.push(["set", ...a]),
        setAt: (...a) => void calls.push(["setAt", ...a]),
      },
    },
  });
  assert.equal(text(ok(o)), "OUT|alice|v-k");
  assert.deepEqual(calls, [
    ["compose", "child", "in"],
    ["set", "k", { tag: "text", val: "v" }],
    ["set", "j", { tag: "json", val: '{"a":1}' }],
    ["setAt", "/p", "n", { tag: "text", val: "w" }],
  ]);
});

for (const [name, call] of [
  ["compose.invoke", "compose('v', '')"],
  ["compose.invokeLimited", "composeLimited('v', '', {fuel: 5, wallMs: 100})"],
  ["event.publish", "publish('t', 'n', 'd')"],
  ["llm.complete", "llm.complete({connector: 'c', messages: [{role: 'user', content: 'hi'}]})"],
  ["object.set", "obj.set('k', 'v')"],
  ["object.setAt", "obj.setAt('/p', 'k', 'v')"],
  ["object.setAtIf", "obj.setAtIf('/p', 'k', 'v', null)"],
  ["object.updateAt", "obj.updateAt('/p', 'k', 'v')"],
  ["object.updateAtIf", "obj.updateAtIf('/p', 'k', 'v', null)"],
  ["object.remove", "obj.remove('k')"],
  ["object.removeAt", "obj.removeAt('/p', 'k')"],
  ["object.delete", "obj.delete()"],
  ["object.deleteAt", "obj.deleteAt('/p')"],
  ["object.removeBytes", "obj.removeBytes()"],
  ["object.removeBytesAt", "obj.removeBytesAt('/p')"],
  ["request.query", "request.query('q')"],
  ["request.queryAll", "request.queryAll('q')"],
] as const) {
  test(`unsupplied ${name} (has a result type): the guest gets a catchable unsupported-feature`, async () => {
    const r = await makeRunner();
    const src = verb(
      `try { ${call} } catch (e) { return String(e.message).indexOf('unsupported-feature') >= 0 ? 'refused' : e.message } return 'ran'`,
    );
    assert.equal(text(ok(await r.invoke(src, bytes(""), { deadlineMs: D }))), "refused");
  });
}

// No result type, so the refusal cannot reach the guest; the invocation ends. One per WIT function.
for (const [name, call] of [
  ["identity.subject", "caller.subject()"],
  ["identity.isAnonymous", "caller.isAnonymous()"],
  ["identity.roles", "caller.roles()"],
  ["identity.scopes", "caller.scopes()"],
  ["identity.groups", "caller.groups()"],
  ["identity.claim", "caller.claim('c')"],
  ["identity.invoker", "caller.invoker()"],
  ["identity.actor", "caller.actor()"],
  ["host.apiRoot", "apiRoot()"],
  ["object.path", "obj.path()"],
  ["object.get", "obj.get('k')"],
  ["object.getAt", "obj.getAt('/p', 'k')"],
  ["object.getBytes", "obj.getBytes()"],
  ["object.getBytesAt", "obj.getBytesAt('/p')"],
  ["object.query", "obj.query({})"],
  ["object.querySelect", "obj.querySelect({properties: []})"],
  ["object.shape", "obj.shape()"],
  ["object.shapeAt", "obj.shapeAt('/p')"],
] as const) {
  test(`unsupplied ${name} (no result type) aborts the invocation; the next invoke works`, async () => {
    const r = await makeRunner();
    // The verb's catch must not be able to swallow the abort.
    const src = verb(`try { ${call} } catch (e) { return 'swallowed' } return 'ran'`);
    const e = fail(await r.invoke(src, bytes(""), { deadlineMs: D }));
    assert.equal(e.code, "unsupported-feature");
    assert.equal(e.minted, true);
    assert.equal(text(ok(await r.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }))), "up");
  });
}

test("a supplied no-result import that throws a plain Error aborts with host-error (minted)", async () => {
  const r = await makeRunner();
  const e = fail(
    await r.invoke(verb("try { caller.subject() } catch (e) { return 'swallowed' }"), bytes(""), {
      deadlineMs: D,
      imports: {
        identity: {
          subject: () => {
            throw new Error("embedder bug");
          },
        },
      },
    }),
  );
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
});

// #939: host holds the runner's own log beside a supplied apiRoot, so neither may displace the other.
for (const [name, make] of [
  ["in process", makeRunner],
  ["on the pool", makePool],
] as const) {
  test(`${name}, a supplied host.apiRoot answers, and a supplied host.log is never called`, async () => {
    const seen: LogEntry[] = [];
    let forged = 0;
    const r = await make({ onLog: (e: LogEntry) => seen.push(e) });
    try {
      const host = { apiRoot: () => "/pub/act", log: () => void forged++ };
      const o = await r.invoke(verb("log('mine'); return apiRoot()"), bytes(""), {
        deadlineMs: D,
        imports: { host } as never,
      });
      assert.equal(text(ok(o)), "/pub/act");
      assert.equal(forged, 0, "the supplied log was called");
      assert.deepEqual(
        seen.filter((e) => e.stream === "log").map((e) => e.line),
        ['"mine"'],
      );
    } finally {
      await r.close();
    }
  });

  test(`${name}, a host.apiRoot that answers no string is host-error, and the verb cannot catch it`, async () => {
    const r = await make();
    try {
      for (const v of [42, undefined, { path: "/act" }]) {
        const e = fail(
          await r.invoke(
            verb("try { return apiRoot() } catch (e) { return 'swallowed' }"),
            bytes(""),
            { deadlineMs: D, imports: { host: { apiRoot: () => v } } as never },
          ),
        );
        assert.equal(e.code, "host-error", String(v));
        assert.equal(e.minted, true);
      }
    } finally {
      await r.close();
    }
  });
}

test("host.log reaches onLog JSON-escaped", async () => {
  const seen: LogEntry[] = [];
  const r = await makeRunner({ onLog: (e) => seen.push(e) });
  ok(await r.invoke(verb(`log('say "hi"\\n'); console.log('two')`), bytes(""), { deadlineMs: D }));
  const logs = seen.filter((e) => e.stream === "log");
  assert.equal(logs.length, 2, "onLog must receive the host.log entries");
  assert.deepEqual(logs[0], {
    stream: "log",
    level: "info",
    line: JSON.stringify('say "hi"\n'),
    truncated: false,
  });
  assert.equal(logs[1]?.line, '"two"');
});

test("host.log lines are capped at 4096 bytes on a character boundary, never inside an escape", async () => {
  const seen: LogEntry[] = [];
  const r = await makeRunner({ onLog: (e) => seen.push(e) });
  // 3-byte characters, then a quote-heavy line whose escapes are 2 bytes each.
  ok(
    await r.invoke(verb(`log('€'.repeat(5000)); log('"'.repeat(5000))`), bytes(""), {
      deadlineMs: D,
    }),
  );
  const logs = seen.filter((e) => e.stream === "log");
  assert.equal(logs.length, 2);
  for (const e of logs) {
    assert.equal(e.truncated, true);
    assert.ok(new TextEncoder().encode(e.line).length <= 4096);
    assert.doesNotThrow(
      () => JSON.parse(e.line),
      "a cut inside an escape or a char breaks the JSON",
    );
    assert.ok(!e.line.includes("�"));
  }
  assert.equal(JSON.parse(logs[0]?.line ?? "")[0], "€");
});

test("host.log and stderr share a 64-line budget per invocation, and a new invocation restarts it", async () => {
  const seen: LogEntry[] = [];
  const r = await makeRunner({ onLog: (e) => seen.push(e) });
  const spam = verb("for (var i = 0; i < 100; i++) log('l' + i)");
  ok(await r.invoke(spam, bytes(""), { deadlineMs: D }));
  assert.equal(seen.length, 64);
  assert.equal(seen[63]?.line, '"l63"');
  ok(await r.invoke(spam, bytes(""), { deadlineMs: D }));
  assert.equal(seen.length, 128);
});

test("host.log escapes DEL, C1 controls and U+2028/U+2029", async () => {
  const seen: LogEntry[] = [];
  const r = await makeRunner({ onLog: (e) => seen.push(e) });
  ok(await r.invoke(verb(`log('\\u007f\\u009b\\u2028\\u2029')`), bytes(""), { deadlineMs: D }));
  const logs = seen.filter((e) => e.stream === "log");
  assert.equal(logs[0]?.line, '"\\u007f\\u009b\\u2028\\u2029"');
});

test("host.log escapes Unicode format characters, an astral one as a surrogate pair", async () => {
  const seen: LogEntry[] = [];
  const r = await makeRunner({ onLog: (e) => seen.push(e) });
  ok(await r.invoke(verb(`log('\\u200b\\u202e\\u{e0001}')`), bytes(""), { deadlineMs: D }));
  const logs = seen.filter((e) => e.stream === "log");
  assert.equal(logs[0]?.line, '"\\u200b\\u202e\\udb40\\udc01"');
});
