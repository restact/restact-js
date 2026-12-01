// #347: publicOrigin is the scheme and authority every absolute URI the core emits starts with. It comes from
// configuration only, and it is a label: it is not a route, a Host entry or a same-origin name.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem, DISCOVERY, get, makeCore } from "./helpers.ts";

describe("publicOrigin is validated at construction", () => {
  const bad: unknown[] = [
    "https://h.example/",
    "https://h.example/x",
    "https://h.example?q",
    "https://H.example",
    "https://h.example:443",
    "http://h.example:80",
    "https://u@h.example",
    "ftp://h.example",
    null,
    "",
    42,
    "null",
    "https://bücher.example",
    "https://[0:0:0:0:0:0:0:1]",
    " https://h.example",
    "https://h.example ",
    "https://*.example",
    "https://h.example..",
    "https://.example",
    "https://h..example",
    "https://h.example:0",
  ];
  for (const v of bad) {
    it(`refuses ${JSON.stringify(v)}`, () => {
      assert.throws(
        () => makeCore({ publicOrigin: v } as never),
        (e: unknown) => e instanceof TypeError && /publicOrigin/.test(e.message),
      );
    });
  }

  it("accepts an origin as a browser writes it", () => {
    for (const v of [
      "https://h.example",
      "https://h.example.",
      "http://127.0.0.1:8080",
      "https://[::1]:8443",
    ]) {
      assert.doesNotThrow(() => makeCore({ publicOrigin: v } as never), v);
    }
  });

  it("is not checked against hosts: the proxy's name never reaches the core", () => {
    assert.doesNotThrow(() =>
      makeCore({ publicOrigin: "https://pub.example", hosts: ["upstream"] } as never),
    );
  });
});

describe("the hosts check does not admit publicOrigin's name", () => {
  it("refuses the public name and still admits the listed one", async () => {
    const core = makeCore({ publicOrigin: "https://pub.example", hosts: ["upstream"] } as never);
    await assertProblem(
      await core.fetch(get(DISCOVERY, "pub.example"), {}, null),
      403,
      "forbidden",
    );
    assert.notEqual((await core.fetch(get(DISCOVERY, "upstream"), {}, null)).status, 403);
  });
});

describe("publicOrigin is not a same-origin name for the cross-site check", () => {
  const PUB = "https://pub.example";
  const post = (core: ReturnType<typeof makeCore>, origin: string) =>
    core.fetch(get(DISCOVERY, "localhost:3000", { method: "POST", headers: { origin } }), {}, null);

  it("refuses a request from the public origin when origins does not list it", async () => {
    const core = makeCore({ publicOrigin: PUB } as never);
    await assertProblem(await post(core, PUB), 403, "forbidden");
  });

  it("admits it once origins lists it", async () => {
    const core = makeCore({ publicOrigin: PUB, origins: [PUB] } as never);
    assert.notEqual((await post(core, PUB)).status, 403);
  });

  it("still refuses an origin that is neither listed nor the request's own", async () => {
    const core = makeCore({ publicOrigin: PUB, origins: [PUB] } as never);
    await assertProblem(await post(core, "https://evil.example"), 403, "forbidden");
  });
});
