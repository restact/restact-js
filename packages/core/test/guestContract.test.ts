import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { forge, makeRunner, TAG, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { aliceOperator } from "./dataPlane.helpers.ts";
import { putPolicy } from "./deploy.helpers.ts";
import { put, putFn, verbProblem } from "./invoke.helpers.ts";
import { implicitRig, seed } from "./object.helpers.ts";

// The text/javascript guest contract (restact/restact registries/source-language-javascript.md), for the clauses no
// other real-runner test pins. The groups are the contract's section names.

const SOH = String.fromCharCode(1);
const E_ACUTE = String.fromCharCode(233);
const ASTRAL = String.fromCodePoint(0x1f600);
const HTTP = "http=true&produces=text/plain&http_produces=text/csv";
type Pool = Awaited<ReturnType<typeof makePool>>;
type Runner = Awaited<ReturnType<typeof makeRunner>>;
type Rig = ReturnType<typeof implicitRig>;

const rigOn = (runner: Pool | Runner, more: Record<string, unknown> = {}) =>
  implicitRig({ runner: runner as never, httpVerbs: {}, operator: aliceOperator, ...more });
const post = (r: Rig, route: string, body: string | Uint8Array = "x") =>
  r.call("POST", `/${route}`, { as: "alice", body: body as never });
// Deploys a verb and answers one call of it.
async function call(r: Rig, route: string, src: string, query?: string) {
  await put(r, route, { src, ...(query ? { query } : {}) });
  return post(r, route);
}
const bytesOf = async (res: Response) => [...new Uint8Array(await res.arrayBuffer())];
async function json(res: Response) {
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}
// "No bytes" leaves the choice of 200 or 204 to the server.
async function empty(res: Response, what: string) {
  assert.ok(res.status === 200 || res.status === 204, `${what}: ${res.status}`);
  assert.deepEqual(await bytesOf(res), [], what);
}
const utf8 = (s: string) => [...new TextEncoder().encode(s)];
// The code inside a caught refusal's message, or "ok".
const CODE_OF = `var code = (f) => { try { f(); return "ok"; } catch (e) { return e.message.split(String.fromCharCode(1))[2]; } };`;

describe("the guest contract on the Node pool", () => {
  let pool: Pool;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());

  // The contract puts the script under the registry's intrinsics rule, dynamic code evaluation included.
  it("eval and the Function constructor evaluate source", async () => {
    const src = verb("return [eval('1 + 1'), new Function('a', 'return a + 1')(2)];");
    assert.deepEqual(await json(await call(rigOn(pool), "a:v", src)), [2, 3]);
  });

  it("Atomics is there and works on a typed array", async () => {
    const src = verb(
      "var a = new Int32Array(1); Atomics.add(a, 0, 2); return [Atomics.load(a, 0), a[0]];",
    );
    assert.deepEqual(await json(await call(rigOn(pool), "a:v", src)), [2, 2]);
  });

  it("log takes any number of values of any type and writes one line", async () => {
    const lines: string[] = [];
    const r = rigOn(pool, {
      log: (e: { stream: string; line: string }) => {
        if (e.stream === "log") lines.push(JSON.parse(e.line));
      },
    });
    const src = verb("log('a', 1, { b: [true] }, undefined, null); log(7); return 'ok';");
    const res = await call(r, "a:v", src);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(lines, ['a 1 {"b":[true]} undefined null', "7"]);
  });

  describe("Entry points", () => {
    it("invoke set as a property of the global object gets one argument, a string", async () => {
      const src =
        "globalThis.invoke = function () { return arguments.length + ' ' + typeof arguments[0] + ' ' + arguments[0]; };";
      const res = await call(rigOn(pool), "a:v", src);
      assert.equal(await res.text(), "1 string x");
    });

    it("an HTTP verb with both calls handle, not invoke", async () => {
      const src =
        "function invoke(i) { return 'invoke'; } function handle(i) { return { body: 'handle ' + i }; }";
      const res = await call(rigOn(pool), "a:v", src, HTTP);
      assert.equal(await res.text(), "handle x");
    });

    for (const value of ["7", "null", "{ call: 1 }"]) {
      it(`an HTTP verb whose global handle is ${value} calls invoke`, async () => {
        const src = `var handle = ${value}; function invoke(i) { return 'invoke ' + i; }`;
        const res = await call(rigOn(pool), "a:v", src, HTTP);
        assert.equal(await res.text(), "invoke x");
      });
    }
  });

  describe("Input", () => {
    for (const [what, sent, points] of [
      ["an ill-formed byte becomes U+FFFD", [97, 255, 98], [97, 0xfffd, 98]],
      ["a truncated sequence becomes U+FFFD", [0xe2, 0x82, 97, 0xf0, 0x9f], [0xfffd, 97, 0xfffd]],
      ["a byte order mark is kept", [0xef, 0xbb, 0xbf, 97], [0xfeff, 97]],
    ] as const) {
      it(what, async () => {
        const r = rigOn(pool);
        await put(r, "a:v", { src: verb("return [...input].map((c) => c.codePointAt(0));") });
        assert.deepEqual(await json(await post(r, "a:v", new Uint8Array(sent))), points);
      });
    }

    it("an invocation without input passes the empty string, action or function", async () => {
      const r = rigOn(pool);
      const src = verb("return typeof input + ':' + input.length;");
      await put(r, "a:v", { src });
      await putFn(r, "a:f", { src });
      for (const [method, route] of [
        ["POST", "/a:v"],
        ["GET", "/a:f"],
      ] as const) {
        const res = await r.call(method, route, { as: "alice" });
        assert.equal(await res.text(), "string:0", route);
      }
    });
  });

  describe("Return value", () => {
    for (const [what, expr, want] of [
      [
        "a non-ASCII and astral string as UTF-8",
        "'h' + String.fromCharCode(233) + ' ' + String.fromCodePoint(0x1f600)",
        utf8(`h${E_ACUTE} ${ASTRAL}`),
      ],
      ["a Uint8Array unchanged", "new Uint8Array([0, 255, 1, 128])", [0, 255, 1, 128]],
      ["a view's own bytes only", "new Uint8Array([9, 0, 255, 9]).subarray(1, 3)", [0, 255]],
      ["an ArrayBuffer unchanged", "new Uint8Array([128, 0, 254]).buffer", [128, 0, 254]],
      ["a number as JSON", "1.5", utf8("1.5")],
      ["a boolean as JSON", "false", utf8("false")],
      ["an array as JSON", "[1, 'a', null, undefined]", utf8('[1,"a",null,null]')],
      [
        "an object as JSON",
        "{ b: 2, a: { c: [true] }, u: undefined }",
        utf8('{"b":2,"a":{"c":[true]}}'),
      ],
      ["NaN as null", "NaN", utf8("null")],
      ["what toJSON gives", "{ toJSON() { return 'from toJSON'; } }", utf8('"from toJSON"')],
    ] as const) {
      it(`answers ${what}`, async () => {
        const res = await call(rigOn(pool), "a:v", verb(`return ${expr};`));
        assert.equal(res.status, 200);
        assert.deepEqual(await bytesOf(res), want);
      });
    }

    for (const expr of ["null", "undefined", "function () {}", "Symbol('s')"]) {
      it(`answers no bytes for ${expr}`, async () => {
        await empty(await call(rigOn(pool), "a:v", verb(`return ${expr};`)), expr);
      });
    }

    for (const [what, body] of [
      ["a cycle", "var o = {}; o.o = o; return o;"],
      ["a BigInt", "return 1n;"],
      ["a toJSON that throws", "return { toJSON() { throw new Error('refused'); } };"],
    ] as const) {
      it(`${what} is 422 script-error`, async () => {
        await verbProblem(await call(rigOn(pool), "a:v", verb(body)), 422, "script-error");
      });
    }
  });

  describe("Return value: handle", () => {
    const handle = (body: string) =>
      call(rigOn(pool), "a:v", `function handle(i) { ${body} }`, HTTP);
    const answer = async (res: Response) => [
      res.status,
      res.headers.get("content-language"),
      await res.text(),
    ];

    it("reads undefined as {}", async () => {
      await empty(await handle(""), "undefined");
    });

    for (const name of ["cONTENT-tYPE", "content-type"]) {
      it(`applies status and headers, with ${name} as the content type`, async () => {
        const res = await handle(
          `return { status: 201, headers: { 'Content-Language': 'fr', '${name}': 'text/csv' }, body: 'a,b' };`,
        );
        assert.match(res.headers.get("content-type") ?? "", /^text\/csv/);
        assert.deepEqual(await answer(res), [201, "fr", "a,b"]);
      });
    }

    for (const [what, expr, want] of [
      ["bytes", "new Uint8Array([0, 255, 1])", [0, 255, 1]],
      ["an object", "{ a: [1, null] }", utf8('{"a":[1,null]}')],
      ["null", "null", []],
    ] as const) {
      it(`maps a body that is ${what} as a return value`, async () => {
        const res = await handle(`return { status: 202, body: ${expr} };`);
        assert.equal(res.status, 202);
        assert.deepEqual(await bytesOf(res), want);
      });
    }

    const SET =
      "response.setStatus(202); response.setHeader('Content-Language', 'en'); response.setContentType('text/csv');";
    for (const [what, returned, status, language, type] of [
      [
        "members replace what the setters set",
        "{ status: 201, headers: { 'Content-Language': 'fr', 'content-type': 'text/plain' }, body: 'x' }",
        201,
        "fr",
        /^text\/plain/,
      ],
      ["absent members leave it", "{ body: 'x' }", 202, "en", /^text\/csv/],
      [
        "undefined members leave it",
        "{ status: undefined, headers: undefined, body: 'x' }",
        202,
        "en",
        /^text\/csv/,
      ],
    ] as const) {
      it(`after the script's own response calls, ${what}`, async () => {
        const res = await handle(`${SET} return ${returned};`);
        assert.match(res.headers.get("content-type") ?? "", type);
        assert.deepEqual(await answer(res), [status, language, "x"]);
      });
    }

    it("ignores inherited members", async () => {
      const res = await handle("return Object.create({ status: 201, extra: 1, body: 'proto' });");
      await empty(res, "inherited");
    });

    for (const returned of [
      "null",
      "[200]",
      "'x'",
      "1",
      "true",
      "Object.defineProperty({ status: 200 }, 'extra', { value: 1 })",
      "{ status: 200, [Symbol('extra')]: 1 }",
      "{ status: '201' }",
      "{ status: 200.5 }",
      "{ status: null }",
      "{ headers: null }",
      "{ headers: { 'Content-Language': 1 } }",
    ]) {
      it(`refuses ${returned} as 500 invalid-verb-response`, async () => {
        const res = await handle(`return ${returned};`);
        await verbProblem(res, 500, "invalid-verb-response");
      });
    }
  });

  describe("Asynchronous entry points", () => {
    for (const reason of ["'boom'", "7"]) {
      it(`a rejection with ${reason}, not an Error, is 422 script-error`, async () => {
        const res = await call(rigOn(pool), "a:v", verb(`return Promise.reject(${reason});`));
        await verbProblem(res, 422, "script-error");
      });
    }

    // 422 rather than 504: the server sees that no queued job is left before the deadline.
    for (const [what, src, query] of [
      [
        "pending after an await",
        "async function invoke(i) { await null; await new Promise(() => {}); return 'settled'; }",
        "wall_ms=5000",
      ],
      [
        "returned by handle",
        "function handle(i) { return new Promise(() => {}); }",
        `${HTTP}&wall_ms=5000`,
      ],
    ] as const) {
      it(`a promise that never settles, ${what}, is 422 script-error`, async () => {
        const res = await call(rigOn(pool), "a:v", src, query);
        await verbProblem(res, 422, "script-error");
      });
    }
  });

  // Not repeated here, packages/runner/test/async-entry.test.ts pins them: a top-level job runs before the entry
  // point, a synchronous throw runs no job, and a rejection handled in time has no effect.
  describe("Queued jobs", () => {
    // Bound to an existing object, to show what a failed call leaves stored.
    const bound = async (src: string) => {
      const r = rigOn(pool);
      await seed(r.inner, "/o/x", { members: { keep: 1 } });
      const res = await call(r, "o/x:v", src);
      return { res, members: async () => (await r.inner.getObject("/o/x"))?.members };
    };
    // A coded error, so that the answer says which failure won.
    const coded = (code: string) => forge(code, "m").slice("throw ".length);

    it("a queueMicrotask callback that throws fails a call that returned a value, and drops its writes", async () => {
      const { res, members } = await bound(
        verb(
          `queueMicrotask(() => { throw ${coded("conflict")}; }); obj.set('n', 2); return 'fine';`,
        ),
      );
      await verbProblem(res, 409, "conflict");
      assert.deepEqual(await members(), { keep: 1 });
    });

    // setAtIf is stored at once, so the first job's write shows that a later job's write would have stayed.
    it("no later job runs after a job throws", async () => {
      const { res, members } = await bound(
        verb(
          "queueMicrotask(() => { obj.setAtIf('o/x', 'first', 1, undefined); throw new Error('boom'); });" +
            " queueMicrotask(() => obj.setAtIf('o/x', 'later', 1, undefined)); return 'fine';",
        ),
      );
      await verbProblem(res, 422, "script-error");
      assert.deepEqual(await members(), { keep: 1, first: 1 });
    });

    it("a job queued by a toJSON that then throws does not run", async () => {
      const { res, members } = await bound(
        verb(
          "return { toJSON() { obj.setAtIf('o/x', 'first', 1, undefined);" +
            " queueMicrotask(() => obj.setAtIf('o/x', 'later', 1, undefined)); throw new Error('boom'); } };",
        ),
      );
      await verbProblem(res, 422, "script-error");
      assert.deepEqual(await members(), { keep: 1, first: 1 });
    });

    it("a top-level rejection fails the call even if invoke handles it", async () => {
      const src = `var p = Promise.reject(${coded("conflict")}); ${verb("p.catch(() => {}); return 'ok';")}`;
      await verbProblem(await call(rigOn(pool), "a:v", src), 409, "conflict");
    });

    it("a rejection handled at the top level has no effect", async () => {
      const src = `Promise.reject(${coded("conflict")}).catch(() => {}); ${verb("return 'ok';")}`;
      const res = await call(rigOn(pool), "a:v", src);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), "ok");
    });

    const stray = (code: string) => `Promise.reject(${coded(code)});`;
    const job = (code: string) => `queueMicrotask(() => { throw ${coded(code)}; });`;
    const rejected = (code: string) => `return Promise.reject(${coded(code)});`;
    const PENDING = "return new Promise(() => {});";
    for (const [what, body, status, code] of [
      [
        "a job that throws over the entry's rejection",
        `${job("not-found")} ${rejected("conflict")}`,
        404,
        "not-found",
      ],
      [
        "a job that throws over an earlier rejection",
        `${stray("conflict")} ${job("forbidden")} return 'ok';`,
        403,
        "forbidden",
      ],
      [
        "a job that throws over an entry promise that never settles",
        `${job("conflict")} ${PENDING}`,
        409,
        "conflict",
      ],
      [
        "the entry's rejection over an earlier one",
        `${stray("conflict")} ${rejected("not-found")}`,
        404,
        "not-found",
      ],
      [
        "a throw in a promise callback as a rejection, not as a job that throws",
        `Promise.resolve().then(() => { throw ${coded("conflict")}; }); ${rejected("not-found")}`,
        404,
        "not-found",
      ],
      [
        "the earlier of two other rejections, forbidden first",
        `${stray("forbidden")} ${stray("conflict")} return 'ok';`,
        403,
        "forbidden",
      ],
      [
        "the earlier of two other rejections, conflict first",
        `${stray("conflict")} ${stray("forbidden")} return 'ok';`,
        409,
        "conflict",
      ],
      [
        "another rejection over an entry promise that never settles",
        `${stray("conflict")} ${PENDING}`,
        409,
        "conflict",
      ],
    ] as const) {
      it(`counts ${what}`, async () => {
        const res = await call(rigOn(pool), "a:v", verb(body), "wall_ms=5000");
        await verbProblem(res, status, code);
      });
    }
  });

  describe("Bindings", () => {
    it("compose sends and returns UTF-8, ill-formed output as U+FFFD, and no input as empty", async () => {
      const r = rigOn(pool);
      await put(r, "c:bytes", { src: verb("return new Uint8Array([97, 255, 98]);") });
      await put(r, "c:echo", { src: verb("return [...input].map((c) => c.codePointAt(0));") });
      const res = await call(
        r,
        "p:v",
        verb(
          "return [[...compose('c:bytes')].map((c) => c.codePointAt(0)), compose('c:echo'), compose('c:echo', String.fromCharCode(233) + String.fromCodePoint(0x1f600))];",
        ),
        "calls=c:bytes,c:echo",
      );
      assert.deepEqual(await json(res), [[97, 0xfffd, 98], "[]", "[233,128512]"]);
    });

    for (const [what, route, query] of [
      ["an unbound verb", ":v", undefined],
      ["a verb with object=deny", "o/x:v", "object=deny"],
    ] as const) {
      it(`obj.path is null for ${what}`, async () => {
        const res = await call(rigOn(pool), route, verb("return [obj.path()];"), query);
        assert.deepEqual(await json(res), [null]);
      });
    }

    it("obj.setAtIf reads an undefined expected as not set", async () => {
      const r = rigOn(pool);
      await seed(r.inner, "/o/x", { members: { n: "old" } });
      const res = await call(
        r,
        "o/x:v",
        verb(
          `${CODE_OF} return [code(() => obj.setAtIf('o/x', 'm', 'new', undefined)), code(() => obj.setAtIf('o/x', 'n', 'new', undefined))];`,
        ),
      );
      assert.deepEqual(await json(res), ["ok", "precondition-failed"]);
      assert.deepEqual((await r.inner.getObject("/o/x"))?.members, { n: "old", m: "new" });
    });

    it("obj.query takes null and missing options as none, and the last page's cursor is null", async () => {
      const r = rigOn(pool);
      await seed(r.inner, "/o/x", { members: {} });
      await seed(r.inner, "/o/x/y", { members: { n: 1 } });
      const res = await call(
        r,
        "o/x:v",
        verb(
          "return [obj.query({ prefix: null, orderBy: null, descending: null, predicate: null, limit: null, cursor: null }), obj.query({}), obj.query()];",
        ),
      );
      const [nulls, none, missing] = (await json(res)) as { objects: unknown[]; cursor: unknown }[];
      assert.ok((missing?.objects.length ?? 0) > 0, "the query finds something to compare");
      assert.equal(missing?.cursor, null);
      assert.deepEqual(nulls, missing);
      assert.deepEqual(none, missing);
    });

    it("a verb with object=deny reads undefined, empty lists and an empty page", async () => {
      const r = rigOn(pool);
      await seed(r.inner, "/o/x", { members: { n: 1 } });
      await seed(r.inner, "/o/x/y", { members: { n: 1 } });
      const res = await call(
        r,
        "o/x:v",
        verb(
          "return [obj.get('n') === undefined, obj.getAt('o/x', 'n') === undefined, obj.shape(), obj.shapeAt('o'), obj.query()];",
        ),
        "object=deny",
      );
      const shape = { properties: [], children: [], verbs: [] };
      assert.deepEqual(await json(res), [true, true, shape, shape, { objects: [], cursor: null }]);
    });
  });
});

// The imports cross a thread boundary on the pool, so values and refusals run on both drivers.
for (const [driver, make] of [
  ["in process", () => makeRunner()],
  ["pool", () => makePool()],
] as const) {
  describe(`the guest contract: values and errors, ${driver}`, () => {
    let runner: Pool | Runner;
    before(async () => {
      runner = await make();
    });
    after(() => runner.close());
    // Bound to an existing object, so reads and writes have somewhere to go.
    const bound = async (body: string) => {
      const r = rigOn(runner);
      await seed(r.inner, "/o/x", { members: { keep: 1 } });
      const res = await call(r, "o/x:v", verb(body));
      return { res, members: async () => (await r.inner.getObject("/o/x"))?.members };
    };

    describe("Values", () => {
      it("a string is text; a boolean, array or object is JSON; each reads back", async () => {
        const written = { s: "1", b: false, a: [1, null, "x"], o: { z: null, y: [true] } };
        const { res, members } = await bound(
          `var w = ${JSON.stringify(written)}; var out = {}; for (var k in w) { obj.set(k, w[k]); out[k] = obj.get(k); } return out;`,
        );
        assert.deepEqual(await json(res), written);
        assert.deepEqual(await members(), { keep: 1, ...written });
      });

      it("null and undefined are invalid-input to set, setAt and setAtIf, and nothing is written", async () => {
        const { res, members } = await bound(
          `${CODE_OF} return [null, undefined].flatMap((v) => [code(() => obj.set('k', v)), code(() => obj.setAt('o/x', 'k', v)), code(() => obj.setAtIf('o/x', 'k', v, null))]);`,
        );
        assert.deepEqual(await json(res), Array(6).fill("invalid-input"));
        assert.deepEqual(await members(), { keep: 1 });
      });

      it("an absent result is undefined", async () => {
        const r = rigOn(runner, { identity: { discloseRealIdentity: true } });
        await put(r, "o/x:v", {
          src: verb(
            "return [obj.get('none'), obj.getAt('o/none', 'k'), caller.claim('none'), caller.subject()].map((v) => typeof v);",
          ),
        });
        const p = await putPolicy(r, "/o/x:v", { execute: ["public"] });
        assert.ok(p.status < 300, `policy: ${p.status}`);
        const res = await r.call("POST", "/o/x:v", { body: "x" });
        assert.deepEqual(await json(res), Array(4).fill("undefined"));
      });
    });

    describe("Errors", () => {
      for (const body of ["throw 7;", "throw undefined;", "return null.x;"]) {
        it(`${body} is 422 script-error`, async () => {
          await verbProblem((await bound(body)).res, 422, "script-error");
        });
      }

      it("a refusal is an Error with no code property and the tag, code and message", async () => {
        const { res } = await bound(
          "try { obj.set('$policy', 'x'); } catch (e) { return [e instanceof Error, 'code' in e, e.message.split(String.fromCharCode(1))]; } return 'wrote';",
        );
        const [isError, hasCode, parts] = (await json(res)) as [boolean, boolean, string[]];
        assert.deepEqual([isError, hasCode], [true, false]);
        assert.deepEqual(parts.slice(0, 3), ["", "restact-host-error", "forbidden"]);
        assert.ok(parts[3], "the refusal's message");
      });

      it("a caught refusal followed by another throw leaves no code in the outcome", async () => {
        const { res } = await bound(
          "try { obj.set('$policy', 'x'); } catch (e) { throw new Error('replaced'); }",
        );
        await verbProblem(res, 422, "script-error");
      });

      const tagged = JSON.stringify(`${TAG}conflict${SOH}m`);
      for (const [what, body, status, code] of [
        [
          "a tag that does not begin the message",
          `throw new Error('x' + ${tagged});`,
          422,
          "script-error",
        ],
        [
          "a plain object with a tagged message",
          `throw { message: ${tagged} };`,
          422,
          "script-error",
        ],
        ["a TypeError with a tag", `throw new TypeError(${tagged});`, 409, "conflict"],
        [
          "an Error subclass with a tag",
          `class X extends Error {} throw new X(${tagged});`,
          409,
          "conflict",
        ],
      ] as const) {
        it(`${what} answers ${status} ${code}`, async () => {
          await verbProblem((await bound(body)).res, status, code);
        });
      }

      it("a code of the script's own ends at the first U+0001 and keeps the rest as its message", async () => {
        const { res } = await bound(forge("gc-own-code", `KEPT${SOH}MESSAGE`));
        assert.ok(res.status >= 400, `${res.status}`);
        const body = (await res.json()) as { restact_code: string; detail: string };
        assert.deepEqual([body.restact_code, body.detail], ["gc-own-code", `KEPT${SOH}MESSAGE`]);
      });

      for (const code of ["Not_Kebab", "has space", "a".repeat(65)]) {
        it(`the code ${code.slice(0, 12)} (${code.length} bytes) is invalid-input with its message`, async () => {
          const { res } = await bound(forge(code, "KEPT"));
          const body = await verbProblem(res, 422, "invalid-input");
          assert.match(String(body.detail), /KEPT/);
        });
      }

      it("a code of 64 bytes passes", async () => {
        const code = "a".repeat(64);
        const { res } = await bound(forge(code, "KEPT"));
        assert.ok(res.status >= 400, `${res.status}`);
        assert.equal(((await res.json()) as { restact_code: string }).restact_code, code);
      });

      it("a tag whose code has no closing U+0001 is not a tag", async () => {
        const { res } = await bound(`throw new Error(${JSON.stringify(`${TAG}conflict`)});`);
        await verbProblem(res, 422, "script-error");
      });

      for (const code of ["quota", "trap", "request-in-flight", "script-error"]) {
        it(`the server-only code ${code} is invalid-input`, async () => {
          const { res } = await bound(forge(code, "fake"));
          await verbProblem(res, 422, "invalid-input");
        });
      }
    });
  });
}
