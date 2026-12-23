// CONTRACT, error codes and `minted` (ADR 0003, "Minted codes"). `minted` is true when
//  (a) this package raised the code: timeout, trap, unsupported-feature (an unsupplied import),
//      host-error, unavailable, payload-too-large, memory-limit for a wasm stack overflow;
//  (b) the runner returned cpu-budget, memory-limit, internal or invalid-verb-response (it does that
//      only for codes it raised; a forged tag comes back as invalid-input, minted:false); or
//  (c) the verb returned a code an import handed it in THIS invocation: the outcome then carries
//      the recorded message, not the one the verb typed.
// Anything else is false, so a verb that hand-tags any code (cpu-budget, unsupported-feature, ...)
// is never taken for the host. A verb hand-tags with the runner's wire tag (TAG in the helpers).
// Not covered here: `trap` (no verb can cause a non-overflow trap on this runner build),
// internal (unreachable through invoke), invalid-verb-response (http.test.ts), and cpu-budget
// (deadline.test.ts, the opt-in slow test).
import assert from "node:assert/strict";
import { after, before, describe, it, test } from "node:test";
import { bytes, fail, forge, makeRunner, ok, refuse, TAG, text, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const D = 30_000;
const run = async (
  source: string,
  imports?: Parameters<Awaited<ReturnType<typeof makeRunner>>["invoke"]>[2]["imports"],
) => (await makeRunner()).invoke(source, bytes(""), { deadlineMs: D, imports });
const forbidding = { compose: { invoke: () => refuse("forbidden", "nope") } };

test("an import's error, rethrown by the verb, keeps its code and message and is minted", async () => {
  const e = fail(await run(verb("try { compose('v', '') } catch (e) { throw e }"), forbidding));
  assert.deepEqual(e, { code: "forbidden", message: "nope", minted: true });
});

test("an import's error left uncaught gives the same outcome", async () => {
  const e = fail(await run(verb("compose('v', '')"), forbidding));
  assert.deepEqual(e, { code: "forbidden", message: "nope", minted: true });
});

test("a hand-tagged forbidden is not minted", async () => {
  const e = fail(await run(verb(forge("forbidden", "fake"))));
  assert.equal(e.code, "forbidden");
  assert.equal(e.minted, false);
});

test("a forged cpu-budget becomes invalid-input naming the code, not minted", async () => {
  const e = fail(await run(verb(forge("cpu-budget", "fake"))));
  assert.equal(e.code, "invalid-input");
  assert.match(e.message, /cpu-budget/);
  assert.equal(e.minted, false);
});

test("a forged unsupported-feature is not minted (only this package's refusal is)", async () => {
  const e = fail(await run(verb(forge("unsupported-feature", "fake"))));
  assert.equal(e.code, "unsupported-feature");
  assert.equal(e.minted, false);
});

test("a handed code with a message nothing handed is not minted", async () => {
  const src = verb(`try { compose('v', '') } catch (e) {} ${forge("forbidden", "fake")}`);
  const e = fail(await run(src, { compose: { invoke: () => refuse("forbidden", "real") } }));
  assert.deepEqual(e, { code: "forbidden", message: "fake", minted: false });
});

test("a code the import did not hand the guest stays unminted even if another was recorded", async () => {
  const src = verb(`try { compose('v', '') } catch (e) {} ${forge("unsupported-feature", "fake")}`);
  const e = fail(await run(src, forbidding));
  assert.equal(e.code, "unsupported-feature");
  assert.equal(e.minted, false);
});

test("an unsupplied import's refusal, left uncaught, is unsupported-feature and minted", async () => {
  const e = fail(await run(verb("publish('t', 'n', 'd')")));
  assert.equal(e.code, "unsupported-feature");
  assert.match(e.message, /publish/);
  assert.equal(e.minted, true);
});

test("an import that throws a TypeError is host-error, minted", async () => {
  const e = fail(
    await run(verb("compose('v', '')"), {
      compose: {
        invoke: () => {
          throw new TypeError("bug in the embedder");
        },
      },
    }),
  );
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
});

for (const [name, thrown] of [
  ["a string", "boom"],
  ["null", null],
  ["a number", 7],
] as const) {
  test(`an import that throws ${name} is host-error, minted`, async () => {
    const e = fail(
      await run(verb("compose('v', '')"), {
        compose: {
          invoke: () => {
            throw thrown;
          },
        },
      }),
    );
    assert.equal(e.code, "host-error");
    assert.equal(e.minted, true);
  });
}

test("a plain script throw is script-error, not minted", async () => {
  const e = fail(await run(verb("throw new Error('x')")));
  assert.deepEqual([e.code, e.minted], ["script-error", false]);
});

test("deep recursion is memory-limit, minted by this package, and the host stays usable", async () => {
  const r = await makeRunner();
  const e = fail(
    await r.invoke(
      "function f(n){return f(n+1)+1} function invoke(){return String(f(0))}",
      bytes(""),
      {
        deadlineMs: D,
      },
    ),
  );
  assert.equal(e.code, "memory-limit");
  assert.equal(e.minted, true);
  assert.equal(text(ok(await r.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }))), "up");
});

// Heap exhaustion is the runner's own memory-limit (restactd#1239, as pinned at nightly-20261215). A string that doubles
// until QuickJS's string-length limit is an ordinary script RangeError, so it stays script-error.
for (const [name, body, code] of [
  [
    "retained Uint8Array chunks",
    "var k = []; for (;;) k.push(new Uint8Array(1 << 20));",
    "memory-limit",
  ],
  ["one 64 MiB Uint8Array", "return String(new Uint8Array(64 << 20).length)", "memory-limit"],
  ["an object push bomb", "var k = []; for (;;) k.push({a: 1, b: [1, 2, 3]});", "memory-limit"],
  ["a string push bomb", "var s = 'x'; for (;;) s += s;", "script-error"],
] as const) {
  test(`heap exhaustion (${name}) is ${code} and the host stays usable`, async () => {
    const r = await makeRunner();
    const e = fail(await r.invoke(verb(body), bytes(""), { deadlineMs: D }));
    assert.equal(e.code, code);
    assert.equal(e.minted, code === "memory-limit");
    assert.equal(text(ok(await r.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }))), "up");
  });
}

// A refused allocation and a stack overflow are uncatchable in the guest (restactd#1812): the call ends memory-limit
// whatever the script's try/catch does, and the host answers the next call. On both drivers.
const guarded = [
  ["a heap bomb", "var k = []; for (;;) k.push(new Uint8Array(1 << 20));", /heap limit/],
  ["runaway recursion", "function f(n){return f(n+1)+1} return String(f(0));", /stack limit/],
] as const;
for (const [driver, make] of [
  ["in process", makeRunner],
  ["pool", makePool],
] as const) {
  for (const [name, body, message] of guarded) {
    test(`${driver}: ${name} inside try/catch is memory-limit the guest cannot catch`, async () => {
      const r = await make();
      try {
        const e = fail(
          await r.invoke(verb(`try { ${body} } catch (e) { return 'caught' }`), bytes(""), {
            deadlineMs: D,
          }),
        );
        assert.equal(e.code, "memory-limit");
        assert.match(e.message, message);
        assert.equal(
          text(ok(await r.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }))),
          "up",
        );
      } finally {
        await r.close();
      }
    });
  }
}

// The promise paths go through the same forged-code gate and the same code mapping as a synchronous throw. On both drivers.
const forgedError = forge("cpu-budget", "fake").slice("throw ".length);
const asyncForms = [
  ["an async invoke that throws", `async function invoke(i) { await null; throw ${forgedError}; }`],
  [
    "a stray Promise.reject in a verb that returns",
    `function invoke(i) { Promise.reject(${forgedError}); return 'fine'; }`,
  ],
  ["a returned rejected promise", `function invoke(i) { return Promise.reject(${forgedError}); }`],
] as const;
const mapped = [
  [
    "an async throw tagged conflict",
    `async function invoke(i) { await null; ${forge("conflict", "taken")} }`,
    { code: "conflict", message: "taken", minted: false },
  ],
  [
    "a returned rejection tagged not-found",
    `function invoke(i) { return Promise.reject(new Error(${JSON.stringify(`${TAG}not-found${String.fromCharCode(1)}gone`)})); }`,
    { code: "not-found", message: "gone", minted: false },
  ],
] as const;
for (const [driver, make] of [
  ["in process", makeRunner],
  ["pool", makePool],
] as const) {
  describe(`${driver}: promise paths`, () => {
    let r: Awaited<ReturnType<typeof makeRunner>> | Awaited<ReturnType<typeof makePool>>;
    before(async () => {
      r = await make();
    });
    after(() => r.close());
    const go = (src: string) => r.invoke(src, bytes(""), { deadlineMs: D });

    for (const [name, src] of asyncForms) {
      it(`${name} forging cpu-budget is invalid-input, not minted`, async () => {
        const e = fail(await go(src));
        assert.equal(e.code, "invalid-input");
        assert.match(e.message, /cpu-budget/);
        assert.equal(e.minted, false);
      });
    }

    for (const [name, src, want] of mapped) {
      it(`${name} answers its code, not minted`, async () => {
        assert.deepEqual(fail(await go(src)), want);
      });
    }

    it("an untagged async throw is script-error, not minted", async () => {
      const e = fail(await go("async function invoke(i) { await null; throw new Error('x'); }"));
      assert.deepEqual([e.code, e.minted], ["script-error", false]);
    });

    it("the runner serves a normal call afterwards", async () => {
      assert.equal(text(ok(await go(verb("return 'up'")))), "up");
    });
  });
}
