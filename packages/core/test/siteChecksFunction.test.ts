// ADR 0049 sections 3 to 6, function answers: a covered address returns a result every check accepted, or a failure.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { NATIVE_TOO_LARGE } from "../src/texts.ts";
import { act, type CRig, composeRig, fn } from "./compose.helpers.ts";
import { isPrivate, rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { clock, noUnhandled } from "./deadline.helpers.ts";
import { BASE, outOk } from "./helpers.ts";
import { MAX_INPUT, putRaw, verbProblem, who } from "./invoke.helpers.ts";
import { fn as nativeFn } from "./native.helpers.ts";
import {
  ANSWER,
  atRoute,
  CHECK_FAILED,
  checkedRig,
  MARKER,
  PICK,
  recorder,
  refusedResult,
  type SiteResult,
  SKIP,
  SKIP_HTTP,
  under,
} from "./siteChecks.helpers.ts";
import { deployWasm, wasmRig } from "./wasm.helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const get = (r: CRig, route = PICK, headers: Record<string, string> = {}) =>
  r.call("GET", `/${route}`, { as: "alice", headers });
// The verb answers these bytes whatever its program says, for bytes a program's text cannot hold.
const answers = (r: CRig, bytes: Uint8Array) => {
  r.stub.handler = () => outOk(bytes);
};
const bytesOf = async (res: Response) => new Uint8Array(await res.arrayBuffer());

// One verb at club/rules:pick under a site-wide recorder.
async function world(verdict: unknown = true, out = ANSWER) {
  const rec = recorder(verdict);
  const r = await checkedRig([under("/", rec.check)], out);
  return { r, ...rec };
}
// The same with a produces parameter.
async function typed(produces: string, verdict: unknown = true) {
  const rec = recorder(verdict);
  const r = composeRig({ siteChecks: [under("/", rec.check)] });
  await fn(r, PICK, [["out", ""]], [], `produces=${encodeURIComponent(produces)}`);
  return { r, ...rec };
}

describe("an accepted answer", () => {
  it("F1 (Q1): the same bytes, and one result that describes them", async () => {
    const out = `{ "a" : [1,  "x"] }`;
    const { r, seen } = await world(true, out);
    const res = await get(r);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), out);
    assert.equal(seen.length, 1);
    const [result] = seen as [SiteResult];
    assert.equal(result.kind, "function");
    assert.equal(result.route, PICK);
    assert.equal(result.mediaType, "application/json");
    assert.deepEqual(result.value, { a: [1, "x"] });
    assert.deepEqual([...(result.strings ?? [])].sort(), ["a", "x"]);
    assert.deepEqual(result.bytes, enc(out));
    assert.equal(result.caller.sub, "alice");
    assert.ok(result.signal instanceof AbortSignal);
    assert.equal("code" in result, false);
    assert.equal("message" in result, false);
  });
});

describe("a refused answer", () => {
  it("F2: 422 result-refused, private, with nothing of the answer", async () => {
    const { r, seen } = await world(false);
    const res = await get(r);
    await refusedResult(res, ":pick");
    assert.ok(isPrivate(res), String(res.headers.get("cache-control")));
    assert.equal(seen.length, 1);
  });

  it("F3: HEAD follows GET, accepted and then refused", async () => {
    let accept = true;
    const { r, seen } = await world(() => accept);
    const got = await get(r);
    const head = await r.call("HEAD", `/${PICK}`, { as: "alice" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("etag"), got.headers.get("etag"));
    assert.equal(seen.length, 2);
    accept = false;
    const no = await r.call("HEAD", `/${PICK}`, { as: "alice" });
    assert.equal(no.status, 422);
    assert.equal(no.headers.get("etag"), null);
    assert.equal(await no.text(), "");
  });

  it("F4: a refused answer never becomes a 304", async () => {
    let accept = true;
    const { r } = await world(() => accept);
    const tag = (await get(r)).headers.get("etag") ?? "";
    assert.notEqual(tag, "");
    accept = false;
    for (const inm of [tag, "*"]) {
      await refusedResult(await get(r, PICK, { "if-none-match": inm }), ":pick");
    }
  });
});

describe("coverage (F5)", () => {
  const CALLS = [
    PICK,
    // inherited: there is no object or definition at this address
    "club/rules/unstored:pick",
    "club/rules/x:pick",
    "club/rules:other",
    "club:pick",
    "clubhouse:pick",
    "club%2Frules:pick",
    "club/rules/:pick",
  ];
  const all = (but: string[]) => CALLS.filter((c) => !but.includes(c));
  const scopes: [string, (check: unknown) => object, string[]][] = [
    ["under club/rules", (c) => under("club/rules", c), all(["club:pick", "clubhouse:pick"])],
    [
      "route club/rules:pick",
      (c) => atRoute(PICK, c),
      all(["club/rules:other", "club:pick", "clubhouse:pick"]),
    ],
    ["route :pick", (c) => atRoute(":pick", c), all(["club/rules:other"])],
  ];
  for (const [label, scope, covered] of scopes) {
    it(`${label} covers what the contract's scope table says`, async () => {
      const rec = recorder(false);
      const r = composeRig({ siteChecks: [scope(rec.check)] });
      for (const route of [PICK, "club/rules/x:pick", "club/rules:other", "club:pick"]) {
        await fn(r, route, [["out", ANSWER]]);
      }
      await fn(r, "clubhouse:pick", [["out", ANSWER]]);
      const got: Record<string, number> = {};
      for (const route of CALLS) got[route] = (await get(r, route)).status;
      assert.deepEqual(
        got,
        Object.fromEntries(CALLS.map((c) => [c, covered.includes(c) ? 422 : 200])),
      );
      assert.equal(rec.seen.length, covered.length, "one check for each covered call");
    });
  }
});

describe("coverage follows the called address, not the definition's (F5)", () => {
  const scopes: [string, (check: unknown) => object][] = [
    ["route", (c) => atRoute(PICK, c)],
    ["under", (c) => under("club/rules", c)],
  ];
  for (const [label, scope] of scopes) {
    it(`${label}: an inherited definition from above the scope is checked under the called route`, async () => {
      const rec = recorder(false);
      const r = composeRig({ siteChecks: [scope(rec.check)] });
      await fn(r, "club:pick", [["out", ANSWER]]);
      await refusedResult(await get(r), ":pick");
      assert.deepEqual(
        rec.seen.map((s) => s.route),
        [PICK],
      );
    });
  }
});

describe("order (F6)", () => {
  const run = async (refusing?: string) => {
    const ran: string[] = [];
    const say = (name: string) => () => {
      ran.push(name);
      return name !== refusing;
    };
    const r = await checkedRig([
      under("/", say("/")),
      atRoute(":pick", say(":pick")),
      under("club/rules", say("club/rules")),
      atRoute(PICK, say("first")),
      atRoute(PICK, say("second")),
    ]);
    return { res: await get(r, "club/rules/x:pick"), ran };
  };

  it("deepest path first, route before under, then registration order", async () => {
    const { res, ran } = await run();
    assert.equal(res.status, 200);
    assert.deepEqual(ran, ["first", "second", "club/rules", ":pick", "/"]);
  });

  it("the first refusal ends it", async () => {
    const { res, ran } = await run("second");
    await refusedResult(res, ":pick");
    assert.deepEqual(ran, ["first", "second"]);
  });
});

describe("what a check is shown", () => {
  const BOM = "\u{feff}";
  const text: [string, string, Uint8Array, string[] | null][] = [
    ["F7: text/plain", "text/plain", enc("a word"), ["a word"]],
    ["F7: another charset", "text/plain; charset=utf-16", enc("a word"), null],
    ["F7: invalid UTF-8", "text/plain", new Uint8Array([0x61, 0xff]), null],
    ["F7: a byte order mark is kept", "text/plain", enc(`${BOM}a`), [`${BOM}a`]],
  ];
  for (const [label, produces, out, strings] of text) {
    it(label, async () => {
      const { r, seen } = await typed(produces);
      answers(r, out);
      const res = await get(r);
      assert.equal(res.status, 200);
      assert.deepEqual(await bytesOf(res), out);
      assert.equal(seen.length, 1);
      assert.deepEqual(seen[0]?.strings, strings);
      assert.equal(seen[0]?.mediaType, produces);
      assert.equal("value" in (seen[0] as object), false);
    });
  }

  // A client may read any of the charsets a header mentions. With UTF-16 the NULs vanish and the word appears.
  const nulled = enc([..."plover"].map((c) => `${c}\u{0}`).join(""));
  const smuggled = ["text/plain", "text/html"].flatMap((type) => [
    `${type}; x=";charset=utf-8"; charset=utf-16`,
    `${type}; charset=utf-8; charset=utf-16`,
  ]);
  for (const produces of smuggled) {
    it(`F7: strings is null for ${produces}`, async () => {
      assert.deepEqual([...nulled.subarray(0, 4)], [0x70, 0, 0x6c, 0]);
      const { r, seen } = await typed(produces);
      answers(r, nulled);
      assert.equal((await get(r)).status, 200);
      assert.equal(seen.length, 1);
      assert.equal(seen[0]?.mediaType, produces);
      assert.equal(seen[0]?.strings, null);
    });
  }

  for (const produces of ["text/plain; charset=utf-8", 'text/plain; charset="UTF-8"']) {
    it(`F7: ${produces} still gives the text`, async () => {
      const { r, seen } = await typed(produces);
      answers(r, enc("a word"));
      assert.equal((await get(r)).status, 200);
      assert.equal(seen[0]?.mediaType, produces);
      assert.deepEqual(seen[0]?.strings, ["a word"]);
    });
  }

  it("F7: text/json has a value", async () => {
    const { r, seen } = await typed("text/json");
    answers(r, enc(`{"a":"b"}`));
    assert.equal((await get(r)).status, 200);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]?.value, { a: "b" });
  });

  it("F7: a +json type has a value", async () => {
    const { r, seen } = await typed("application/vnd.x+json");
    answers(r, enc(`{"a":1}`));
    assert.equal((await get(r)).status, 200);
    assert.deepEqual(seen[0]?.value, { a: 1 });
    assert.equal(seen[0]?.mediaType, "application/vnd.x+json");
  });

  it("F7: an illegal stored type is shown as the type the server sends", async () => {
    const rec = recorder();
    const r = composeRig({ siteChecks: [under("/", rec.check)] });
    await putRaw(r, PICK, {
      declarations: { kind: "function", produces: "text/plain\nx" },
      policy: { execute: ["public"] },
      src: JSON.stringify([["out", "a"]]),
    });
    const res = await get(r);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/octet-stream");
    assert.equal(rec.seen[0]?.mediaType, "application/octet-stream");
  });

  it("F8: strings are decoded, member names included, numbers not", async () => {
    const out = '{"\\u0062ad":"w\\u006frd","n":7,"m":[8,"x"]}';
    const { r, seen } = await world(true, out);
    assert.equal(await (await get(r)).text(), out);
    assert.deepEqual([...(seen[0]?.strings ?? [])].sort(), ["bad", "m", "n", "word", "x"]);
  });
});

describe("an answer that is not the JSON it declares (F9, Q5)", () => {
  const cases: [string, Uint8Array][] = [
    ["invalid UTF-8", new Uint8Array([0x22, 0xff, 0x22])],
    ["a byte order mark", enc("\u{feff}1")],
    ["a repeated member", enc(`{"a":1,"a":2}`)],
    ["an escaped lone surrogate", enc('"\\ud800"')],
    ["a number outside binary64", enc("1e400")],
    ["two values", enc("1 2")],
    ["no bytes", new Uint8Array()],
    ["65 levels", enc(`${"[".repeat(65)}${"]".repeat(65)}`)],
  ];
  for (const [label, out] of cases) {
    it(`${label}: refused before any check`, async () => {
      const { r, seen } = await world();
      answers(r, out);
      await refusedResult(await get(r), ":pick");
      assert.equal(seen.length, 0, "the check is not called");
    });
  }

  it("an integer past 2^53 is accepted and sent unchanged", async () => {
    const out = "9007199254740993";
    const { r, seen } = await world(true, out);
    const res = await get(r);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), out);
    assert.equal(seen.length, 1);
  });
});

describe("a check that fails (F10)", () => {
  const BOOM = "boom-kingfisher";
  const failing: [string, () => unknown][] = [
    [
      "throws",
      () => {
        throw new Error(`${BOOM}\nforged`);
      },
    ],
    ["returns undefined", () => undefined],
    ["returns 1", () => 1],
    ['returns "true"', () => "true"],
    ["returns a resolved promise", () => Promise.resolve(true)],
    ["returns a rejected promise", () => Promise.reject(new Error(`${BOOM}\nforged`))],
  ];
  for (const [label, check] of failing) {
    it(`${label}: 500 internal, one log line, nothing of the exception in the body`, async (t) => {
      const log = t.mock.method(console, "error", () => {});
      const unhandled = noUnhandled(t);
      const { r, seen } = await world(check);
      const res = await get(r);
      const sent = await res.clone().text();
      const body = await verbProblem(res, 500, "internal", ":pick");
      assert.equal(body.detail, CHECK_FAILED);
      assert.ok(!sent.includes(BOOM) && !sent.includes(MARKER), sent);
      assert.equal(seen.length, 1);
      await unhandled.check();
      assert.equal(log.mock.callCount(), 1);
      const line = log.mock.calls[0]?.arguments.map(String).join(" ") ?? "";
      // the exception is written as a JSON string, so its text cannot start a line of its own
      assert.ok(!line.includes("\n"), line);
      if (label === "throws") assert.ok(line.includes(`${BOOM}\\nforged`), line);
    });
  }
});

describe("the log line of a failed hook (F10)", () => {
  it("is capped, and escapes what could start a line", async (t) => {
    const log = t.mock.method(console, "error", () => {});
    const breaks = "\u{7f}\u{85}\u{9b}\u{2028}\u{2029}";
    assert.equal(breaks.length, 5);
    const r = await checkedRig([
      under("/", () => {
        throw new Error(`${breaks}${"x".repeat(10_000)}`);
      }),
    ]);
    await verbProblem(await get(r), 500, "internal", ":pick");
    assert.equal(log.mock.callCount(), 1);
    const line = String(log.mock.calls[0]?.arguments[0]);
    const quoted = line.slice(line.indexOf("failed: ") + "failed: ".length);
    assert.ok(quoted.length <= 4096, `${quoted.length} characters`);
    assert.ok(quoted.length > 1000, "the exception is there");
    assert.equal(typeof JSON.parse(quoted), "string");
    assert.doesNotMatch(line, /[\n\r\u{7f}-\u{9f}\u{2028}\u{2029}]/u);
    for (const hex of ["007f", "0085", "009b", "2028", "2029"]) {
      assert.ok(quoted.includes(`\\u${hex}`), `\\u${hex} is written out`);
    }
  });

  it("a fault while judging itself is 500 internal, logged, with nothing of the answer", async (t) => {
    const log = t.mock.method(console, "error", () => {});
    const { r, seen } = await world(true, `{"${MARKER}":1}`);
    // No hook runs inside the parse, so the fault is planted in what walks the parsed value.
    const real = Object.freeze;
    let faults = 0;
    t.mock.method(Object, "freeze", (o: unknown) => {
      if (typeof o === "object" && o !== null && Object.hasOwn(o, MARKER)) {
        faults++;
        throw new Error("planted");
      }
      return real(o);
    });
    const res = await get(r);
    const sent = await res.clone().text();
    assert.ok(faults > 0, "the planted fault fired");
    assert.equal((await verbProblem(res, 500, "internal", ":pick")).detail, CHECK_FAILED);
    assert.ok(!sent.includes(MARKER), sent);
    assert.equal(log.mock.callCount(), 1);
    assert.equal(seen.length, 0);
  });
});

describe("a check cannot change what is sent or judged (F11)", () => {
  it("writing into bytes reaches neither the answer nor the next check", async () => {
    let wrote = false;
    const second = recorder();
    const first = (result: SiteResult) => {
      result.bytes.fill(0x58);
      wrote = true;
      return true;
    };
    const r = await checkedRig([under("/", first), under("/", second.check)]);
    const res = await get(r);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), ANSWER);
    assert.ok(wrote, "the first check ran");
    assert.deepEqual(second.seen[0]?.bytes, enc(ANSWER));
  });

  it("assigning into value throws, so the answer is 500", async (t) => {
    t.mock.method(console, "error", () => {});
    let tried = false;
    const { r } = await world((result: SiteResult) => {
      tried = true;
      (result.value as { a: { n: number } }).a.n = 2;
      return true;
    }, `{"a":{"n":1}}`);
    const res = await get(r);
    await verbProblem(res, 500, "internal", ":pick");
    assert.ok(tried, "the check ran");
  });
});

describe("a check and the time limit (F12)", () => {
  // past the default wall limit of a verb, well inside the request's
  const LATE = 2001;

  it("an acceptance that comes late is 504", async (t: TestContext) => {
    let calls = 0;
    let c: ReturnType<typeof clock> | undefined;
    const { r } = await world(() => {
      calls++;
      void c?.skew(LATE);
      return true;
    });
    c = clock(t);
    await verbProblem(await get(r), 504, "timeout", ":pick");
    assert.equal(calls, 1);
  });

  it("a malformed JSON answer that is already late is 504", async (t: TestContext) => {
    const { r, seen } = await world();
    const c = clock(t);
    r.stub.handler = () => {
      void c.skew(LATE);
      return outOk("{");
    };
    await verbProblem(await get(r), 504, "timeout", ":pick");
    assert.equal(seen.length, 0);
  });

  it("a malformed JSON answer that becomes late while it is read is 504", async (t: TestContext) => {
    const { r, seen } = await world();
    const c = clock(t);
    const answer = `{"${MARKER}":`;
    const real = TextDecoder.prototype.decode;
    let slow = 0;
    t.mock.method(TextDecoder.prototype, "decode", function (this: TextDecoder, ...a: unknown[]) {
      const text = Reflect.apply(real, this, a) as string;
      if (text === answer) {
        slow++;
        void c.skew(LATE);
      }
      return text;
    });
    answers(r, enc(answer));
    const res = await get(r);
    assert.ok(slow > 0, "the answer was decoded under the mock");
    await verbProblem(res, 504, "timeout", ":pick");
    assert.equal(seen.length, 0);
  });

  it("no check runs once the limit has passed", async (t: TestContext) => {
    const { r, seen } = await world();
    const c = clock(t);
    r.stub.handler = () => {
      void c.skew(LATE);
      return outOk(ANSWER);
    };
    await verbProblem(await get(r), 504, "timeout", ":pick");
    assert.equal(seen.length, 0);
  });
});

describe("composition", () => {
  // The child alone is covered, so what a parent makes of its refusal is the parent's own answer.
  async function refusingChild() {
    const rec = recorder(false);
    let caught: unknown;
    const calls = [{ route: PICK, kind: "function" }];
    type C = { compose(route: string): Promise<Uint8Array> };
    const r = composeRig({
      siteChecks: [atRoute(PICK, rec.check)],
      nativeVerbs: [
        nativeFn(
          "host:catch",
          async (c: C) => {
            try {
              return await c.compose(PICK);
            } catch (e) {
              caught = (e as { code?: unknown }).code;
              return enc(`"caught"`);
            }
          },
          { calls },
        ),
        nativeFn("host:pass", (c: C) => c.compose(PICK), { calls }),
      ],
    });
    await fn(r, PICK, [["out", ANSWER]]);
    await fn(r, "club:catch", [["call", PICK, { mode: "catch" }]], [PICK]);
    await fn(r, "club:pass", [["call", PICK]], [PICK]);
    return { r, seen: rec.seen, caught: () => caught };
  }

  it("F13: a script parent that catches the refusal answers for itself", async () => {
    const { r, seen } = await refusingChild();
    const res = await get(r, "club:catch");
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "caught:result-refused");
    assert.deepEqual(
      r.stub.caught.map((c) => c.code),
      ["result-refused"],
    );
    assert.equal(seen.length, 1);
  });

  it("F13: a script parent that passes it on is 422", async () => {
    const { r, seen } = await refusingChild();
    await refusedResult(await get(r, "club:pass"), ":pass");
    assert.equal(seen.length, 1);
  });

  it("F13: a native parent catches it or passes it on the same way", async () => {
    const { r, seen, caught } = await refusingChild();
    const res = await get(r, "host:catch");
    assert.equal(res.status, 200);
    assert.equal(await res.text(), `"caught"`);
    assert.equal(caught(), "result-refused");
    await refusedResult(await get(r, "host:pass"), ":pass");
    assert.equal(seen.length, 2);
  });

  it("F14: a child called twice is checked twice", async () => {
    const rec = recorder();
    const r = await checkedRig([atRoute(PICK, rec.check)]);
    await fn(r, "club:twice", [["call", PICK, { times: 2 }]], [PICK]);
    assert.equal((await get(r, "club:twice")).status, 200);
    assert.equal(rec.seen.length, 2);
  });
});

describe("every way in (F15)", () => {
  it("a native function is checked like an uploaded one", async () => {
    const { check, seen } = recorder(false);
    const r = rig({
      siteChecks: [under("/", check)],
      nativeVerbs: [nativeFn("host:say", () => enc(ANSWER))],
    });
    await refusedResult(await r.call("GET", "/host:say", { as: "alice" }), ":say");
    assert.equal(seen.length, 1);
  });

  it("core.invoke", async () => {
    const { check, seen } = recorder(false);
    const r = await checkedRig([under("/", check)]);
    const out = await r.core.invoke(PICK, new Uint8Array(), { principal: who("alice") });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.deepEqual(!out.ok && [out.status, out.code], [422, "result-refused"]);
    assert.equal(seen.length, 1);
  });

  it("call_function over MCP", async () => {
    const { check, seen } = recorder(false);
    const r = await checkedRig([under("/", check)], ANSWER, { mcp: true });
    const res = await r.core.fetch(
      new Request(`http://localhost${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "call_function", arguments: { route: PICK } },
        }),
      }),
      {},
      null,
    );
    const sent = await res.text();
    const { result } = JSON.parse(sent) as {
      result: { isError?: boolean; structuredContent?: { restact_code?: string } };
    };
    assert.equal(result.isError, true, sent);
    assert.equal(result.structuredContent?.restact_code, "result-refused");
    assert.ok(!sent.includes(MARKER), sent);
    assert.equal(seen.length, 1);
  });
});

describe("accessors (F16)", () => {
  for (const name of ["get", "list"]) {
    it(`a bare GET and HEAD that :${name} answers are checked under the :get route`, async (t) => {
      t.mock.method(console, "warn", () => {});
      const rec = recorder();
      const r = composeRig({
        accessors: { implicitBinding: "allow" },
        objectBinding: "implicit",
        siteChecks: [atRoute("pets:get", rec.check)],
      });
      await seed(r.inner, "/pets/fido", { policy: { read: ["public"] } });
      await fn(r, `pets/fido:${name}`, [["out", ANSWER]], [], "exec=public");
      for (const [i, method] of ["GET", "HEAD"].entries()) {
        const res = await r.call(method, "/pets/fido", { as: "alice" });
        assert.equal(res.status, 200);
        assert.equal(r.stub.calls.length, i + 1, "the accessor answered, not storage");
        assert.equal(rec.seen.length, i + 1, `${method} is checked once`);
      }
      assert.deepEqual(
        rec.seen.map((s) => s.route),
        [`pets/fido:${name}`, `pets/fido:${name}`],
      );
    });
  }
});

describe("kinds the site skips (F17)", () => {
  const ACT = "club/rules:act";
  const PAGE = "club/rules:page";
  const world = async (siteChecks?: unknown[]) => {
    const r = composeRig({ httpVerbs: {}, ...(siteChecks ? { siteChecks } : {}) });
    await act(r, ACT, [["out", MARKER]]);
    await fn(
      r,
      PAGE,
      [
        ["res", "type", "text/html"],
        ["out", MARKER],
      ],
      [],
      "http=true&produces=text%2Fhtml",
    );
    await fn(r, PICK, [["out", ANSWER]]);
    return r;
  };
  const answersOf = async (r: CRig) => [
    await snapshot(await r.call("POST", `/${ACT}`, { as: "alice", body: "x" })),
    await snapshot(await get(r, PAGE)),
  ];
  // F18 marks a covered POST private, so that one field is left out of the comparison.
  const unmarked = (list: Awaited<ReturnType<typeof answersOf>>) =>
    list.map((s) => ({ ...s, headers: s.headers.filter(([k]) => k !== "cache-control") }));

  it("an action and an HTTP verb answer as they do without the option", async () => {
    const rec = recorder(false);
    const without = await answersOf(await world());
    const withCheck = await answersOf(await world([under("/", rec.check, SKIP_HTTP)]));
    assert.deepEqual(
      without.map((s) => s.status),
      [200, 200],
    );
    assert.deepEqual(unmarked(withCheck), unmarked(without));
    assert.equal(rec.seen.length, 0);
  });

  it("control: the same registration does check a function", async () => {
    const rec = recorder(false);
    const r = await world([under("/", rec.check, SKIP_HTTP)]);
    await refusedResult(await get(r), ":pick");
    assert.equal(rec.seen.length, 1);
  });
});

describe("Cache-Control (F18, Q8)", () => {
  const requests = (scope: string): [string, string, number][] => [
    ["POST", `/${scope}/rules:act`, 200],
    ["POST", `/${scope}/rules:nothing`, 404],
    ["POST", `/${scope}/rules:pick`, 405],
  ];
  const world = async (siteChecks?: unknown[]) => {
    const r = composeRig(siteChecks ? { siteChecks } : {});
    for (const scope of ["club", "open"]) {
      await act(r, `${scope}/rules:act`, [["out", "done"]]);
      await fn(r, `${scope}/rules:pick`, [["out", ANSWER]]);
    }
    return r;
  };
  const ask = (r: CRig, method: string, path: string) =>
    r.call(method, path, { as: "alice", body: "x" });

  it("every answer of a covered address is private", async () => {
    const r = await world([under("club", () => true)]);
    for (const [method, path, status] of requests("club")) {
      const res = await ask(r, method, path);
      assert.equal(res.status, status, path);
      assert.ok(isPrivate(res), `${path}: ${res.headers.get("cache-control")}`);
    }
  });

  it("an uncovered address answers as it did", async () => {
    const without = await world();
    const withCheck = await world([under("club", () => true)]);
    for (const [method, path, status] of requests("open")) {
      const a = await snapshot(await ask(without, method, path));
      assert.equal(a.status, status, path);
      assert.deepEqual(await snapshot(await ask(withCheck, method, path)), a, path);
    }
  });
});

describe("what else is judged as a function", () => {
  it("a stored kind this core does not know", async () => {
    const rec = recorder(false);
    const r = composeRig({ siteChecks: [under("/", rec.check)] });
    await putRaw(r, PICK, {
      declarations: { kind: "banana" },
      src: JSON.stringify([["out", ANSWER]]),
    });
    await refusedResult(await r.call("POST", `/${PICK}`, { as: "alice", body: "x" }), ":pick");
    assert.equal(rec.seen.length, 1);
  });

  it("a component's output", async () => {
    const rec = recorder(false);
    const r = wasmRig({ siteChecks: [under("/", rec.check, SKIP_HTTP)] });
    r.wasm.run = () => ({ ok: true, value: enc(ANSWER) });
    const res = await deployWasm(r, PICK, { kind: "function" });
    assert.equal(res.status, 201, await res.clone().text());
    await refusedResult(await r.call("GET", `/${PICK}`, { as: "alice" }), ":pick");
    assert.equal(r.wasm.invokes.length, 1, "the component ran");
    assert.equal(rec.seen.length, 1);
  });
});

// Until preparation is built, a covered call is refused outright (ADR 0049 section 7).
describe("a call that a prepare covers", () => {
  it("is 422, and neither the hook nor the guest runs", async () => {
    let hooks = 0;
    const prepare = () => {
      hooks++;
      return { accept: () => true };
    };
    const r = await checkedRig([{ route: PICK, prepare }]);
    await refusedResult(await get(r), ":pick");
    assert.equal(hooks, 0);
    assert.equal(r.stub.calls.length, 0);
    await fn(r, "open:pick", [["out", ANSWER]]);
    assert.equal((await get(r, "open:pick")).status, 200, "control: an uncovered call runs");
    assert.equal(r.stub.calls.length, 1);
  });
});

describe("the caller (F19)", () => {
  it("is the original principal below a parent that runs as its owner, and a copy", async () => {
    const seen: unknown[] = [];
    let cleared = 0;
    const check = (result: SiteResult) => {
      const { sub, roles, claims } = result.caller;
      seen.push({ sub, roles: [...roles], claims: [...claims] });
      try {
        (claims as Map<string, string>).clear();
        cleared++;
      } catch {
        // a host may hand over claims that refuse the write
      }
      return true;
    };
    const r = composeRig({
      siteChecks: [atRoute(PICK, check)],
      runsAsOwner: true,
      objectBinding: "implicit",
    });
    await fn(r, PICK, [["out", ANSWER]]);
    await act(
      r,
      "club:run",
      [
        ["call", PICK],
        ["call", PICK],
        ["out", "done"],
      ],
      [PICK],
      "runs_as=owner&exec=public",
    );
    const claims = { email: "bob@example.test" };
    const res = await r.call("POST", "/club:run", {
      as: { sub: "bob", roles: ["member"], claims },
      body: "x",
    });
    assert.equal(res.status, 200, await res.clone().text());
    const bob = { sub: "bob", roles: ["member"], claims: Object.entries(claims) };
    assert.deepEqual(seen, [bob, bob]);
    assert.equal(cleared, 2, "the check did write into what it was given");
  });
});

describe("authorization comes first (F20)", () => {
  const world = async (siteChecks?: unknown[]) => {
    const r = composeRig(siteChecks ? { siteChecks } : {});
    await fn(r, PICK, [["out", ANSWER]], [], "exec=owner");
    return r;
  };
  const refusals = async (r: CRig) => [
    await snapshot(await r.call("GET", `/${PICK}`, { as: "bob" })),
    await snapshot(await r.call("GET", "/club/rules:nothing", { as: "alice" })),
  ];

  it("403 and 404 are as they were, and no check runs", async () => {
    const rec = recorder(false);
    const without = await refusals(await world());
    assert.deepEqual(
      without.map((s) => s.status),
      [403, 404],
    );
    assert.deepEqual(await refusals(await world([under("/", rec.check)])), without);
    assert.equal(rec.seen.length, 0);
  });

  it("control: the same registration checks a caller who may run the verb", async () => {
    const rec = recorder(false);
    await refusedResult(await get(await world([under("/", rec.check, SKIP)])), ":pick");
    assert.equal(rec.seen.length, 1);
  });
});

describe("the output cap (F21, C2)", () => {
  it("12 MiB is checked and sent; one byte more is 500", async () => {
    let calls = 0;
    const r = composeRig({
      siteChecks: [
        under("/", () => {
          calls++;
          return true;
        }),
      ],
    });
    await fn(r, PICK, [["out", ""]], [], "produces=text%2Fplain");
    const out = new Uint8Array(MAX_INPUT + 1).fill(0x78);

    answers(r, out.subarray(0, MAX_INPUT));
    const fits = await get(r);
    assert.equal(fits.status, 200);
    assert.equal((await fits.arrayBuffer()).byteLength, MAX_INPUT);
    assert.equal(calls, 1, "the check saw the output at the cap");

    answers(r, out);
    const over = await get(r);
    // the status is asserted first, so a failure does not print 12 MiB
    assert.equal(over.status, 500);
    assert.equal((await verbProblem(over, 500, "internal", ":pick")).detail, NATIVE_TOO_LARGE);
    assert.equal(calls, 1, "no check is shown an output over the cap");
  });
});
