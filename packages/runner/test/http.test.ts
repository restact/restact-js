// ADR 0011 section 1, "Runner, after T0": the `request` and `response` imports and frame mode 0x03 against the real
// js_runner.wasm, on the in-process driver and on the Node pool (which must carry `http` to its worker).
// Facts the expectations rest on are in restactd examples/js-runner/src/lib.rs (run_mode, apply_handle_return).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Imports, Outcome, Runner } from "./contract.ts";
import { bytes, fail, forge, makeRunner, ok, refuse, text, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const D = 30_000;
type Call = (
  src: string,
  o?: { http?: boolean; imports?: Imports },
) => Promise<Outcome<Uint8Array>>;
type Made = { call: Call; close(): Promise<void>; httpFrames?: boolean };
const drivers: { name: string; make: () => Promise<Made> }[] = [
  {
    name: "in process",
    make: async () => {
      const r: Runner = await makeRunner();
      return {
        call: (src, o) => r.invoke(src, bytes("in"), { deadlineMs: D, ...o }),
        close: () => r.close(),
        httpFrames: r.httpFrames,
      };
    },
  },
  {
    name: "pool",
    make: async () => {
      const p = await makePool();
      return {
        call: (src, o) => p.invoke(src, bytes("in"), { deadlineMs: D, ...o }),
        close: () => p.close(),
        httpFrames: p.httpFrames,
      };
    },
  },
];

for (const d of drivers) {
  const run = async (body: (c: Call) => Promise<void>) => {
    const { call, close } = await d.make();
    try {
      await body(call);
    } finally {
      await close();
    }
  };
  const T = (name: string, f: (c: Call) => Promise<void>) =>
    test(`${d.name}: ${name}`, () => run(f));

  test(`${d.name}: the driver reports httpFrames`, async () => {
    const m = await d.make();
    assert.equal(m.httpFrames, true);
    await m.close();
  });

  T(
    "request.header and request.method reach their imports with the verb's arguments",
    async (call) => {
      const seen: unknown[][] = [];
      const o = await call(
        verb(
          "return request.method() + '|' + request.header('accept') + '|' + request.header('x-none')",
        ),
        {
          imports: {
            request: {
              method: () => {
                seen.push(["method"]);
                return "PUT";
              },
              header: (n) => {
                seen.push(["header", n]);
                return n === "accept" ? "text/html" : undefined;
              },
            },
          },
        },
      );
      assert.equal(text(ok(o)), "PUT|text/html|null");
      assert.deepEqual(seen, [["method"], ["header", "accept"], ["header", "x-none"]]);
    },
  );

  T(
    "response setters reach their imports with the verb's arguments, in plain mode too",
    async (call) => {
      const seen: unknown[][] = [];
      const o = await call(
        verb(
          "response.setStatus(201); response.setHeader('Location', '/x'); response.setContentType('text/plain'); return 'ok'",
        ),
        {
          imports: {
            response: {
              setStatus: (s) => void seen.push(["status", s]),
              setHeader: (n, v) => void seen.push(["header", n, v]),
              setContentType: (v) => void seen.push(["type", v]),
            },
          },
        },
      );
      assert.equal(text(ok(o)), "ok");
      assert.deepEqual(seen, [
        ["status", 201],
        ["header", "Location", "/x"],
        ["type", "text/plain"],
      ]);
    },
  );

  T("mode 0x03 applies handle's status, headers and body through the setters", async (call) => {
    const seen: unknown[][] = [];
    const o = await call(
      "function handle(i){ return { status: 201, headers: { Location: '/x', 'Content-Type': 'text/plain' }, body: 'ok:' + i }; }",
      {
        http: true,
        imports: {
          response: {
            setStatus: (s) => void seen.push(["status", s]),
            setHeader: (n, v) => void seen.push(["header", n, v]),
            setContentType: (v) => void seen.push(["type", v]),
          },
        },
      },
    );
    assert.equal(text(ok(o)), "ok:in");
    // Content-Type goes through its own setter, never setHeader (lib.rs apply_handle_return).
    assert.deepEqual(seen, [
      ["status", 201],
      ["header", "Location", "/x"],
      ["type", "text/plain"],
    ]);
  });

  T("mode 0x03 without handle runs invoke and applies nothing", async (call) => {
    const o = await call("function invoke(i){ return { status: 201 }; }", {
      http: true,
      imports: {
        response: {
          setStatus: () => {
            throw new Error("an invoke return must not be applied");
          },
        },
      },
    });
    assert.equal(text(ok(o)), '{"status":201}');
  });

  T("mode 0x01 with both handle and invoke runs invoke and never calls handle", async (call) => {
    // The handle would be refused in mode 0x03; reaching it would fail the call.
    const o = await call(
      "function handle(i){ return { statusCode: 1 }; } function invoke(i){ return 'invoke-ran'; }",
    );
    assert.equal(text(ok(o)), "invoke-ran");
  });

  T(
    "a handle returning {statusCode: 201} is the runner's own invalid-verb-response, minted",
    async (call) => {
      const e = fail(
        await call("function handle(i){ return { statusCode: 201 }; }", { http: true }),
      );
      assert.equal(e.code, "invalid-verb-response");
      assert.match(e.message, /statusCode/);
      assert.equal(e.minted, true);
    },
  );

  T("a verb forging invalid-verb-response is invalid-input and not minted", async (call) => {
    const e = fail(await call(verb(forge("invalid-verb-response", "fake")), { http: true }));
    assert.equal(e.code, "invalid-input");
    assert.match(e.message, /invalid-verb-response/);
    assert.equal(e.minted, false);
    // The same forgery after a real setter refusal must not borrow that refusal's mint either.
    const e2 = fail(
      await call(
        verb(
          `try { response.setStatus(299) } catch (e) {} ${forge("invalid-verb-response", "fake")}`,
        ),
        {
          imports: { response: { setStatus: () => refuse("invalid-verb-response", "real") } },
        },
      ),
    );
    assert.equal(e2.minted, false);
  });

  T(
    "a setter refusal the import handed the guest, left uncaught, keeps its code and is minted",
    async (call) => {
      const e = fail(
        await call(verb("response.setStatus(299)"), {
          imports: {
            response: {
              setStatus: () => refuse("invalid-verb-response", "status 299 is not allowed"),
            },
          },
        }),
      );
      assert.equal(e.code, "invalid-verb-response");
      assert.equal(e.minted, true);
    },
  );

  T("request.header refused by the import is a catchable error", async (call) => {
    const o = await call(
      verb(
        "try { request.header('authorization') } catch (e) { return String(e.message).indexOf('declare') >= 0 ? 'refused' : e.message } return 'ran'",
      ),
      {
        imports: {
          request: { header: () => refuse("invalid-input", "declare it in request_headers") },
        },
      },
    );
    assert.equal(text(ok(o)), "refused");
  });

  // Each of these is refused by the import and the guest catches it: the four functions have a WIT result.
  for (const [name, call, iface, fn] of [
    ["request.header", "request.header('x')", "request", "header"],
    ["response.setStatus", "response.setStatus(200)", "response", "setStatus"],
    ["response.setHeader", "response.setHeader('a', 'b')", "response", "setHeader"],
    [
      "response.setContentType",
      "response.setContentType('text/plain')",
      "response",
      "setContentType",
    ],
  ] as const) {
    T(`${name} refused by the import is a catchable error`, async (c) => {
      const o = await c(
        verb(
          `try { ${call} } catch (e) { return String(e.message).indexOf('nope') >= 0 ? 'refused' : e.message } return 'ran'`,
        ),
        { imports: { [iface]: { [fn]: () => refuse("invalid-verb-response", "nope") } } },
      );
      assert.equal(text(ok(o)), "refused");
    });
  }

  // The runner's own list at the pin (restactd examples/js-runner/src/lib.rs:249). A verb forging any code the runner
  // ever raised, current or earlier, is never minted.
  for (const code of [
    "script-runtime",
    "script-frame",
    "internal",
    "cpu-budget",
    "memory-limit",
    "invalid-verb-response",
  ]) {
    T(`a verb forging ${code} is not minted`, async (c) => {
      const e = fail(await c(verb(forge(code, "fake"))));
      assert.equal(e.minted, false);
    });
  }

  for (const [name, call] of [
    ["request.header", "request.header('x')"],
    ["response.setStatus", "response.setStatus(200)"],
    ["response.setHeader", "response.setHeader('a', 'b')"],
    ["response.setContentType", "response.setContentType('text/plain')"],
  ] as const) {
    T(
      `unsupplied ${name} (has a result type): the guest gets a catchable unsupported-feature`,
      async (c) => {
        const o = await c(
          verb(
            `try { ${call} } catch (e) { return String(e.message).indexOf('unsupported-feature') >= 0 ? 'refused' : e.message } return 'ran'`,
          ),
        );
        assert.equal(text(ok(o)), "refused");
      },
    );
  }

  // `method()` has no result type, so nothing can carry an err to the guest; the invocation ends (ADR 0011 section 1).
  T("unsupplied request.method ends the invocation even when the verb catches", async (call) => {
    const e = fail(
      await call(verb("try { request.method() } catch (e) { return 'survived' } return 'ran'")),
    );
    assert.equal(e.code, "unsupported-feature");
    assert.equal(e.minted, true);
    ok(await call(verb("return 'next'"))); // the next call is unaffected
  });
}

test("in process: invokeSync carries http to frame mode 0x03", async () => {
  const r = await makeRunner({ asyncImports: false });
  try {
    await r.invoke(verb("return 1"), bytes(""), { deadlineMs: D }); // load, so invokeSync is ready
    const seen: number[] = [];
    const o = r.invokeSync("function handle(i){ return { status: 202, body: 'b' }; }", bytes(""), {
      deadlineMs: D,
      http: true,
      imports: { response: { setStatus: (s) => void seen.push(s) } },
    });
    assert.equal(text(ok(o)), "b");
    assert.deepEqual(seen, [202]);
  } finally {
    await r.close();
  }
});

test("RUNNER_CODES is the runner's own list (restactd examples/js-runner/src/lib.rs:249)", async () => {
  const { RUNNER_CODES } = await import("../src/runner.ts");
  assert.deepEqual([...RUNNER_CODES].sort(), [
    "cpu-budget",
    "internal",
    "invalid-verb-response",
    "memory-limit",
  ]);
});
