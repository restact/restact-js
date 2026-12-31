// ADR 0011 sections 4 to 9, "Invocation, stub": the frame, the request view, the response of a verb. H§ names a section
// of draft-byrd-restact-http-verbs-00.md at restact/restact 254f20b; line numbers are that file's.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calls, prog, type Step } from "./compose.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { type HRig, hput, httpRig, send } from "./http.helpers.ts";
import { putRaw, text, who } from "./invoke.helpers.ts";

const none = (r: HRig) => assert.equal(r.runner.calls.length, 0, "the runner is not called");
const seenOf = (r: HRig) => r.runner.seen;
const code = (e: unknown) => (e as { code?: string }).code;
const msg = (e: unknown) => String((e as { message?: string }).message);
const HTTP = { requestHeaders: [], produces: ["application/octet-stream"], redirects: "none" };

describe("the request view of the root (H§http-request l.368-383, ADR section 4)", () => {
  it("reads a declared field, matches the name case-insensitively and answers none for an absent one", async () => {
    const r = httpRig();
    await hput(
      r,
      "a:v",
      [
        ["req", "header", "Accept"],
        ["req", "header", "x-github-event"],
      ],
      "request_headers=accept,x-github-event",
    );
    const res = await send(r, "POST", "/a:v", [["accept", "text/plain"]]);
    assert.equal(res.status, 200);
    assert.equal(seenOf(r).length, 2, "both imports were reached");
    assert.deepEqual(
      seenOf(r).map((s) => s.value),
      ["text/plain", undefined],
    );
  });

  it("an undeclared name is invalid-input naming request_headers, never none (l.405-406)", async () => {
    const r = httpRig();
    await hput(r, "a:v", [["req", "header", "x-github-delivery"]], "request_headers=accept");
    await send(r, "POST", "/a:v", [["x-github-delivery", "1"]]);
    const [s] = seenOf(r);
    assert.equal(code(s?.error), "invalid-input");
    assert.match(msg(s?.error), /request_headers/);
  });

  it("an undeclared header() the verb catches is no failure: the verb goes on and answers 200", async () => {
    const r = httpRig();
    await hput(
      r,
      "a:v",
      [
        ["req", "header", "x"],
        ["out", "x"],
      ],
      "request_headers=accept",
    );
    assert.equal((await send(r, "POST", "/a:v")).status, 200);
  });

  it("method() is GET, HEAD or POST as sent", async () => {
    const r = httpRig();
    await hput(r, "f:v", [["req", "method"]], "", "function");
    await hput(r, "a:v", [["req", "method"]]);
    await send(r, "GET", "/f:v");
    await send(r, "HEAD", "/f:v");
    await send(r, "POST", "/a:v");
    assert.deepEqual(
      seenOf(r).map((s) => s.value),
      ["GET", "HEAD", "POST"],
    );
  });

  it("a core.invoke call sees no fields and the method of its kind (l.384-390)", async () => {
    const r = httpRig();
    const steps: Step[] = [
      ["req", "method"],
      ["req", "header", "accept"],
    ];
    await hput(r, "f:v", steps, "request_headers=accept", "function");
    await hput(r, "a:v", steps, "request_headers=accept");
    for (const route of ["f:v", "a:v"]) {
      const res = await r.core.invoke(route, new Uint8Array(), { principal: who("alice") });
      assert.equal(res.ok, true, route);
    }
    assert.deepEqual(
      seenOf(r).map((s) => s.value),
      ["GET", undefined, "POST", undefined],
    );
  });
});

describe("request header values (H§http-request l.392-407, ADR section 5)", () => {
  const events = async () => {
    const r = httpRig();
    await hput(
      r,
      "a:v",
      [["req", "header", "x-github-event"]],
      "request_headers=x-github-event,accept",
    );
    return r;
  };
  // H§http-request "Values": Fetch has already combined the field lines, so the repeated-field refusal cannot apply.
  it("X-GitHub-Event on two field lines reaches the verb combined", async () => {
    const r = await events();
    await send(r, "POST", "/a:v", [
      ["x-github-event", "a"],
      ["x-github-event", "b"],
    ]);
    assert.deepEqual(
      seenOf(r).map((s) => s.value),
      ["a, b"],
    );
  });
  it("X-GitHub-Event holding `a, b` on one line reaches the verb as sent", async () => {
    const r = await events();
    const res = await send(r, "POST", "/a:v", [["x-github-event", "a, b"]]);
    assert.equal(res.status, 200);
    assert.deepEqual(
      seenOf(r).map((s) => s.value),
      ["a, b"],
    );
  });
  it("Accept on two lines reaches the verb combined", async () => {
    const r = httpRig();
    await hput(r, "a:v", [["req", "header", "accept"]], "request_headers=accept");
    await send(r, "POST", "/a:v", [
      ["accept", "text/plain"],
      ["accept", "image/png"],
    ]);
    assert.deepEqual(
      seenOf(r).map((s) => s.value),
      ["text/plain, image/png"],
    );
  });
  for (const [name, v] of [
    ["0x01", "a\x01b"],
    ["0xE9", "caf\xe9"],
  ] as const) {
    it(`a value with byte ${name} is 400 and the verb never reads "absent"`, async () => {
      const r = await events();
      await assertProblem(
        await send(r, "POST", "/a:v", [["x-github-event", v]]),
        400,
        "invalid-input",
      );
      none(r);
    });
  }
  it("a caller without execute gets 403 for a bad value, never 400 (ADR 0009 order)", async () => {
    const r = httpRig();
    await hput(r, "a:v", [["out", "x"]], "request_headers=x-github-event");
    const put = await r.call("PUT", "/a:v/policy", {
      as: "alice",
      body: { execute: ["sub:alice"] },
    });
    assert.equal(put.status, 200);
    await assertProblem(
      await send(r, "POST", "/a:v", [["x-github-event", "a, b"]], "bob"),
      403,
      "forbidden",
    );
    none(r);
  });
});

describe("a lowered ceiling (H§http-request l.400-411, ADR section 5 step 1)", () => {
  const decl = (name: string) => ({
    kind: "action",
    httpVerb: { ...HTTP, requestHeaders: [name] },
  });
  it("a declared name no longer in the ceiling is 501 naming the field and httpVerbs.requestHeaders", async () => {
    const r = httpRig({ httpVerbs: { requestHeaders: ["accept"] } });
    await putRaw(r, "a:v", { declarations: decl("x-gone"), src: prog(["out", "x"]) });
    const b = await assertProblem(await send(r, "POST", "/a:v"), 501, "unsupported-feature");
    assert.match(String(b.detail), /x-gone/);
    assert.match(String(b.detail), /httpVerbs\.requestHeaders/);
    none(r);
  });
  it("a name now in the provider's identityFields is 501 naming neither (l.409)", async () => {
    const r = httpRig({ identityFields: ["x-github-event"] });
    await putRaw(r, "a:v", { declarations: decl("x-github-event"), src: prog(["out", "x"]) });
    const b = await assertProblem(await send(r, "POST", "/a:v"), 501, "unsupported-feature");
    assert.doesNotMatch(String(b.detail), /x-github-event|requestHeaders|verb-http-handler/i);
    none(r);
  });
  it("both come after execute, so a caller without it gets 403", async () => {
    for (const r of [
      httpRig({ httpVerbs: { requestHeaders: ["accept"] } }),
      httpRig({ identityFields: ["x-github-event"] }),
    ]) {
      await putRaw(r, "a:v", {
        declarations: decl("x-github-event"),
        policy: { execute: "owner" },
        src: prog(["out", "x"]),
      });
      await assertProblem(await send(r, "POST", "/a:v", [], "bob"), 403, "forbidden");
      none(r);
    }
  });
});

describe("the response a verb sets (H§http-guest l.287-296, ADR sections 4 and 7)", () => {
  it("setStatus(201) with setHeader(Location) answers 201 with Location; the default status is 200", async () => {
    const r = httpRig();
    await hput(r, "a:v", [
      ["res", "status", 201],
      ["res", "field", "Location", "/x"],
      ["out", "made"],
    ]);
    await hput(r, "b:v", [["out", "plain"]]);
    const res = await send(r, "POST", "/a:v");
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("location"), "/x");
    assert.equal(await res.text(), "made");
    assert.equal((await send(r, "POST", "/b:v")).status, 200);
  });

  it("Content-Type is the verb's, else its produces, which a script defaults to application/json, always with nosniff", async () => {
    const r = httpRig();
    await hput(
      r,
      "a:v",
      [
        ["res", "type", "text/plain; charset=utf-8"],
        ["out", "x"],
      ],
      "http_produces=text/plain",
    );
    await hput(r, "b:v", [["out", "x"]], "produces=text/plain");
    await hput(r, "c:v", [["out", "x"]]);
    const ct = async (p: string) => {
      const res = await send(r, "POST", p);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      return res.headers.get("content-type");
    };
    assert.equal(await ct("/a:v"), "text/plain; charset=utf-8");
    assert.equal(await ct("/b:v"), "text/plain");
    assert.equal(await ct("/c:v"), "application/json");
  });

  it("a refused setter followed by a valid return is 500 invalid-verb-response with the first refusal as detail", async () => {
    const r = httpRig();
    await hput(r, "a:v", [
      ["res", "status", 500],
      ["res", "status", 401],
      ["out", "x"],
    ]);
    const b = await assertProblem(await send(r, "POST", "/a:v"), 500, "invalid-verb-response");
    const [first, second] = seenOf(r);
    assert.equal(code(first?.error), "invalid-verb-response");
    assert.notEqual(msg(first?.error), msg(second?.error), "the two refusals differ");
    assert.equal(b.detail, msg(first?.error));
  });
  it("the same followed by a timeout is 504; followed by the verb's own conflict it is 500 invalid-verb-response", async () => {
    const r = httpRig();
    await hput(r, "a:v", [
      ["res", "status", 500],
      ["err", "timeout", "t", true],
    ]);
    await hput(r, "b:v", [
      ["res", "status", 500],
      ["err", "conflict", "c", true],
    ]);
    await assertProblem(await send(r, "POST", "/a:v"), 504, "timeout");
    await assertProblem(await send(r, "POST", "/b:v"), 500, "invalid-verb-response");
  });
  it("a child's timeout passed up does not outrank the parent's refused setter (ADR section 4 step 2)", async () => {
    const r = httpRig();
    await hput(r, "c:v", [["err", "timeout", "t", true]], "", "function");
    await hput(
      r,
      "p:v",
      [
        ["res", "status", 500],
        ["call", "c:v"],
      ],
      calls("c:v"),
      "function",
    );
    await assertProblem(await send(r, "GET", "/p:v"), 500, "invalid-verb-response");
  });
  it("a function with no redirect grant is refused at the Location setter", async () => {
    const r = httpRig();
    await hput(
      r,
      "f:v",
      [
        ["res", "field", "Location", "/x"],
        ["out", "x"],
      ],
      "",
      "function",
    );
    await assertProblem(await send(r, "GET", "/f:v"), 500, "invalid-verb-response");
    assert.equal(code(seenOf(r)[0]?.error), "invalid-verb-response", "the setter threw");
  });

  // H§http-guest: a verb without http holds neither request nor response, so any call of either ends the invocation
  // (trap), whether or not the verb then returns normally.
  for (const [name, step] of [
    ["setStatus", ["res", "status", 200]],
    ["setHeader", ["res", "field", "Content-Language", "en"]],
    ["setContentType", ["res", "type", "text/plain"]],
    ["method", ["req", "method"]],
    ["header", ["req", "header", "accept"]],
  ] as [string, Step][]) {
    it(`${name}() in a verb that is not an HTTP verb is 500 trap, even if the verb returns`, async () => {
      const r = httpRig();
      const { deploy } = await import("./deploy.helpers.ts");
      const src = prog(step, ["out", "x"]);
      assert.equal((await deploy(r, "n:v", { as: "alice", src })).status, 201);
      const b = await assertProblem(await send(r, "POST", "/n:v"), 500, "trap");
      assert.equal(b.detail, "the verb is not an HTTP verb; deploy it with http=true");
      assert.equal(seenOf(r).length, 1, "the call was reached");
    });
  }
  // The control of the traps above: host is ambient, so a verb that is not an HTTP verb reads it (#939).
  it("host.apiRoot() in a verb that is not an HTTP verb answers, and request holds no apiRoot", async () => {
    const r = httpRig();
    const { deploy } = await import("./deploy.helpers.ts");
    const src = prog(["host", "apiRoot"], ["out", "x"]);
    assert.equal((await deploy(r, "n:v", { as: "alice", src })).status, 201);
    const res = await send(r, "POST", "/n:v");
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(seenOf(r), [{ step: "apiRoot", value: `${BASE}/act` }]);
    const imports = r.runner.calls[0]?.opts.imports as Record<string, object>;
    assert.ok(!("apiRoot" in (imports.request ?? {})), "request.apiRoot is gone");
  });
  // A trap is recorded before the deadline (the call is checked first), so it outranks a timeout settled after it.
  it("a recorded trap followed by a minted timeout is 500 trap", async () => {
    const r = httpRig();
    const { deploy } = await import("./deploy.helpers.ts");
    const src = prog(["req", "method"], ["err", "timeout", "t", true]);
    assert.equal((await deploy(r, "n:v", { as: "alice", src })).status, 201);
    await assertProblem(await send(r, "POST", "/n:v"), 500, "trap");
  });
  // ADR 0025 row C3: without `httpVerbs` a script's frame holds no request and no response import, so the runner's
  // stand-in answers 501 for their functions (grantsParity.test.ts, C3, runs both shipped runners and checks every
  // function). A stub runner has no stand-in, so what the core owns is asserted here: exactly what the runner is handed.
  it("in a core without the token a script is handed no request import, and host.apiRoot answers", async () => {
    const control = httpRig();
    const { deploy } = await import("./deploy.helpers.ts");
    const src = prog(["host", "apiRoot"], ["out", "x"]);
    assert.equal(
      (await deploy(control, "n:v", { as: "alice", src: prog(["out", "x"]) })).status,
      201,
    );
    await send(control, "POST", "/n:v");
    assert.deepEqual(
      Object.keys(control.runner.calls[0]?.opts.imports as object).sort(),
      ["compose", "host", "object", "request", "response"],
      "control: with httpVerbs a script is handed both",
    );

    const r = httpRig({ httpVerbs: null });
    assert.equal((await deploy(r, "n:v", { as: "alice", src })).status, 201);
    const res = await send(r, "POST", "/n:v");
    assert.equal(r.runner.calls.length, 1, "the verb ran");
    const imports = r.runner.calls[0]?.opts.imports as Record<string, object>;
    assert.deepEqual(Object.keys(imports).sort(), ["compose", "host", "object"]);
    assert.deepEqual(Object.keys(imports.host ?? {}), ["apiRoot"]);
    assert.equal(r.runner.calls[0]?.opts.http, undefined);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(seenOf(r), [{ step: "apiRoot", value: `${BASE}/act` }]);
  });

  it("the runner call has http: true for an HTTP verb and none otherwise, and exactly compose, host, object, request and response", async () => {
    const r = httpRig();
    const { deploy } = await import("./deploy.helpers.ts");
    await hput(r, "a:v", [["out", "x"]]);
    assert.equal((await deploy(r, "n:v", { as: "alice", src: prog(["out", "x"]) })).status, 201);
    await send(r, "POST", "/a:v");
    await send(r, "POST", "/n:v");
    const [h, n] = r.runner.calls;
    assert.equal(h?.opts.http, true);
    assert.equal(n?.opts.http, undefined);
    // The first writer added to a frame must break this (ADR section 8).
    for (const c of [h, n]) {
      assert.deepEqual(Object.keys(c?.opts.imports as object).sort(), [
        "compose",
        "host",
        "object",
        "request",
        "response",
      ]);
    }
  });
});

describe("a refused response is the verb's fault and never reaches the caller (ADR section 6, security)", () => {
  const refused = async (
    steps: Parameters<typeof prog>,
    q = "",
    kind: "action" | "function" = "action",
  ) => {
    const r = httpRig();
    await hput(r, "a:v", steps, q, kind);
    const res = await send(r, kind === "action" ? "POST" : "GET", "/a:v");
    const b = await assertProblem(res, 500, "invalid-verb-response");
    return { res, b, r };
  };
  it("Location //evil.example/ is refused at the setter, and no value is repeated", async () => {
    const { res, b } = await refused(
      [
        ["res", "field", "Location", "//evil.example/"],
        ["out", "x"],
      ],
      "redirects=same-origin",
    );
    assert.equal(res.headers.get("location"), null);
    assert.ok(!JSON.stringify(b).includes("evil.example"));
  });
  it("Set-Cookie cannot be sent", async () => {
    const { res } = await refused([
      ["res", "field", "Set-Cookie", "a=b"],
      ["out", "x"],
    ]);
    assert.equal(res.headers.get("set-cookie"), null);
  });
  it("a 204 with a body, a Location with a 200, and a 303 without Location are 500 when the verb returns", async () => {
    await refused([
      ["res", "status", 204],
      ["out", "body"],
    ]);
    await refused([
      ["res", "field", "Location", "/x"],
      ["out", "x"],
    ]);
    await refused(
      [
        ["res", "status", 303],
        ["out", "x"],
      ],
      "redirects=same-origin",
    );
  });
  it("a content type the verb did not declare is 500", async () => {
    await refused([
      ["res", "type", "text/html"],
      ["out", "x"],
    ]);
  });
});

describe("what the server adds to a function's and an action's answer (H§http-caching l.562-584, ADR section 7)", () => {
  it("a function's 200 is private, no-cache and, when the verb set no-store, no-store, with Vary on the declared names", async () => {
    const r = httpRig();
    await hput(
      r,
      "f:v",
      [
        ["res", "field", "Cache-Control", "no-store"],
        ["out", "x"],
      ],
      "request_headers=accept,x-github-event",
      "function",
    );
    await hput(r, "g:v", [["out", "x"]], "", "function");
    const res = await send(r, "GET", "/f:v");
    assert.equal(res.headers.get("cache-control"), "private, no-cache, no-store");
    const vary = (res.headers.get("vary") ?? "").toLowerCase().split(/\s*,\s*/);
    for (const n of ["authorization", "accept", "x-github-event"]) assert.ok(vary.includes(n), n);
    assert.equal((await send(r, "GET", "/g:v")).headers.get("cache-control"), "private, no-cache");
  });
  it("an action's answer carries no-store", async () => {
    const r = httpRig();
    await hput(r, "a:v", [["out", "x"]]);
    assert.equal((await send(r, "POST", "/a:v")).headers.get("cache-control"), "no-store");
  });
  it("two 200s with one body and different Content-Language have different entity tags", async () => {
    const r = httpRig();
    for (const l of ["en", "fr"]) {
      await hput(
        r,
        `${l}:v`,
        [
          ["res", "field", "Content-Language", l],
          ["out", "same"],
        ],
        "",
        "function",
      );
    }
    const tag = async (p: string) => (await send(r, "GET", p)).headers.get("etag");
    const [en, fr] = [await tag("/en:v"), await tag("/fr:v")];
    assert.ok(en && fr, "a 200 carries a tag");
    assert.notEqual(en, fr);
  });
  it("If-None-Match with the tag is 304 on a 200", async () => {
    const r = httpRig();
    await hput(r, "f:v", [["out", "x"]], "", "function");
    const etag = (await send(r, "GET", "/f:v")).headers.get("etag");
    assert.ok(etag);
    const res = await send(r, "GET", "/f:v", [["if-none-match", etag]]);
    assert.equal(res.status, 304);
  });
  it('on a 404 the verb\'s body is sent, with no tag, and If-Match: "x" is ignored', async () => {
    const r = httpRig();
    await hput(
      r,
      "f:v",
      [
        ["res", "status", 404],
        ["res", "type", "text/plain"],
        ["out", "nf"],
      ],
      "http_produces=text/plain",
      "function",
    );
    const res = await send(r, "GET", "/f:v", [["if-match", '"x"']]);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("etag"), null);
    assert.equal(await res.text(), "nf");
  });
});

describe("a 4xx is the verb's own answer, not a Problem (H§http-guest, E12, ADR section 7)", () => {
  it("keeps the verb's body and content type and has no restact_verb", async () => {
    const r = httpRig();
    await hput(
      r,
      "a:v",
      [
        ["res", "status", 422],
        ["res", "type", "text/plain"],
        ["out", "no thanks"],
      ],
      "http_produces=text/plain",
    );
    const res = await send(r, "POST", "/a:v");
    assert.equal(res.status, 422);
    assert.equal(res.headers.get("content-type"), "text/plain");
    assert.equal(await res.text(), "no thanks");
  });
  it("image/svg+xml with `inline; filename` is sent as attachment with the same name", async () => {
    const r = httpRig();
    await hput(
      r,
      "a:v",
      [
        ["res", "type", "image/svg+xml"],
        ["res", "field", "Content-Disposition", 'inline; filename="a.svg"'],
        ["out", "<svg/>"],
      ],
      "http_produces=image/svg%2Bxml",
    );
    const res = await send(r, "POST", "/a:v");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-disposition"), 'attachment; filename="a.svg"');
  });
  for (const c of ["call-limit", "invalid-verb-response", "signature-invalid"]) {
    it(`a verb returning ${c} unminted is 422 invalid-input naming it`, async () => {
      const r = httpRig();
      await hput(r, "a:v", [["err", c, "forged", false]]);
      const b = await assertProblem(await send(r, "POST", "/a:v"), 422, "invalid-input");
      assert.match(String(b.detail), new RegExp(c));
    });
  }
});

describe("core.invoke of an HTTP verb (ADR section 9)", () => {
  it("an action answering 201 returns ok: true with status 201 and its body", async () => {
    const r = httpRig();
    await hput(r, "a:v", [
      ["res", "status", 201],
      ["out", "made"],
    ]);
    const res = await r.core.invoke("a:v", new Uint8Array(), { principal: who("alice") });
    assert.ok(res.ok);
    if (res.ok) {
      assert.equal(res.status, 201);
      assert.equal(text(res.output), "made");
    }
  });
  it("an action answering 410 returns ok: false, status 410, code not-found and `the verb answered 410`", async () => {
    const r = httpRig();
    await hput(r, "a:v", [
      ["res", "status", 410],
      ["out", "gone"],
    ]);
    const res = await r.core.invoke("a:v", new Uint8Array(), { principal: who("alice") });
    assert.deepEqual(res, {
      ok: false,
      status: 410,
      code: "not-found",
      detail: "the verb answered 410",
    });
  });
});

describe("one setter judges what its argument alone decides (H§http-location l.299-303, ADR section 6)", () => {
  it("a Location set under status 200 and then moved to 201 is sent as given", async () => {
    const r = httpRig();
    await hput(r, "a:v", [
      ["res", "status", 200],
      ["res", "field", "Location", "/x"],
      ["res", "status", 201],
      ["out", "made"],
    ]);
    const res = await send(r, "POST", "/a:v");
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("location"), "/x");
  });
  it("the Location sent is the normalised path", async () => {
    const r = httpRig();
    await hput(r, "a:v", [
      ["res", "status", 201],
      ["res", "field", "Location", "/a/./b"],
      ["out", "made"],
    ]);
    assert.equal((await send(r, "POST", "/a:v")).headers.get("location"), "/a/b");
  });
  it("a Content-Language of 18 KB is refused at the setter, and the refusal outranks the verb's own error", async () => {
    const r = httpRig();
    const tags = Array(4700).fill("en").join(", ");
    await hput(r, "a:v", [
      ["res", "field", "Content-Language", tags],
      ["err", "conflict", "c", true],
    ]);
    await hput(r, "b:v", [
      ["res", "field", "Content-Language", tags],
      ["out", "x"],
    ]);
    for (const p of ["/a:v", "/b:v"]) {
      const b = await assertProblem(await send(r, "POST", p), 500, "invalid-verb-response");
      assert.match(String(b.detail), /8192/);
    }
  });
  it("a stored redirects grant that is not a grant is none", async () => {
    const r = httpRig();
    await putRaw(r, "a:v", {
      declarations: { kind: "action", httpVerb: { ...HTTP, redirects: "bogus" } },
      src: prog(["res", "status", 303], ["res", "field", "Location", "/x"], ["out", "x"]),
    });
    await assertProblem(await send(r, "POST", "/a:v"), 500, "invalid-verb-response");
  });
});

describe("a declared name is judged before any value is read (H§http-request l.402-404, ADR section 5)", () => {
  it("a bad value on one declared field does not hide another that left the ceiling", async () => {
    const r = httpRig({ httpVerbs: { requestHeaders: ["accept"] } });
    await putRaw(r, "a:v", {
      declarations: {
        kind: "action",
        httpVerb: { ...HTTP, requestHeaders: ["accept", "x-gone"] },
      },
      src: prog(["out", "x"]),
    });
    await assertProblem(
      await send(r, "POST", "/a:v", [["accept", "caf\u00e9"]]),
      501,
      "unsupported-feature",
    );
    none(r);
  });
});

describe("the answer's own fields at every status and tag input (ADR section 7)", () => {
  const FN = (r: HRig, route: string, steps: Step[], q = "") =>
    hput(r, route, steps, q, "function");
  it("a function's 404 carries the cache directives and Vary all the same", async () => {
    const r = httpRig();
    await FN(
      r,
      "f:v",
      [
        ["res", "status", 404],
        ["out", "nf"],
      ],
      "request_headers=accept",
    );
    const res = await send(r, "GET", "/f:v");
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("cache-control"), "private, no-cache");
    assert.match(res.headers.get("vary") ?? "", /accept/i);
  });
  it("a function's 412 carries Vary with the declared names", async () => {
    const r = httpRig();
    await FN(r, "f:v", [["out", "x"]], "request_headers=accept");
    const res = await send(r, "GET", "/f:v", [["If-Match", 'W/"x"']]);
    assert.equal(res.status, 412);
    assert.match(res.headers.get("vary") ?? "", /accept/i);
  });
  it("the tag changes with the content type and with the disposition", async () => {
    const r = httpRig();
    const q = "http_produces=text/plain,text/csv";
    await FN(
      r,
      "a:v",
      [
        ["res", "type", "text/plain"],
        ["out", "same"],
      ],
      q,
    );
    await FN(
      r,
      "b:v",
      [
        ["res", "type", "text/csv"],
        ["out", "same"],
      ],
      q,
    );
    await FN(
      r,
      "c:v",
      [
        ["res", "type", "text/plain"],
        ["res", "field", "Content-Disposition", 'attachment; filename="a.txt"'],
        ["out", "same"],
      ],
      q,
    );
    const tag = async (p: string) => (await send(r, "GET", p)).headers.get("etag");
    const tags = [await tag("/a:v"), await tag("/b:v"), await tag("/c:v")];
    assert.ok(tags.every(Boolean));
    assert.equal(new Set(tags).size, 3);
  });
  it("a 304 carries the tag, the cache directives and Vary", async () => {
    const r = httpRig();
    await FN(r, "f:v", [["out", "x"]], "request_headers=accept");
    const etag = (await send(r, "GET", "/f:v")).headers.get("etag") as string;
    const res = await send(r, "GET", "/f:v", [["if-none-match", etag]]);
    assert.equal(res.status, 304);
    assert.equal(res.headers.get("etag"), etag);
    assert.equal(res.headers.get("cache-control"), "private, no-cache");
    assert.match(res.headers.get("vary") ?? "", /accept/i);
  });
  it('If-Match: "x" on a 200 is 412 precondition-failed, and * passes', async () => {
    const r = httpRig();
    await FN(r, "f:v", [["out", "x"]]);
    await assertProblem(
      await send(r, "GET", "/f:v", [["if-match", '"x"']]),
      412,
      "precondition-failed",
    );
    assert.equal((await send(r, "GET", "/f:v", [["if-match", "*"]])).status, 200);
  });
  it("a verb's inline disposition on a type that cannot script stays inline", async () => {
    const r = httpRig();
    await hput(
      r,
      "a:v",
      [
        ["res", "type", "text/plain"],
        ["res", "field", "Content-Disposition", 'inline; filename="a.txt"'],
        ["out", "x"],
      ],
      "http_produces=text/plain",
    );
    const res = await send(r, "POST", "/a:v");
    assert.equal(res.headers.get("content-disposition"), 'inline; filename="a.txt"');
  });
  for (const c of ["trap", "cpu-budget", "memory-limit", "unavailable", "host-error", "internal"]) {
    // settle answers a minted host-error as `internal`; every other code answers as itself.
    const want = c === "host-error" ? "internal" : c;
    it(`a minted ${c} after a refused setter is ${want}, not invalid-verb-response`, async () => {
      const r = httpRig();
      await hput(r, "a:v", [
        ["res", "status", 500],
        ["err", c, "x", true],
      ]);
      const res = await send(r, "POST", "/a:v");
      assert.equal(((await res.json()) as { restact_code?: string }).restact_code, want);
    });
  }
  it("an unminted hard code after a refused setter is the refusal, not the code", async () => {
    const r = httpRig();
    await hput(r, "a:v", [
      ["res", "status", 500],
      ["err", "timeout", "t", false],
    ]);
    await assertProblem(await send(r, "POST", "/a:v"), 500, "invalid-verb-response");
  });
});

describe("core.invoke of an HTTP verb answers as the verb's type and 4xx", () => {
  it("a 400 is ok: false with status 400 and code invalid-input; a 201 carries the verb's content type", async () => {
    const r = httpRig();
    await hput(r, "a:v", [
      ["res", "status", 400],
      ["out", "bad"],
    ]);
    await hput(
      r,
      "b:v",
      [
        ["res", "status", 201],
        ["res", "type", "text/plain"],
        ["out", "ok"],
      ],
      "http_produces=text/plain",
    );
    const bad = await r.core.invoke("a:v", new Uint8Array(), { principal: who("alice") });
    assert.deepEqual(bad, {
      ok: false,
      status: 400,
      code: "invalid-input",
      detail: "the verb answered 400",
    });
    const good = await r.core.invoke("b:v", new Uint8Array(), { principal: who("alice") });
    assert.ok(good.ok);
    if (good.ok) assert.equal(good.contentType, "text/plain");
  });
});

describe("a relative Location (H§http-location form 3)", () => {
  const answer = (status: number, value: string): Step[] => [
    ["res", "status", status],
    ["res", "field", "Location", value],
    ["out", "x"],
  ];

  const table: [string, "action" | "function", string, number, string, string][] = [
    ["an action's 201 with no grant", "action", "", 201, "orders/17", "/restact/act/orders/17"],
    [
      "an action's 303",
      "action",
      "redirects=same-origin",
      303,
      "17?x=1#y",
      "/restact/act/17?x=1#y",
    ],
    ["a function's 302", "function", "redirects=same-origin", 302, "17", "/restact/act/17"],
  ];
  for (const [name, kind, query, status, value, sent] of table) {
    it(`${name} sends it resolved against the request`, async () => {
      const r = httpRig();
      await hput(r, "orders:place", answer(status, value), query, kind);
      const res = await send(r, kind === "action" ? "POST" : "GET", "/orders:place");
      assert.equal(res.status, status, await res.clone().text());
      assert.equal(res.headers.get("location"), sent);
    });
  }

  it("set before the status, it is judged and sent the same", async () => {
    const r = httpRig();
    await hput(r, "orders:place", [
      ["res", "field", "Location", "orders/17"],
      ["res", "status", 201],
      ["out", "x"],
    ]);
    const res = await send(r, "POST", "/orders:place");
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(res.headers.get("location"), "/restact/act/orders/17");
  });

  it('orders:view is 500 naming "./" and not repeating the value', async () => {
    const r = httpRig();
    await hput(r, "orders:place", answer(201, "orders:view"));
    const b = await assertProblem(
      await send(r, "POST", "/orders:place"),
      500,
      "invalid-verb-response",
    );
    assert.ok(String(b.detail).includes('"./'), String(b.detail));
    assert.ok(!String(b.detail).includes("orders:view"), String(b.detail));
  });

  for (const [name, query] of [
    ["the request's query", "input=1"],
    ["a 9000-byte request query", `input=${"a".repeat(9000)}`],
  ] as const) {
    it(`"#y" keeps ${name}`, async () => {
      const r = httpRig();
      await hput(r, "orders:place", answer(302, "#y"), "redirects=same-origin", "function");
      const res = await send(r, "GET", `/orders:place?${query}`);
      assert.equal(res.status, 302, await res.clone().text());
      assert.equal(res.headers.get("location"), `/restact/act/orders:place?${query}#y`);
    });
  }

  it("a field set after it does not count the request's query toward the 8192 bytes", async () => {
    const r = httpRig();
    await hput(
      r,
      "orders:place",
      [
        ["res", "status", 302],
        ["res", "field", "Location", "#y"],
        ["res", "field", "Content-Language", "en"],
        ["out", "x"],
      ],
      "redirects=same-origin",
      "function",
    );
    const res = await send(r, "GET", `/orders:place?input=${"a".repeat(9000)}`);
    assert.equal(res.status, 302, await res.clone().text());
    assert.equal(res.headers.get("content-language"), "en");
  });

  for (const [route, path, sent] of [
    ["a:v", "/a:v", "/restact/act/17"],
    ["a:v", "/a/:v", "/restact/act/a/17"],
    ["a/b:v", "/a%2Fb:v", "/restact/act/17"],
  ] as const) {
    it(`resolves against the path as the client wrote it: ${path}`, async () => {
      const r = httpRig();
      await hput(r, route, answer(201, "17"));
      const res = await send(r, "POST", path);
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal(res.headers.get("location"), sent);
    });
  }

  it("an accessor dispatched from a bare path resolves against the object path requested", async () => {
    const r = httpRig({ accessors: true });
    const made = await r.call("PUT", "/pets", { as: "alice", body: {} });
    assert.ok(made.status < 300, await made.clone().text());
    await hput(r, "pets:create", answer(201, "#y"));
    const res = await send(r, "POST", "/pets");
    assert.equal(r.runner.calls.length, 1, "create was dispatched");
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(res.headers.get("location"), "/restact/act/pets#y");
  });
});
