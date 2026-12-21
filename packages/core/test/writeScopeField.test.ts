// The Restact-Write-Scope parse (#323), observed on GET <base>/act/ws/a. Draft lines are from draft-byrd-restact-protocol
// (P l.N); the maintainer's rulings R1 and R2 refuse `*` and decoded braces in a member.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem } from "./helpers.ts";
import { assertNoField, DETAIL, FIELD, scoped, wsRig } from "./writeScopeRig.helpers.ts";

const q = (s: string) => `"${s}"`;
const sixteen = Array.from({ length: 16 }, (_, i) => q(`ws/${i + 1}`));
const seventeen = [...sixteen, q("ws/17")];

describe("an accepted Restact-Write-Scope value is applied and echoed (P l.1775-1783, l.1839-1842)", () => {
  const accepted: [string, string, string][] = [
    ["one member", q("ws/1"), q("ws/1")],
    ["two members", `${q("ws/1")}, ${q("ws/2")}`, `${q("ws/1")}, ${q("ws/2")}`],
    ["no space after the comma", `${q("ws/1")},${q("ws/2")}`, `${q("ws/1")}, ${q("ws/2")}`],
    ["extra space around the comma", `${q("ws/1")} ,  ${q("ws/2")}`, `${q("ws/1")}, ${q("ws/2")}`],
    ["a tab around the comma", `${q("ws/1")}\t,\t${q("ws/2")}`, `${q("ws/1")}, ${q("ws/2")}`],
    ["the token none", "none", "none"],
    ["sixteen members", sixteen.join(", "), sixteen.join(", ")],
    ["a percent-escaped space, echoed as received", q("a%20b"), q("a%20b")],
    ["a path under modules", q("modules/x"), q("modules/x")],
    ["a repeated member", `${q("a")}, ${q("a")}`, `${q("a")}, ${q("a")}`],
    // maxPathBytes counts the decoded path: 1024 bytes pass, and 512 two-byte characters are 1024 bytes
    ["a member of exactly maxPathBytes", q("x".repeat(1024)), q("x".repeat(1024))],
    ["512 percent-escaped two-byte characters", q("%C3%A9".repeat(512)), q("%C3%A9".repeat(512))],
    // One leading slash is read as absent and is never written back.
    ["a leading slash, echoed without it", q("/ws/1"), q("ws/1")],
    [
      "a leading slash on each member",
      `${q("/ws/1")}, ${q("/ws/2")}`,
      `${q("ws/1")}, ${q("ws/2")}`,
    ],
    [
      "a leading slash beside a member without one",
      `${q("/ws/1")}, ${q("ws/2")}`,
      `${q("ws/1")}, ${q("ws/2")}`,
    ],
    ["a leading slash before exactly maxPathBytes", q(`/${"x".repeat(1024)}`), q("x".repeat(1024))],
  ];
  for (const [name, value, echo] of accepted) {
    it(name, async () => {
      const r = await wsRig();
      const res = await scoped(r, "GET", "/ws/a", value);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get(FIELD), echo);
    });
  }
});

describe("a Restact-Write-Scope value that is refused is 400 invalid-input and nothing is applied (P l.1785-1789)", () => {
  const value: [string, string][] = [
    ["an empty value", ""],
    ["a whitespace-only value", "   "],
    ["a bare path", "ws/1"],
    ["None, which is case-sensitive", "None"],
    ["none beside a member", `none, ${q("a")}`],
    ["a member beside none", `${q("a")}, none`],
    ["a member with a parameter", `${q("a")};x=1`],
    ["none with a parameter", "none;x=1"],
    ["an inner list", `(${q("a")} ${q("b")})`],
    ["a trailing comma", `${q("a")},`],
    ["a leading comma", `,${q("a")}`],
    ["two strings with no comma", `${q("a")} ${q("b")}`],
    ["an unterminated string", '"unterminated'],
    ["none twice", "none none"],
    ["an integer", "1"],
    ["a boolean", "?1"],
    ["a byte sequence", ":YWJj:"],
    ["an escape other than a quote or backslash", '"a\\x"'],
    ["text after the closing quote", '"a"b'],
    ["a string holding U+00E9", q("\xe9")],
  ];
  const member: [string, string][] = [
    ["two leading slashes", q("//ws/1")],
    ["a slash alone", q("/")],
    ["two slashes alone", q("//")],
    ["an escaped leading slash", q("%2Fws/1")],
    ["a leading slash before an escaped slash", q("/%2Fws/1")],
    ["a leading slash before the deploy endpoint", q("/modules")],
    ["a leading slash before a path over maxPathBytes", q(`/${"x".repeat(1025)}`)],
    ["a trailing slash", q("ws/1/")],
    ["an empty segment", q("ws//1")],
    ["an empty member", '""'],
    ["a verb", q("ws/1:act")],
    ["a verb name alone", q(":act")],
    ["a brace", q("ws/{id}")],
    ["a dot-dot segment", q("ws/../x")],
    ["a dot segment", q("ws/./x")],
    ["an escaped dot-dot segment", q("ws/%2E%2E/x")],
    ["a segment starting with @", q("@x")],
    ["an escaped @ starting a segment", q("ws/%40x")],
    ["a space", q("a b")],
    ["a truncated escape", q("a%2")],
    ["ill-formed UTF-8", q("%FF")],
    ["U+0000", q("%00")],
    ["a backslash", '"a\\\\b"'],
    ["the deploy endpoint", q("modules")],
    ["a path over maxPathBytes", q("x".repeat(1025))],
    ["513 percent-escaped two-byte characters, 1026 bytes", q("%C3%A9".repeat(513))],
    ["a decoded star (ruling R1)", q("ws/%2A")],
    ["an escaped colon", q("ws/a%3Aact")],
    // R1: restactd refuses a star, so OPT/WSCOPE-400-ADDRESSABLE expects 400 here.
    ["a star (ruling R1)", q("ws/*")],
    // R2: no member may equal a target that holds {id} (ADR 0035 section 1).
    ["an escaped opening brace (ruling R2)", q("ws/%7Bid")],
    ["escaped braces (ruling R2)", q("ws/%7Bid%7D")],
    ["an escaped closing brace, lower case (ruling R2)", q("ws/id%7d")],
  ];
  const cases: [string, string, string][] = [
    ...value.map(([n, v]): [string, string, string] => [n, v, DETAIL.VALUE]),
    ["seventeen members", seventeen.join(", "), DETAIL.MANY],
    ...member.map(([n, v]): [string, string, string] => [n, v, DETAIL.MEMBER]),
  ];
  for (const [name, v, detail] of cases) {
    it(`${name}`, async () => {
      const r = await wsRig();
      const res = await scoped(r, "GET", "/ws/a", v);
      assertNoField(res, "of a refusal");
      const body = await assertProblem(res, 400, "invalid-input");
      assert.equal(body.detail, detail);
      // a PUT with the same value must write nothing: a server never applies part of a scope
      const put = await scoped(r, "PUT", "/ws/new", v, { body: { n: 1 } });
      assertNoField(put, "of a refused PUT");
      assert.equal(put.status, 400);
      assert.equal(
        await r.inner.getObject("/ws/new"),
        undefined,
        "the refused PUT created nothing",
      );
      const kept = await r.inner.getObject("/ws/a");
      assert.deepEqual(kept?.members, { n: 1 }, "the seeded object is unchanged");
    });
  }

  it("the detail names no member, so a refusal says nothing about a stored path", async () => {
    const r = await wsRig();
    const body = (await (await scoped(r, "GET", "/ws/a", q("ws/secret-path/"))).json()) as {
      detail: string;
    };
    assert.ok(!body.detail.includes("secret-path"));
  });
});

describe("a member with one leading slash is the member without it", () => {
  for (const [name, inside, outside] of [
    ["without the slash", q("ws"), q("other")],
    ["with the slash", q("/ws"), q("/other")],
  ] as const) {
    it(`${name}: a write inside is admitted, a write outside is 403, and neither echo has a slash`, async () => {
      const r = await wsRig();
      const put = await scoped(r, "PUT", "/ws/new", inside, { body: { n: 1 } });
      assert.equal(put.status, 201);
      assert.equal(put.headers.get(FIELD), q("ws"));
      assert.notEqual(await r.inner.getObject("/ws/new"), undefined);
      const refused = await scoped(r, "PUT", "/ws/other", outside, { body: { n: 1 } });
      await assertProblem(refused, 403, "forbidden");
      assert.equal(refused.headers.get(FIELD), q("other"));
      assert.equal(
        await r.inner.getObject("/ws/other"),
        undefined,
        "the refused PUT created nothing",
      );
    });
  }
});

// The value is trimmed before it is parsed; a trailing-space scan that backtracks is quadratic before authentication.
describe("a long value of spaces after a token is refused quickly", () => {
  it("64 KiB of n, spaces, x is the VALUE 400", async () => {
    const r = await wsRig();
    const value = `n${" ".repeat(64 * 1024)}x`;
    const t0 = performance.now();
    const res = await scoped(r, "GET", "/ws/a", value);
    const ms = performance.now() - t0;
    const body = await assertProblem(res, 400, "invalid-input");
    assert.equal(body.detail, DETAIL.VALUE);
    // The quadratic scan takes seconds here; the bound is loose so load cannot flake it.
    assert.ok(ms < 250, `took ${ms} ms`);
  });
});

// Guards the "left absent" assertions above: without the field this PUT creates the object.
describe("the control for the refused PUTs", () => {
  it("an unscoped PUT of the same object succeeds", async () => {
    const r = await wsRig();
    assert.equal((await scoped(r, "PUT", "/ws/new", null, { body: { n: 1 } })).status, 201);
    assert.notEqual(await r.inner.getObject("/ws/new"), undefined);
  });
});

describe("a response to a request without the field carries none (P l.1841-1842)", () => {
  it("on an object read, a 404, a 405 and a problem", async () => {
    const r = await wsRig();
    for (const [m, p, status] of [
      ["GET", "/ws/a", 200],
      ["GET", "/ws/missing", 404],
      ["PATCH", "/ws/a", 405],
    ] as const) {
      const res = await scoped(r, m, p, null);
      assert.equal(res.status, status, `${m} ${p}`);
      assertNoField(res, `${m} ${p}`);
    }
  });
});
