// ADR 0049 section 12: an HTTP verb's answer is judged once as a `response`, before the return at 400 or more and before
// the commit. A refused, failed or late one writes nothing, sends none of the verb's headers and keeps no claim.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_INPUT } from "../src/invoke.ts";
import { calls } from "./compose.helpers.ts";
import { aliceOperator, rig, seed } from "./dataPlane.helpers.ts";
import { answered, answeredAfter, clock, isPending, until } from "./deadline.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem, BASE, outErr, outOk, type StubCall, stubRunner } from "./helpers.ts";
import { who } from "./invoke.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { json, text } from "./object.helpers.ts";
import { backendOf, MOUNTS } from "./secrets.helpers.ts";
import {
  CHECK_FAILED,
  hanging,
  lines,
  logged,
  MARKER,
  RESULT_REFUSED,
  refusedResult,
  type SiteResult,
  SKIP_HTTP,
  under,
} from "./siteChecks.helpers.ts";
import { dep, KEY, putRef } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";

type Rigged = ReturnType<typeof siteRig>;
type Answer = {
  status?: number;
  type?: string;
  fields?: [string, string][];
  body?: string | Uint8Array;
};
type Verb = (c: StubCall) => Answer | Promise<Answer>;
type Over = NonNullable<Parameters<typeof rig>[0]>;

type ResponseImport = {
  setStatus(n: number): void;
  setHeader(name: string, value: string): void;
  setContentType(type: string): void;
};
type ObjectImport = {
  set(name: string, value: unknown): unknown;
  setAt(path: string, name: string, value: unknown): unknown;
};
type Compose = { invoke(route: string, input: Uint8Array, call: { remainingMs: number }): unknown };
type Imports = { response: ResponseImport; object: ObjectImport; compose: Compose };
const imports = (c: StubCall) => c.opts.imports as unknown as Imports;

// A core with HTTP verbs whose stub runner looks the verb up by its source, so a test writes it as a function.
function siteRig(over: Over = {}) {
  const verbs = new Map<string, Verb>();
  const runs: string[] = [];
  const runner = Object.assign(
    stubRunner(async (c) => {
      const verb = verbs.get(c.source);
      if (!verb) return outErr("boom", `no verb ${c.source}`);
      runs.push(c.source);
      const a = await verb(c);
      const res = () => imports(c).response;
      try {
        if (a.status !== undefined) res().setStatus(a.status);
        if (a.type !== undefined) res().setContentType(a.type);
        for (const [k, v] of a.fields ?? []) res().setHeader(k, v);
      } catch {
        // as a verb that catches a refused setter does: the core has recorded it
      }
      return outOk(a.body ?? "");
    }),
    { preempts: true, asyncImports: true, httpFrames: true },
  );
  const r = rig({
    objectBinding: "implicit",
    noAnchors: true,
    operator: aliceOperator,
    httpVerbs: {},
    ...over,
    runner,
  });
  return Object.assign(r, { verbs, runs });
}

type Deploy = { kind?: "action" | "function"; produces?: string; query?: string; http?: boolean };
async function put(r: Rigged, route: string, verb: Verb | Answer, o: Deploy = {}) {
  r.verbs.set(route, typeof verb === "function" ? verb : () => verb);
  const res = await deploy(r, route, {
    as: "alice",
    kind: o.kind ?? "action",
    src: route,
    query: [
      o.http === false ? "" : "http=true",
      `produces=${encodeURIComponent(o.produces ?? "application/json")}`,
      o.query ?? "",
    ]
      .filter(Boolean)
      .join("&"),
  });
  assert.equal(res.status, 201, `deploying ${route}: ${await res.clone().text()}`);
}
const post = (r: Rigged, route = "a/b:h", headers: Record<string, string> = {}) =>
  r.call("POST", `/${route}`, { as: "alice", body: "x", headers });
const get = (r: Rigged, route = "a/b:h", headers: Record<string, string> = {}) =>
  r.call("GET", `/${route}`, { as: "alice", headers });

// A check that keeps what it was given, copied, and answers `verdict`.
function watch(verdict: (r: SiteResult) => unknown = () => true) {
  const seen: (SiteResult & { headersFrozen: boolean })[] = [];
  const check = (result: SiteResult) => {
    seen.push({
      ...result,
      strings: result.strings === null ? null : [...result.strings],
      ...(result.headers ? { headers: { ...result.headers } } : {}),
      headersFrozen: Object.isFrozen(result.headers),
      bytes: new Uint8Array(result.bytes),
    });
    return verdict(result);
  };
  return { check, seen };
}
const noMarker = ({ strings }: SiteResult) => !strings?.some((s) => s.includes(MARKER));
const site = (check: unknown, over: Over = {}) =>
  siteRig({ ...over, siteChecks: [under("a", check)] });

const wire = async (res: Response) => ({
  status: res.status,
  headers: [...res.headers].filter(([k]) => k !== "date").sort(),
  bytes: [...new Uint8Array(await res.arrayBuffer())],
});
const VERB_FIELDS = ["content-disposition", "content-language", "location"];
function noneOfTheVerbs(res: Response) {
  for (const h of VERB_FIELDS) assert.equal(res.headers.get(h), null, `${h} is not sent`);
}
async function refused(res: Response, marker = MARKER) {
  noneOfTheVerbs(res);
  await refusedResult(res, ":h", marker);
}
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const file = (name: string): [string, string] => [
  "Content-Disposition",
  `attachment; filename="${name}"`,
];
const LANG: [string, string] = ["Content-Language", "en,fr"];
const BODY = '{"a":"x","b":["y"]}';

describe("an accepted HTTP answer (H1, Q13)", () => {
  for (const kind of ["action", "function"] as const) {
    it(`an HTTP ${kind} is sent as without the option and judged as a response`, async () => {
      const fields: [string, string][] = [LANG, file("report.txt")];
      // only a function may set Cache-Control
      if (kind === "function") fields.push(["Cache-Control", "no-store"]);
      const call = kind === "function" ? get : post;
      const s = watch();
      const r = site(s.check);
      const plain = siteRig();
      for (const x of [r, plain]) await put(x, "a/b:h", { body: BODY, fields }, { kind });

      const want = await wire(await call(plain));
      assert.equal(want.status, 200);
      assert.deepEqual(await wire(await call(r)), want);

      assert.equal(s.seen.length, 1, "judged once");
      const [one] = s.seen as [(typeof s.seen)[number]];
      assert.equal(one.kind, "response");
      assert.equal(one.route, "a/b:h");
      assert.equal(one.status, 200);
      assert.equal(one.mediaType, "application/json");
      assert.equal(dec(one.bytes), BODY);
      assert.deepEqual(one.value, { a: "x", b: ["y"] });
      assert.ok(!("code" in one), "a response has no code");
      const headers: Record<string, string> = {
        "content-language": "en, fr",
        "content-disposition": 'attachment; filename="report.txt"',
        ...(kind === "function" ? { "cache-control": "no-store" } : {}),
      };
      assert.deepEqual(one.headers, headers);
      assert.ok(one.headersFrozen, "headers is frozen");
      assert.deepEqual(one.strings, ["a", "x", "b", "y", ...Object.values(headers)]);
    });
  }

  it("the decoded name of an encoded filename* comes after every header value", async () => {
    const s = watch();
    const r = site(s.check);
    await put(r, "a/b:h", {
      body: '"x"',
      fields: [["Content-Disposition", "attachment; filename*=UTF-8''%C3%A9.txt"], LANG],
    });
    assert.equal((await post(r)).status, 200);
    assert.equal(s.seen.length, 1, "judged");
    assert.deepEqual(s.seen[0]?.strings, [
      "x",
      "attachment; filename*=UTF-8''%C3%A9.txt",
      "en, fr",
      "é.txt",
    ]);
  });

  it("the decoded name of an inline filename* is there too", async () => {
    const s = watch();
    const r = site(s.check);
    await put(r, "a/b:h", {
      body: '"x"',
      fields: [["Content-Disposition", "inline; filename*=UTF-8''%C3%A9.txt"]],
    });
    assert.equal((await post(r)).status, 200);
    assert.equal(s.seen[0]?.strings?.at(-1), "é.txt");
  });

  it("the type is the one the verb set, not the one it was deployed with", async () => {
    const s = watch();
    const r = site(s.check);
    await put(
      r,
      "a/b:h",
      { type: "text/html", body: "<p>x</p>" },
      { produces: "text/plain", query: "http_produces=text%2Fhtml" },
    );
    const res = await post(r);
    assert.equal(res.status, 200, await res.clone().text());
    const sent = res.headers.get("content-type");
    assert.match(sent ?? "", /^text\/html/);
    assert.equal(s.seen[0]?.mediaType, sent);
    assert.ok(!("value" in (s.seen[0] as object)), "no value");
  });

  it("a forced attachment is shown as it is sent", async () => {
    const s = watch();
    const r = site(s.check);
    await put(
      r,
      "a/b:h",
      { body: "<svg/>", fields: [["Content-Disposition", 'inline; filename="a.svg"']] },
      { produces: "image/svg+xml" },
    );
    const sent = (await post(r)).headers.get("content-disposition");
    assert.equal(sent, 'attachment; filename="a.svg"');
    assert.equal(s.seen[0]?.headers?.["content-disposition"], sent);
  });

  it("a field set twice is judged with the value that is sent", async () => {
    const s = watch();
    const r = site(s.check);
    await put(r, "a/b:h", {
      body: '"x"',
      fields: [
        ["Content-Language", "de"],
        ["content-language", "en"],
      ],
    });
    const res = await post(r);
    assert.equal(res.headers.get("content-language"), "en");
    assert.equal(s.seen.length, 1, "judged");
    assert.deepEqual(s.seen[0]?.headers, { "content-language": "en" });
    assert.deepEqual(s.seen[0]?.strings, ["x", "en"]);
  });

  it("a filename* that does not decode is an error the host raised, judged as one", async () => {
    const s = watch();
    const r = site(s.check);
    await put(r, "a/b:h", {
      body: '"x"',
      fields: [["Content-Disposition", "attachment; filename*=UTF-8''%FF"]],
    });
    await assertProblem(await post(r), 500, "invalid-verb-response");
    assert.deepEqual(
      s.seen.map((x) => [x.kind, x.code]),
      [["error", "invalid-verb-response"]],
    );
  });
});

describe("the marker anywhere the verb chooses (H2, Q13)", () => {
  // The last word is in no header as sent, only in the name the server decodes.
  const cases: [string, string, Deploy, (word: string) => Answer][] = [
    ["in the body", MARKER, {}, (w) => ({ body: JSON.stringify(w), fields: [LANG] })],
    ["in filename", MARKER, {}, (w) => ({ body: '"x"', fields: [LANG, file(w)] })],
    [
      "in an encoded filename*",
      "plövér",
      {},
      (w) => ({
        body: '"x"',
        fields: [
          LANG,
          ["Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(w)}`],
        ],
      }),
    ],
    [
      "in Location with 303",
      MARKER,
      { query: "redirects=same-origin" },
      (w) => ({ status: 303, fields: [LANG, ["Location", `/${w}`]] }),
    ],
  ];
  for (const [label, marker, o, answer] of cases) {
    it(`${label} is refused, with none of the verb's headers`, async () => {
      let asked = 0;
      const r = site(({ strings }: SiteResult) => {
        asked++;
        return !strings?.some((s) => s.includes(marker));
      });
      await put(r, "a/b:h", answer("heron"), o);
      const control = await post(r);
      assert.ok(control.status < 400, await control.clone().text());
      assert.equal(control.headers.get("content-language"), "en, fr", "control: sent");
      r.verbs.set("a/b:h", () => answer(marker));
      await refused(await post(r), marker);
      assert.equal(asked, 2);
    });
  }
});

describe("an answer of 400 or more (H3)", () => {
  for (const status of [404, 422]) {
    it(`${status} is judged: refused with the marker, else its own status and body`, async () => {
      const s = watch(noMarker);
      const r = site(s.check);
      await put(r, "a/b:h", { status, body: '"gone"', fields: [LANG] });
      const res = await post(r);
      assert.equal(res.status, status);
      assert.equal(await res.text(), '"gone"');
      assert.equal(res.headers.get("content-language"), "en, fr");
      assert.deepEqual(
        s.seen.map((x) => [x.kind, x.status]),
        [["response", status]],
      );
      r.verbs.set("a/b:h", () => ({ status, body: JSON.stringify(MARKER), fields: [LANG] }));
      await refused(await post(r));
    });
  }
});

describe("an answer without a body (H4, Q11)", () => {
  const cases: [string, Deploy, Answer, Record<string, string>][] = [
    ["204", {}, { status: 204 }, {}],
    ["202", {}, { status: 202, fields: [LANG] }, { "content-language": "en, fr" }],
    [
      "303",
      { query: "redirects=same-origin" },
      { status: 303, fields: [["Location", "/heron"]] },
      { location: "/heron" },
    ],
    ["204 of a type that is not text", { produces: "image/png" }, { status: 204 }, {}],
  ];
  for (const [label, o, answer, headers] of cases) {
    it(`${label} is judged with no value and sent as set`, async () => {
      const s = watch();
      const r = site(s.check);
      const plain = siteRig();
      for (const x of [r, plain]) await put(x, "a/b:h", answer, o);
      const want = await wire(await post(plain));
      assert.equal(want.status, answer.status);
      assert.deepEqual(await wire(await post(r)), want);
      assert.equal(s.seen.length, 1);
      const [one] = s.seen as [(typeof s.seen)[number]];
      assert.equal(one.kind, "response");
      assert.equal(one.status, answer.status);
      assert.ok(!("value" in one), "no value");
      assert.equal(one.bytes.length, 0);
      assert.deepEqual(one.headers, headers);
      assert.deepEqual(one.strings, Object.values(headers));
    });
  }
});

describe("a body that is not UTF-8 text (H5, Q14)", () => {
  const cases: [string, string, Uint8Array][] = [
    ["image/png bytes", "image/png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00])],
    ["text in another charset", "text/plain; charset=iso-8859-1", new Uint8Array([0x68, 0x69])],
  ];
  for (const [label, produces, body] of cases) {
    it(`${label}: strings is null and the file name is in headers`, async () => {
      const s = watch((x) => !x.headers?.["content-disposition"]?.includes(MARKER));
      const r = site(s.check);
      await put(r, "a/b:h", { body, fields: [file("heron")] }, { produces });
      const res = await post(r);
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), body);
      assert.equal(s.seen.length, 1, "judged");
      assert.equal(s.seen[0]?.strings, null);
      assert.equal(s.seen[0]?.headers?.["content-disposition"], file("heron")[1]);
      r.verbs.set("a/b:h", () => ({ body, fields: [file(MARKER)] }));
      await refused(await post(r));
      assert.equal(s.seen[1]?.strings, null);
    });
  }
});

describe("what a response may not be (H6)", () => {
  for (const status of [200, 422]) {
    it(`a JSON type with malformed bytes at ${status} is refused without a check`, async () => {
      const s = watch();
      const r = site(s.check);
      await put(r, "a/b:h", { status, body: "0", fields: [LANG] });
      assert.equal((await post(r)).status, status);
      for (const body of [`["${MARKER}",`, `{"a":1,"a":"${MARKER}"}`]) {
        r.verbs.set("a/b:h", () => ({ status, body, fields: [LANG] }));
        await refused(await post(r));
      }
      assert.equal(s.seen.length, 1, "only the control was checked");
    });
  }

  for (const status of [200, 404]) {
    it(`a body one byte over 12 MiB at ${status} is 500 internal without a check`, async () => {
      let asked = 0;
      // the time is long, so a slow machine cannot turn the answer into a 504
      const r = site(
        () => {
          asked++;
          return true;
        },
        { siteCheckTimeMs: 30_000 },
      );
      const o = { produces: "text/plain" };
      await put(r, "a/b:h", { status, body: new Uint8Array(MAX_INPUT).fill(97) }, o);
      const at = await post(r);
      assert.equal(at.status, status, "control: the cap itself passes");
      assert.equal((await at.arrayBuffer()).byteLength, MAX_INPUT);
      assert.equal(asked, 1);
      const over = new Uint8Array(MAX_INPUT + 1).fill(97);
      r.verbs.set("a/b:h", () => ({ status, body: over, fields: [LANG] }));
      const res = await post(r);
      noneOfTheVerbs(res);
      await assertProblem(res, 500, "internal");
      assert.equal(asked, 1);
    });
  }
});

const WRITTEN = ["/a/b", "/x/y", "/x/z"];
const OPEN = { read: ["public"], write: ["public"] };
// The verb writes its own object and two others before it answers.
const writing =
  (answer: Answer): Verb =>
  async (c) => {
    const o = imports(c).object;
    await o.set("k", text("v"));
    await o.setAt("/x/y", "k", text("v"));
    await o.setAt("/x/z", "n", json("1"));
    return answer;
  };
const WRITER: Answer = { body: '"done"', fields: [LANG] };
async function seedWritten(r: Rigged) {
  for (const path of WRITTEN) {
    await seed(r.inner, path, { owner: "alice", policy: OPEN, members: {} });
  }
}
async function writer(check: unknown, over: Over = {}, o: Deploy = {}) {
  const r = site(check, over);
  await seedWritten(r);
  await put(r, "a/b:h", writing(WRITER), o);
  r.spy.calls.length = 0;
  return r;
}
const stored = (r: Rigged) =>
  Promise.all(WRITTEN.map(async (p) => (await r.inner.getObject(p))?.members));
const ALL = [{ k: "v" }, { k: "v" }, { n: 1 }];
async function nothingWritten(r: Rigged) {
  assert.deepEqual(await stored(r), [{}, {}, {}]);
  assert.ok(!r.spy.calls.includes("putObject"), "no write was issued");
}

describe("the verb's writes follow the decision (H7)", () => {
  it("accepted: all three are written", async () => {
    const s = watch();
    const r = await writer(s.check);
    assert.equal((await post(r)).status, 200);
    assert.deepEqual(await stored(r), ALL);
    assert.equal(s.seen.length, 1);
  });

  it("refused: none", async () => {
    const r = await writer(() => false);
    await refused(await post(r), "done");
    await nothingWritten(r);
  });

  it("the check throws: 500 and none", async (t) => {
    const log = logged(t);
    const r = await writer(() => {
      throw new Error("model down");
    });
    const res = await post(r);
    noneOfTheVerbs(res);
    const body = await assertProblem(res, 500, "internal");
    assert.equal(body.detail, CHECK_FAILED);
    await nothingWritten(r);
    assert.equal(lines(log).length, 1);
  });

  it("the check hangs: 504 and none", async (t) => {
    logged(t);
    const h = hanging();
    const r = await writer(h.check);
    const c = clock(t);
    const res = post(r);
    await until(() => h.calls.length === 1, "the check");
    await c.advance(2000);
    const late = await answered(res);
    noneOfTheVerbs(late);
    await assertProblem(late, 504, "timeout");
    await nothingWritten(r);
  });
});

describe("judging that uses the site's extra time (H8)", () => {
  it("a check past the frame's own limit still has every write land", async (t) => {
    const h = hanging();
    const r = await writer(h.check, { siteCheckTimeMs: 5000 }, { query: "wall_ms=1000" });
    const c = clock(t);
    const res = post(r);
    await until(() => h.calls.length === 1, "the check");
    await c.advance(1500);
    assert.ok(await isPending(res), "the request waits for the check");
    h.calls[0]?.(true);
    const out = await answeredAfter(res);
    assert.equal(out.status, 200, await out.clone().text());
    assert.deepEqual(await stored(r), ALL);
  });
});

describe("the tag of an HTTP function (H9)", () => {
  async function tagged() {
    const rule = { allow: true };
    const r = site(() => rule.allow);
    await put(r, "a/b:h", { body: JSON.stringify(MARKER), fields: [LANG] }, { kind: "function" });
    const first = await get(r);
    assert.equal(first.status, 200, await first.clone().text());
    const tag = first.headers.get("etag") as string;
    assert.ok(tag, "an accepted answer has a tag");
    const again = await get(r, "a/b:h", { "if-none-match": tag });
    assert.equal(again.status, 304, "control: the rule unchanged");
    rule.allow = false;
    return { r, tag };
  }

  it("HEAD of a refused answer is 422 without a body", async () => {
    const { r } = await tagged();
    const head = await r.call("HEAD", "/a/b:h", { as: "alice" });
    assert.equal(head.status, 422);
    assert.equal(head.headers.get("etag"), null);
    assert.equal(await head.text(), "");
    noneOfTheVerbs(head);
  });

  it("the old tag after the rule tightened is refused, never 304", async () => {
    const { r, tag } = await tagged();
    for (const value of [tag, "*"]) {
      await refused(await get(r, "a/b:h", { "if-none-match": value }));
    }
  });
});

describe("a parent that composes a refused HTTP child (H10)", () => {
  for (const [status, own] of [
    [200, "ok"],
    [404, "not-found"],
  ] as const) {
    it(`a child that answered ${status} hands the parent result-refused`, async () => {
      const rule = { allow: true };
      let asked = 0;
      const r = siteRig({
        siteChecks: [
          under("kid", () => {
            asked++;
            return rule.allow;
          }),
        ],
      });
      await put(r, "kid:h", { status, body: '"ok"' });
      const parent: Verb = async (c) => {
        try {
          const call = { remainingMs: c.opts.deadlineMs as number };
          const out = await imports(c).compose.invoke("kid:h", new Uint8Array(), call);
          return { body: JSON.stringify(JSON.parse(dec(out as Uint8Array))) };
        } catch (e) {
          return { body: JSON.stringify((e as { code: string }).code) };
        }
      };
      await put(r, "p:run", parent, { http: false, query: calls("kid:h") });
      assert.equal(await (await post(r, "p:run")).json(), own, "control: accepted");
      rule.allow = false;
      assert.equal(await (await post(r, "p:run")).json(), "result-refused");
      assert.equal(asked, 2);
    });
  }
});

describe("the other doors (H11)", () => {
  for (const [kind, tool] of [
    ["function", "call_function"],
    ["action", "call_action"],
  ] as const) {
    it(`${tool} over MCP is an error with the code`, async () => {
      const s = watch(noMarker);
      const r = site(s.check, { mcp: true });
      await put(r, "a/b:h", { body: JSON.stringify(MARKER) }, { kind });
      const res = await r.core.fetch(
        new Request(`http://localhost${BASE}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-as": "alice" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: tool, arguments: { route: "a/b:h" } },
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
      assert.equal(s.seen.length, 1);
    });
  }

  it("core.invoke", async () => {
    const s = watch(noMarker);
    const r = site(s.check);
    await put(r, "a/b:h", { body: JSON.stringify(MARKER) });
    const out = await r.core.invoke("a/b:h", new Uint8Array(), { principal: who("alice") });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.deepEqual(!out.ok && [out.status, out.code], [422, "result-refused"]);
    assert.equal(s.seen.length, 1);
  });
});

// A verify-gated verb on an open host, so the anonymous frame may write, with a ledger that records the claim.
async function delivery(check: unknown, answer: Answer = WRITER) {
  const led = recordingLedger({ durable: true });
  const r = site(check, {
    configured: false,
    secrets: { mounts: MOUNTS, backend: backendOf() },
    webhooks: { ledger: led.ledger, audit: () => {} },
  });
  await seedWritten(r);
  await putRef(r);
  r.verbs.set("hook", writing(answer));
  const res = await dep(r, { src: "hook" });
  assert.equal(res.status, 201, await res.clone().text());
  const body = new TextEncoder().encode("payload");
  const t = Math.floor(Date.now() / 1000);
  const headers = {
    "content-type": "application/octet-stream",
    ...signed("github", KEY, body, { t }),
  };
  const send = () => r.call("POST", "/a/b:v", { as: "bob", body, headers });
  r.spy.calls.length = 0;
  return { r, led, send };
}
type Delivery = Awaited<ReturnType<typeof delivery>>;
async function released({ r, led }: Delivery) {
  assert.equal(r.runs.length, 1, "the verb ran");
  assert.equal(led.claims.length, 1);
  assert.equal(led.releases.length, 1, "the claim is released once");
  assert.equal(led.accepts.length, 0);
  await nothingWritten(r);
}

describe("a delivery whose answer does not go out (H12)", () => {
  for (const [label, answer] of [
    ["refused", WRITER],
    ["answering 404 and refused", { ...WRITER, status: 404 }],
  ] as const) {
    it(`${label}: 422, nothing written, the claim released`, async () => {
      const s = watch(() => false);
      const d = await delivery(s.check, answer);
      const res = await d.send();
      noneOfTheVerbs(res);
      const body = await assertProblem(res, 422, "result-refused");
      assert.equal(body.detail, RESULT_REFUSED);
      assert.deepEqual(
        s.seen.map((x) => [x.kind, x.caller.sub]),
        [["response", "bob"]],
      );
      await released(d);
    });
  }

  it("the check throws: 500", async (t) => {
    logged(t);
    const d = await delivery(() => {
      throw new Error("model down");
    });
    const res = await d.send();
    noneOfTheVerbs(res);
    await assertProblem(res, 500, "internal");
    await released(d);
  });

  it("the check hangs: 504", async (t) => {
    logged(t);
    const h = hanging();
    const d = await delivery(h.check);
    const c = clock(t);
    const res = d.send();
    await until(() => h.calls.length === 1, "the check");
    await c.advance(2000);
    const late = await answered(res);
    noneOfTheVerbs(late);
    await assertProblem(late, 504, "timeout");
    await released(d);
  });
});

describe("the same delivery sent again (H13)", () => {
  it("runs again once accepted, and is then a replay the check does not see", async () => {
    const rule = { allow: false };
    const s = watch(() => rule.allow);
    const d = await delivery(s.check);
    assert.equal((await d.send()).status, 422);
    rule.allow = true;
    const second = await d.send();
    assert.equal(second.status, 200, await second.clone().text());
    assert.notEqual(second.headers.get("restact-webhook-replay"), "1");
    assert.equal(d.r.runs.length, 2);
    assert.deepEqual(await stored(d.r), ALL);
    const third = await d.send();
    assert.equal(third.status, 200);
    assert.equal(third.headers.get("restact-webhook-replay"), "1");
    assert.equal(d.r.runs.length, 2);
    assert.equal(s.seen.length, 2, "the duplicate is not judged");
    assert.deepEqual([d.led.claims.length, d.led.accepts.length], [3, 1]);
  });
});

describe("an Idempotency-Key and a refusal (H14)", () => {
  it("runs again after a refusal, then replays without judging", async () => {
    const rule = { allow: false };
    const s = watch(() => rule.allow);
    const led = recordingLedger({ durable: true });
    const r = await writer(s.check, { idempotency: { ledger: led.ledger } });
    const send = () => post(r, "a/b:h", { "idempotency-key": "k-1" });
    await refused(await send(), "done");
    await nothingWritten(r);
    assert.equal(led.releases.length, 1);
    rule.allow = true;
    const second = await send();
    assert.equal(second.status, 200, await second.clone().text());
    const third = await send();
    assert.equal(third.status, 200);
    assert.equal(await third.text(), await second.text());
    assert.equal(r.runs.length, 2, "the repeat did not run");
    assert.equal(s.seen.length, 2, "the replay is not judged");
    assert.equal(led.claims.length, 3);
  });
});

describe("the responses kind in skip (H15)", () => {
  it("a check that skips it is not called, and the answer is sent as set", async () => {
    const s = watch(() => false);
    const r = siteRig({ siteChecks: [under("a", s.check, SKIP_HTTP)] });
    const plain = siteRig();
    const answer = { status: 404, body: JSON.stringify(MARKER), fields: [LANG] };
    for (const x of [r, plain]) await put(x, "a/b:h", answer);
    assert.deepEqual(await wire(await post(r)), await wire(await post(plain)));
    assert.equal(s.seen.length, 0);
  });

  it("an answer that every check skips gets no extra time for its commit", async (t) => {
    // The verb's answer comes 500 ms after its own limit.
    const late = async (over: Over) => {
      const r = siteRig({ siteCheckTimeMs: 5000, ...over });
      await seedWritten(r);
      let pass = async () => {};
      const verb: Verb = async (x) => {
        const a = await writing(WRITER)(x);
        await pass();
        return a;
      };
      await put(r, "a/b:h", verb, { query: "wall_ms=1000" });
      return { r, use: (f: () => Promise<void>) => (pass = f) };
    };
    const s = watch(() => false);
    const skipping = await late({ siteChecks: [under("a", s.check, SKIP_HTTP)] });
    const plain = await late({});
    const c = clock(t);
    const ends = [];
    for (const { r, use } of [skipping, plain]) {
      use(() => c.skew(1500));
      const res = await answeredAfter(post(r));
      ends.push({ status: res.status, stored: await stored(r) });
    }
    assert.equal(ends[1]?.status, 504, "the control: a server with no check");
    assert.deepEqual(ends[0], ends[1]);
    assert.equal(s.seen.length, 0);
  });

  it("a core with httpVerbs starts where a check names actions and not responses", () => {
    siteRig({ siteChecks: [under("/", () => true)] });
  });
});
