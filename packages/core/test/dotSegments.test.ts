import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore } from "../src/index.ts";
import {
  assertProblem,
  BASE,
  DISCOVERY,
  fakeProvider,
  get,
  makeCore,
  spyStore,
} from "./helpers.ts";

// The Request is built the way a server would: WHATWG parsing already normalized the path, so only
// `target` (the raw request-target) still shows the dot segment.
const send = (target: string, opts: { host?: string; method?: string; base?: string } = {}) => {
  const abs = /^https?:\/\//i.test(target) ? new URL(target) : null;
  const path = abs ? abs.pathname + abs.search : target;
  const core = opts.base === undefined ? makeCore() : makeCore({ basePath: opts.base });
  return core.fetch(get(path, opts.host, { method: opts.method ?? "GET" }), {}, target);
};

describe("dot segments in the request-target", () => {
  const dots = [
    "..",
    ".",
    "%2e",
    "%2E",
    "%2e%2e",
    "%2E%2e",
    "%2e%2E",
    "%2E%2E",
    ".%2e",
    "%2e.",
    ".%2E",
    "%2E.",
  ];

  for (const d of dots) {
    it(`refuses ${d} at the end, inside a segment run, and before the base`, async () => {
      await assertProblem(await send(`${DISCOVERY}/${d}`), 400, "invalid-input");
      await assertProblem(await send(`${BASE}/${d}/.well-known/restact`), 400, "invalid-input");
      await assertProblem(await send(`/x/${d}/restact/.well-known/restact`), 400, "invalid-input");
    });
  }

  it("refuses a dot segment inside a multi-segment base", async () => {
    await assertProblem(
      await send("/a/%2e/b/.well-known/restact", { base: "/a/b" }),
      400,
      "invalid-input",
    );
  });

  it("the Request normalizes the path into the base, so only the target shows it", async () => {
    const t = "/x/%2e%2e/restact/.well-known/restact";
    assert.equal(
      new URL(get(t).url).pathname,
      DISCOVERY,
      "premise: the Request hides the dot segment",
    );
    await assertProblem(await send(t), 400, "invalid-input");
  });

  it("checks the hosts allowlist first: a dot segment on a foreign host is 403", async () => {
    await assertProblem(await send(`${BASE}/%2e%2e/x`, { host: "evil.example" }), 403, "forbidden");
  });

  it("checks the Host field syntax before the dot segment: a malformed Host is the Host refusal", async () => {
    // The url parses and names a foreign host, so a 400 can only come from the field check, which runs before the
    // hosts 403 and so before the dot-segment 400 (the response bodies of the two 400s are the same).
    const req = {
      url: `http://evil.example${DISCOVERY}`,
      headers: new Headers({ host: "bad host" }),
      method: "GET",
    } as Request;
    const principal = fakeProvider();
    await assertProblem(
      await makeCore({ principal }).fetch(req, {}, `${BASE}/%2e%2e/x`),
      400,
      "invalid-input",
    );
    assert.equal(principal.calls, 0);
    const wellFormed = { ...req, headers: new Headers({ host: "evil.example" }) } as Request;
    await assertProblem(
      await makeCore().fetch(wellFormed, {}, `${BASE}/%2e%2e/x`),
      403,
      "forbidden",
    );
  });

  it("answers 400 before the base-path 404", async () => {
    await assertProblem(await send("/other/%2e%2e/x"), 400, "invalid-input");
  });

  it("answers 400 before authentication and before any store call", async () => {
    const m = memoryStore();
    const [objects, verbs, artifacts] = [
      spyStore(m.objects),
      spyStore(m.verbs),
      spyStore(m.artifacts),
    ];
    const principal = fakeProvider();
    const core = makeCore({ objects, verbs, artifacts, principal });
    await assertProblem(
      await core.fetch(get(DISCOVERY), {}, `${BASE}/%2E%2e/x`),
      400,
      "invalid-input",
    );
    assert.equal(principal.calls, 0);
    assert.deepEqual([objects.calls, verbs.calls, artifacts.calls], [[], [], []]);
    // The spies and the provider are live: an ordinary request does consult the provider.
    await core.fetch(get(DISCOVERY), {}, DISCOVERY);
    assert.equal(principal.calls, 1);
  });

  for (const s of ["...", ".x", "x.", "%2e%2e%2e", "a.b", "%2f", "%252e", "%252e%252e", "..;x"]) {
    it(`${s} is not a dot segment: no 400 from this rule`, async () => {
      const res = await send(`${BASE}/${s}/y`);
      assert.equal(res.status, 404);
      assert.equal(((await res.json()) as { restact_code: string }).restact_code, "not-found");
    });
  }

  it("ignores the query string", async () => {
    for (const q of ["?x=..", "?p=/../", "?p=%2e%2e"]) {
      assert.equal((await send(`${DISCOVERY}${q}`)).status, 200, q);
    }
  });

  it("checks the path of an absolute-form target the same way", async () => {
    await assertProblem(await send("http://localhost/restact/%2e%2e/x"), 400, "invalid-input");
    assert.equal((await send(`http://localhost${DISCOVERY}?x=..`)).status, 200);
  });

  it("treats a backslash as a separator, as URL parsing does for http", async () => {
    for (const t of [
      `${BASE}/x\\..\\.well-known/restact`,
      "/x\\..\\restact/.well-known/restact",
      `${BASE}/x\\%2e%2e\\.well-known/restact`,
      "http://localhost/restact/x\\..\\y",
    ]) {
      await assertProblem(await send(t), 400, "invalid-input");
    }
  });

  it("checks an absolute-form target whatever its scheme's case", async () => {
    await assertProblem(await send("HTTP://localhost/restact/%2e%2e/x"), 400, "invalid-input");
  });

  it("finds a dot segment in a target that only looks like an authority", async () => {
    // "http://localhos" + "t://../restact/..." parses as host localhost with path //../restact/...
    const core = makeCore();
    for (const t of [
      "t://../restact/.well-known/restact",
      "t://%2e%2e/restact/.well-known/restact",
    ]) {
      const res = await core.fetch(get(t, "localhos"), {}, t);
      await assertProblem(res, 400, "invalid-input");
    }
  });

  it("strips tab, CR and LF before looking, as URL parsing does", async () => {
    await assertProblem(await send("/x/.\t./restact/.well-known/restact"), 400, "invalid-input");
  });

  it("answers a target that is neither a string nor null 500, never a rejected fetch", async () => {
    const res = await makeCore().fetch(get(DISCOVERY), {}, 7 as unknown as string);
    await assertProblem(res, 500, "internal");
  });

  it("ignores a fragment", async () => {
    assert.equal((await send(`${DISCOVERY}#/../x`)).status, 200);
  });

  it("with a null target serves the normalized path where the Request parsed it (pinned so a change is deliberate)", async () => {
    const res = await makeCore().fetch(get(`${BASE}/x/../.well-known/restact`), {}, null);
    assert.equal(res.status, 200);
  });

  // Deno and workerd hand over request.url as received (ADR 0004): with a null target the core looks at that url.
  it("with a null target refuses a dot segment the Request's url still carries, 400", async () => {
    const principal = fakeProvider();
    const core = makeCore({ principal });
    const url = `http://localhost${BASE}/x/../.well-known/restact`;
    const res = await core.fetch(
      { url, method: "GET", headers: new Headers() } as Request,
      {},
      null,
    );
    await assertProblem(res, 400, "invalid-input");
    assert.equal(principal.calls, 0);
  });

  it("answers a HEAD with a dot segment 400 and no body", async () => {
    const res = await send(`${BASE}/%2e%2e/x`, { method: "HEAD" });
    assert.equal(res.status, 400);
    assert.equal(await res.text(), "");
  });
});

// #90: `\` is not a pchar, but URL parsing turns it into `/` for http, so `/restact\v1\x` would be served as
// `/restact/v1/x`. The core refuses it in the path of the target, or of request.url when the target is null.
describe("a backslash in the request-target path", () => {
  for (const t of [
    `${BASE}\\.well-known\\restact`,
    `${BASE}/v1\\pets`,
    `${DISCOVERY}\\`,
    "http://localhost/restact\\.well-known/restact",
  ]) {
    it(`refuses ${JSON.stringify(t)} 400 before authentication`, async () => {
      const principal = fakeProvider();
      const core = makeCore({ principal });
      await assertProblem(await core.fetch(get(DISCOVERY), {}, t), 400, "invalid-input");
      assert.equal(principal.calls, 0);
    });
  }

  it("with a null target refuses a backslash the Request's url still carries", async () => {
    const url = `http://localhost${BASE}\\.well-known\\restact`;
    const res = await makeCore().fetch(
      { url, method: "GET", headers: new Headers() } as Request,
      {},
      null,
    );
    await assertProblem(res, 400, "invalid-input");
  });

  it("does not look in the query or the fragment, and %5C is not a separator", async () => {
    assert.equal((await send(`${DISCOVERY}?p=a\\b`)).status, 200);
    assert.equal((await send(`${DISCOVERY}#a\\b`)).status, 200);
    const res = await send(`${BASE}/%5C/y`);
    assert.equal(res.status, 404);
  });
});
