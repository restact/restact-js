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

  it("refuses any other host 403 forbidden, as problem+json, before authenticating", async () => {
    const principal = fakeProvider();
    const core = makeCore({ principal });
    const res = await core.fetch(get(DISCOVERY, "evil.example"), {}, null);
    await assertProblem(res, 403, "forbidden");
    assert.equal(principal.calls, 0);
  });

  // A runtime may hand over a request.url it never parsed (@hono/node-server's fast path, Deno): the core answers
  // 400 Problem Details rather than throw (draft l.1656, RFC 9112 §3.2).
  for (const url of [
    "http://1.2.3.999/restact",
    "http://xn--zz/restact",
    "http://localhost:99999/restact",
  ]) {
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
