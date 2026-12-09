import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem, DISCOVERY, fakeProvider, get, makeCore } from "./helpers.ts";

const status = (core: ReturnType<typeof makeCore>, host: string, path = DISCOVERY) =>
  core.fetch(get(path, host), {}, null).then((r) => r.status);

describe("Host allowlist", () => {
  it("defaults to the loopback names and ignores the port", async () => {
    const core = makeCore();
    for (const h of [
      "localhost",
      "localhost:8080",
      "127.0.0.1",
      "127.0.0.1:3000",
      "[::1]",
      "[::1]:9",
    ]) {
      assert.equal(await status(core, h), 200, h);
    }
  });

  // The field check treats the port alike for every host; the URL parse decides an out-of-range one.
  it("a Host port out of range passes the field check for a name and an IPv6 literal alike", async () => {
    const core = makeCore();
    for (const [h, url] of [
      ["localhost:99999", "http://localhost/restact/.well-known/restact"],
      ["[::1]:99999", "http://[::1]/restact/.well-known/restact"],
    ] as const) {
      const req = { url, headers: new Headers({ host: h }), method: "GET" } as Request;
      assert.equal((await core.fetch(req, {}, null)).status, 200, h);
    }
  });

  it("a client sending an out-of-range port gets the URL-parse 400 for a name and an IPv6 literal alike", async () => {
    const core = makeCore();
    for (const h of ["localhost:99999", "[::1]:99999"]) {
      assert.throws(() => get(DISCOVERY, h), TypeError, "Request construction refuses the URL");
      const req = {
        url: `http://${h}${DISCOVERY}`,
        headers: new Headers({ host: h }),
        method: "GET",
      } as Request;
      await assertProblem(await core.fetch(req, {}, null), 400, "invalid-input");
    }
  });

  it("refuses any other host 403 forbidden, as problem+json, before authenticating", async () => {
    const principal = fakeProvider();
    const core = makeCore({ principal });
    const res = await core.fetch(get(DISCOVERY, "evil.example"), {}, null);
    const b = await assertProblem(res, 403, "forbidden");
    assert.equal(principal.calls, 0);
    assert.match(String(b.detail), /hosts option of createCore/);
    for (const listed of ["localhost", "127.0.0.1", "::1"]) {
      assert.ok(
        !JSON.stringify(b).includes(listed),
        `the allowlist entry ${listed} is not revealed`,
      );
    }
    assert.ok(!JSON.stringify(b).includes("evil.example"), "the refused host name is not echoed");
  });

  // A runtime may hand over a request.url it never parsed (@hono/node-server's fast path, Deno): the core answers
  // 400 Problem Details rather than throw (draft l.1656, RFC 9112 §3.2).
  for (const url of ["http://1.2.3.999/restact", "http://localhost:99999/restact"]) {
    it(`a request whose url ${url} does not parse is 400 invalid-input, before authenticating`, async () => {
      const principal = fakeProvider();
      const core = makeCore({ principal });
      const res = await core.fetch(
        { url, headers: new Headers(), method: "GET" } as Request,
        {},
        null,
      );
      await assertProblem(res, 400, "invalid-input");
      assert.equal(principal.calls, 0);
    });
  }

  it("refuses an unrecognised host before the base-path 404 reveals anything", async () => {
    const res = await makeCore().fetch(get("/nope", "evil.example"), {}, null);
    await assertProblem(res, 403, "forbidden");
  });

  it("a configured list replaces the defaults, matches case-insensitively, any port", async () => {
    const core = makeCore({ hosts: ["Shop.Example"] });
    assert.equal(await status(core, "shop.example"), 200);
    assert.equal(await status(core, "SHOP.example:8443"), 200);
    assert.equal(await status(core, "localhost"), 403);
  });

  it("matches exactly: no suffix, no subdomain, no trailing-dot stripping", async () => {
    const core = makeCore({ hosts: ["shop.example"] });
    for (const h of [
      "evil.shop.example",
      "shop.example.evil.example",
      "shop.example.",
      "xshop.example",
    ]) {
      assert.equal(await status(core, h), 403, h);
    }
  });

  it('"*" turns the check off', async () => {
    const core = makeCore({ hosts: ["*"] });
    assert.equal(await status(core, "anything.example"), 200);
  });

  const refused: [string, readonly string[]][] = [
    ["an entry with a port", ["shop.example:8443"]],
    ["a wildcard entry", ["*.example.com"]],
    ["a partial wildcard", ["shop*"]],
    ["a scheme", ["https://shop.example"]],
    ["a path", ["shop.example/x"]],
    ["userinfo", ["u@shop.example"]],
    ["an empty entry", [""]],
    ["an unbracketed IPv6 literal", ["::1"]],
    ["an uncompressed IPv6 literal", ["[0:0:0:0:0:0:0:1]"]],
    ["a non-ASCII name", ["bücher.example"]],
    ['"*" beside other entries', ["*", "shop.example"]],
    ['"*" beside other entries, other order', ["shop.example", "*"]],
  ];
  for (const [name, hosts] of refused) {
    it(`createCore refuses ${name}`, () => {
      assert.throws(() => makeCore({ hosts }));
    });
  }

  it("createCore accepts DNS names, IPv4 and bracketed compressed IPv6", () => {
    assert.doesNotThrow(() =>
      makeCore({ hosts: ["shop.example", "10.0.0.1", "[::1]", "[2001:db8::1]"] }),
    );
  });
});

describe("hosts option shape", () => {
  it("an empty list or a non-array is a construction error", () => {
    assert.throws(() => makeCore({ hosts: [] }), /non-empty array/);
    assert.throws(
      () => makeCore({ hosts: "shop.example" as unknown as string[] }),
      /non-empty array/,
    );
  });
});

// RFC 9112 §3.2: the Host field is one uri-host [ ":" port ]. The core checks it so every adapter, and a host calling
// core.fetch directly, gets the same refusal before the principal provider runs (#55).
describe("Host field (RFC 9112 §3.2)", () => {
  const withHost = (host: string, url = "localhost", init: RequestInit = {}) =>
    get(DISCOVERY, url, { ...init, headers: { host } });
  const invalid = [
    "localhost, localhost",
    "localhost x",
    "localhost/x",
    "u@localhost",
    "[::1",
    "localhost:abc",
    "",
    "[zz]",
    "a%zz",
    "[:]",
    "[...]",
    "[1:2]",
    "[v1.x]",
  ];

  for (const h of invalid) {
    it(`refuses ${JSON.stringify(h)} 400 invalid-input without consulting the provider`, async () => {
      const principal = fakeProvider();
      const req = withHost(h);
      // Guards the test itself: a runtime that dropped the field would make the refusal vacuous.
      assert.equal(req.headers.get("host"), h);
      const res = await makeCore({ principal }).fetch(req, {}, null);
      assert.equal(res.status, 400);
      assert.match(res.headers.get("content-type") ?? "", /^application\/problem\+json/);
      assert.deepEqual(await res.json(), {
        type: "about:blank",
        title: "Invalid input",
        status: 400,
        restact_code: "invalid-input",
      });
      assert.equal(principal.calls, 0);
    });
  }

  it('"*" in hosts does not switch the Host syntax check off', async () => {
    const core = makeCore({ hosts: ["*"] });
    for (const h of ["localhost x", ""]) {
      await assertProblem(await core.fetch(withHost(h), {}, null), 400, "invalid-input");
    }
  });

  it("a malformed Host is 400, not the hosts 403, when the URL names another host", async () => {
    const res = await makeCore().fetch(withHost("evil.example x", "evil.example"), {}, null);
    await assertProblem(res, 400, "invalid-input");
  });

  it("a HEAD refused for its Host has the 400 and problem+json fields but no body", async () => {
    const res = await makeCore().fetch(withHost("a b", "localhost", { method: "HEAD" }), {}, null);
    assert.equal(res.status, 400);
    assert.match(res.headers.get("content-type") ?? "", /^application\/problem\+json/);
    assert.equal(await res.text(), "");
  });

  // Valid values: the check must not over-refuse.
  it("valid Host values pass", async () => {
    const core = makeCore();
    for (const h of [
      "localhost:8080",
      "[::1]:8080",
      "[::1]",
      "LOCALHOST",
      "localhost:",
      "127.0.0.1",
    ]) {
      assert.equal((await core.fetch(withHost(h), {}, null)).status, 200, h);
    }
  });

  // #56 (Nathan, 2026-11-13): no Host field is not refused here; the URL checks decide.
  it("no Host field passes on to the URL checks", async () => {
    const core = makeCore();
    const ok = get(DISCOVERY, "localhost");
    assert.equal(ok.headers.get("host"), null);
    assert.equal((await core.fetch(ok, {}, null)).status, 200);
    await assertProblem(
      await core.fetch(get(DISCOVERY, "evil.example"), {}, null),
      403,
      "forbidden",
    );
  });

  it("a well-formed Host naming another host does not change what the URL decides", async () => {
    const core = makeCore();
    assert.equal((await core.fetch(withHost("evil.example"), {}, null)).status, 200);
    await assertProblem(
      await core.fetch(withHost("localhost", "evil.example"), {}, null),
      403,
      "forbidden",
    );
  });
});
