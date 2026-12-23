// The cookie-session starter behind docs/mounting.md: the provider alone, then the core with the starter's options.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { type Session, sessionProvider } from "../src/session-provider.ts";

const SESSIONS = new Map<string, Session>([
  ["sid-user-1", { userId: "user-1", roles: ["staff"], tenant: "acme" }],
  ["sid-user-2", { userId: "user-2", roles: [], tenant: "globex" }],
]);
const lookup = async (id: string) => SESSIONS.get(id);
const req = (cookie?: string) =>
  new Request("http://app.example/restact/", cookie === undefined ? {} : { headers: { cookie } });

describe("sessionProvider", () => {
  const provider = sessionProvider(lookup);

  it("answers the anonymous principal when there is no sid cookie", async () => {
    for (const r of [req(), req("theme=dark")]) {
      const out = await provider.authenticate(r, {});
      assert.ok("principal" in out, "no cookie is anonymous, not a refusal");
      assert.equal(out.principal.sub, null);
      assert.deepEqual(
        [...out.principal.roles, ...out.principal.groups, ...out.principal.scopes],
        [],
      );
      assert.ok(out.principal.claims instanceof Map);
      assert.equal(out.principal.claims.size, 0);
    }
  });

  it("refuses a sid that no session answers to", async () => {
    assert.deepEqual(await provider.authenticate(req("sid=forged"), {}), {
      refuse: "unauthorized",
    });
  });

  it("answers the session's user, roles and tenant", async () => {
    const out = await provider.authenticate(req("sid=sid-user-1"), {});
    assert.ok("principal" in out);
    assert.equal(out.principal.sub, "user-1");
    assert.deepEqual(out.principal.roles, ["staff"]);
    assert.deepEqual(out.principal.groups, []);
    assert.deepEqual(out.principal.scopes, []);
    assert.ok(out.principal.claims instanceof Map);
    assert.equal(out.principal.claims.get("tenant"), "acme");
  });

  it("finds sid among several cookies", async () => {
    // The form with no space after the semicolon is legal too.
    for (const cookie of ["theme=dark; sid=sid-user-2; lang=en", "a=1;sid=sid-user-2"]) {
      const out = await provider.authenticate(req(cookie), {});
      assert.ok("principal" in out, cookie);
      assert.equal(out.principal.sub, "user-2", cookie);
    }
  });

  it("refuses a Cookie field that carries sid more than once, in either order", async () => {
    // Anyone who can set a cookie on the app's domain can plant a second sid; the bearer provider likewise refuses a
    // repeated Authorization field.
    for (const cookie of [
      "sid=forged; sid=sid-user-1",
      "sid=sid-user-1; sid=forged",
      "sid=forged;sid=sid-user-1",
      "sid=sid-user-1;sid=forged",
    ]) {
      assert.deepEqual(
        await provider.authenticate(req(cookie), {}),
        { refuse: "unauthorized" },
        cookie,
      );
    }
    // Two Cookie header lines reach the provider joined with "; ".
    const split = new Headers();
    split.append("cookie", "sid=sid-user-1");
    split.append("cookie", "sid=forged");
    assert.deepEqual(
      await provider.authenticate(
        new Request("http://app.example/restact/", { headers: split }),
        {},
      ),
      { refuse: "unauthorized" },
    );
  });

  it("treats a cookie whose name only ends in sid as no sid cookie", async () => {
    const out = await provider.authenticate(req("xsid=sid-user-1"), {});
    assert.ok("principal" in out, "xsid is another cookie, not a session");
    assert.equal(out.principal.sub, null);
  });

  it("looks up exactly the id the cookie carries", async () => {
    const seen: string[] = [];
    const p = sessionProvider(async (id) => {
      seen.push(id);
      return undefined;
    });
    await p.authenticate(req("a=1; sid=abc123"), {});
    assert.deepEqual(seen, ["abc123"]);
  });

  it("declares itself configured, varies on Cookie and carries a challenge", () => {
    assert.equal(provider.configured, true);
    assert.deepEqual(provider.identityFields, ["Cookie"]);
    assert.equal(typeof provider.challenge, "string");
    assert.notEqual(provider.challenge, "");
  });
});

// The starter's own core, with the session store seeded above. Dynamic import: the starter reads its secrets from the
// environment when it loads.
describe("the starter core", () => {
  type Starter = typeof import("../src/restact.ts");
  let starter: Starter;
  const BASE = "http://app.example/restact";
  const json = "application/json";
  const note = JSON.stringify({ text: "mine", $policy: { read: "owner", write: "owner" } });

  type Opts = {
    method?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: string;
    type?: string;
    origin?: string;
  };
  const call = (path: string, o: Opts = {}, base = BASE) => {
    const headers: Record<string, string> = { ...o.headers };
    if (o.cookie) headers.cookie = o.cookie;
    if (o.type) headers["content-type"] = o.type;
    const url = base + path;
    return starter.core.fetch(
      new Request(url, {
        method: o.method ?? "GET",
        headers,
        ...(o.body === undefined ? {} : { body: o.body }),
      }),
      {},
      new URL(url).pathname,
    );
  };
  const put = (path: string, cookie?: string, extra: Opts = {}) =>
    call(path, { method: "PUT", body: note, type: json, ...(cookie ? { cookie } : {}), ...extra });
  const deploy = (cookie: string, verb = ":ping") =>
    call(`/act/modules?verb=${verb}&kind=function`, {
      method: "POST",
      cookie,
      type: "text/javascript",
      body: 'function invoke() { return "pong"; }',
    });

  before(async () => {
    process.env.ETAG_KEY = "e".repeat(32);
    process.env.PAIRWISE_KEY = Buffer.alloc(32, 7).toString("base64");
    starter = await import("../src/restact.ts");
    for (const [id, s] of SESSIONS) starter.sessions.set(id, s);
  });
  after(() => starter?.runner.close());

  it("serves a request with a valid sid as that user", async () => {
    const mine = await put("/act/notes/own", "sid=sid-user-1");
    assert.equal(mine.status, 201);
    // Owner policy: the second user may not overwrite what the first created.
    const theirs = await put("/act/notes/own", "sid=sid-user-2");
    assert.equal(theirs.status, 404); // an object the caller may not touch is hidden
    assert.equal((await call("/act/notes/own", { cookie: "sid=sid-user-1" })).status, 200);
    assert.equal((await call("/act/notes/own", { cookie: "sid=sid-user-2" })).status, 404);
  });

  it("answers an unknown sid 401 with the provider's challenge", async () => {
    const res = await call("/act/notes/own", { cookie: "sid=forged" });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("www-authenticate"), sessionProvider(lookup).challenge);
  });

  it("serves no cookie as the anonymous caller: discovery yes, writes no", async () => {
    assert.equal((await call("/.well-known/restact")).status, 200);
    assert.equal((await put("/act/notes/anon")).status, 401);
  });

  it("refuses a cross-site write that carries a valid cookie", async () => {
    const cases: Record<string, string>[] = [
      { origin: "https://evil.example" },
      { "sec-fetch-site": "cross-site" },
    ];
    for (const headers of cases) {
      const res = await put("/act/notes/xsite", "sid=sid-user-1", { headers });
      assert.equal(res.status, 403, JSON.stringify(headers));
    }
    // The refusal came before the write, not after it.
    assert.equal((await call("/act/notes/xsite", { cookie: "sid=sid-user-1" })).status, 404);
  });

  it("lets a write from the listed origin through", async () => {
    const res = await put("/act/notes/listed", "sid=sid-user-1", {
      headers: { origin: "https://app.example" },
    });
    assert.equal(res.status, 201);
  });

  it("refuses a request addressed to another host", async () => {
    const res = await call(
      "/.well-known/restact",
      { cookie: "sid=sid-user-1" },
      "http://other.example/restact",
    );
    assert.equal(res.status, 403);
  });

  it("answers a sid planted twice 401, whichever comes first", async () => {
    for (const cookie of ["sid=forged; sid=sid-user-1", "sid=sid-user-1; sid=forged"]) {
      assert.equal((await call("/act/notes/own", { cookie })).status, 401, cookie);
    }
  });

  it("lets only the operator deploy at root scope", async () => {
    assert.ok([200, 201].includes((await deploy("sid=sid-user-1")).status));
    // :pong has no owner yet, so a 403 here is the operator check and not a clash with user-1's :ping.
    const refused = await deploy("sid=sid-user-2", ":pong");
    assert.equal(refused.status, 403);
    // The refused deploy left nothing behind: the operator can still define :pong.
    assert.ok([200, 201].includes((await deploy("sid=sid-user-1", ":pong")).status));
  });
});
