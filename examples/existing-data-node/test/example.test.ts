// The club's existing database, reached two ways: native verbs that wrap its operations, and a store that serves its
// rows as objects. Every case drives core.fetch through the exports of src/example.ts, as a client would.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { memoryStore, type ObjectStore } from "@restact/core";
import {
  call,
  claimAnchors,
  createExample,
  type Example,
  type Reply,
  TITLES_SOURCE,
} from "../src/example.ts";
import { CLUB } from "../src/native-verbs.ts";

// Seed the tests rely on (src/db.ts): games 1 Catan 3-4, 2 Azul 2-4, 3 Wingspan 1-5.
// Loans: 1 alice Catan open, 2 bob Wingspan open, 3 alice Azul open, 4 bob Catan already returned.
const JSON_TYPE = "application/json";

async function withExample(run: (ex: Example) => Promise<void>): Promise<void> {
  const ex = await createExample();
  try {
    await run(ex);
  } finally {
    await ex.close();
  }
}

type Loan = { id: number; title: string };
const loansOf = (r: Reply) => {
  assert.equal(r.status, 200, r.text);
  return r.body as Loan[];
};
const mine = (ex: Example, who: string) => call(ex, "loans", who, "GET", "/act/loans:mine");
const giveBack = (ex: Example, who: string | null, body: string) =>
  call(ex, "loans", who, "POST", "/act/loans:return", { body, type: JSON_TYPE });
const problem = (r: Reply) => r.body as { restact_code?: string; detail?: string };

describe("creating the cores", () => {
  it("logs no store warning for the host's read-only object store", async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      // The spy must see a warning at all, or a silent run proves nothing.
      console.warn("probe");
      assert.equal(warn.mock.calls.length, 1, "the console.warn spy is not intercepting");
      warn.mock.resetCalls();
      await withExample(async () => {});
      assert.deepEqual(
        warn.mock.calls.map((c) => c.arguments),
        [],
      );
    } finally {
      warn.mock.restore();
    }
  });

  it("serves the native verbs on one core and the host's rows on the other, side by side", async () => {
    await withExample(async (ex) => {
      assert.equal((await mine(ex, "alice")).status, 200);
      assert.equal((await call(ex, "games", "alice", "GET", "/act/games/1")).status, 200);
      // Neither core answers the other's resources.
      assert.equal((await call(ex, "games", "alice", "GET", "/act/loans:mine")).status, 404);
      assert.equal((await call(ex, "loans", "alice", "GET", "/act/games/1")).status, 404);
    });
  });
});

describe("loans:mine, a native function over the club's loans table", () => {
  it("answers each member with the loans that are theirs and still open", async () => {
    await withExample(async (ex) => {
      assert.deepEqual(loansOf(await mine(ex, "alice")), [
        { id: 1, title: "Catan" },
        { id: 3, title: "Azul" },
      ]);
      // Bob's returned loan 4 is not listed.
      assert.deepEqual(loansOf(await mine(ex, "bob")), [{ id: 2, title: "Wingspan" }]);
    });
  });

  it("answers JSON", async () => {
    await withExample(async (ex) => {
      const r = await mine(ex, "alice");
      assert.match(r.headers.get("content-type") ?? "", /^application\/json/);
    });
  });

  it("refuses an anonymous caller with 403 forbidden and shows no loans", async () => {
    await withExample(async (ex) => {
      const r = await call(ex, "loans", null, "GET", "/act/loans:mine");
      assert.equal(r.status, 403);
      assert.equal(problem(r).restact_code, "forbidden");
      assert.equal(problem(r).detail, "sign in to see your loans", "the native verb's own refusal");
      assert.doesNotMatch(r.text, /Catan|Azul|Wingspan/);
    });
  });

  it("answers 503 with Retry-After 5 while the database is down, and recovers", async () => {
    await withExample(async (ex) => {
      ex.db.setFault("outage");
      const r = await mine(ex, "alice");
      assert.equal(r.status, 503);
      assert.equal(problem(r).restact_code, "unavailable");
      assert.equal(r.headers.get("retry-after"), "5");
      ex.db.setFault("none");
      assert.equal((await mine(ex, "alice")).status, 200);
    });
  });

  it("turns any other database failure into a 500 without the error text, and logs it for the host", async () => {
    await withExample(async (ex) => {
      // The handler logs this error for the host; the spy keeps it out of the run's output and proves the log fired.
      const log = mock.method(console, "error", () => {});
      try {
        ex.db.setFault("error");
        const r = await mine(ex, "alice");
        assert.equal(r.status, 500);
        assert.equal(r.headers.get("retry-after"), null, "a bug is not a retry hint");
        assert.doesNotMatch(r.text, /secret|sqlite|loans|SELECT/i);
        const seen = log.mock.calls.map((c) => c.arguments.map(String).join(" ")).join("\n");
        assert.match(seen, /secret/, "the handler logged the error through console.error");
      } finally {
        log.mock.restore();
      }
    });
  });
});

describe("loans:return, a native action that writes to the club's loans table", () => {
  it("marks the caller's own loan returned and leaves everyone else's alone", async () => {
    await withExample(async (ex) => {
      const r = await giveBack(ex, "alice", '{"loan":1}');
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(loansOf(await mine(ex, "alice")), [{ id: 3, title: "Azul" }]);
      assert.deepEqual(loansOf(await mine(ex, "bob")), [{ id: 2, title: "Wingspan" }]);
    });
  });

  it("answers 404 for another member's loan, as for a loan that does not exist, and changes nothing", async () => {
    await withExample(async (ex) => {
      const theirs = await giveBack(ex, "alice", '{"loan":2}');
      const nobodys = await giveBack(ex, "alice", '{"loan":9999}');
      assert.equal(theirs.status, 404);
      assert.equal(problem(theirs).restact_code, "not-found");
      assert.deepEqual(
        [theirs.status, problem(theirs)],
        [nobodys.status, problem(nobodys)],
        "the answer must not reveal that loan 2 exists",
      );
      assert.deepEqual(loansOf(await mine(ex, "bob")), [{ id: 2, title: "Wingspan" }]);
    });
  });

  it("answers 404 for a loan that was already returned, and a repeat changes nothing", async () => {
    await withExample(async (ex) => {
      assert.equal((await giveBack(ex, "alice", '{"loan":1}')).status, 200);
      const again = await giveBack(ex, "alice", '{"loan":1}');
      assert.equal(again.status, 404);
      assert.equal(problem(again).restact_code, "not-found");
      assert.deepEqual(loansOf(await mine(ex, "alice")), [{ id: 3, title: "Azul" }]);
      // A returned loan of Bob's (id 4) is not Alice's open loan either.
      assert.equal((await giveBack(ex, "bob", '{"loan":4}')).status, 404);
    });
  });

  it("lets exactly one of several overlapping requests return the same loan", async () => {
    // The stand-in database is synchronous, so this proves the conditional UPDATE answers once, not atomicity under real concurrency.
    await withExample(async (ex) => {
      const replies = await Promise.all(
        Array.from({ length: 6 }, () => giveBack(ex, "alice", '{"loan":3}')),
      );
      const statuses = replies.map((r) => r.status).sort();
      assert.deepEqual(statuses, [200, 404, 404, 404, 404, 404]);
      assert.deepEqual(loansOf(await mine(ex, "alice")), [{ id: 1, title: "Catan" }]);
    });
  });

  for (const [name, body] of [
    ["text that is not JSON", "give it back"],
    ["an empty body", ""],
    ["JSON without a loan", "{}"],
    ["a loan that is a string", '{"loan":"1"}'],
    ["a loan that is not a whole number", '{"loan":1.5}'],
    ["a JSON array", "[1]"],
  ] as const) {
    it(`answers 422 invalid-input for ${name} and returns nothing`, async () => {
      await withExample(async (ex) => {
        const r = await giveBack(ex, "alice", body);
        assert.equal(r.status, 422, r.text);
        assert.equal(problem(r).restact_code, "invalid-input");
        assert.equal(loansOf(await mine(ex, "alice")).length, 2);
      });
    });
  }

  it("refuses an anonymous caller with 403 forbidden", async () => {
    await withExample(async (ex) => {
      const r = await giveBack(ex, null, '{"loan":1}');
      assert.equal(r.status, 403);
      assert.equal(problem(r).restact_code, "forbidden");
      assert.equal(loansOf(await mine(ex, "alice")).length, 2);
    });
  });

  it("answers 503 without Retry-After while the database is down", async () => {
    await withExample(async (ex) => {
      ex.db.setFault("outage");
      const r = await giveBack(ex, "alice", '{"loan":1}');
      assert.equal(r.status, 503);
      assert.equal(problem(r).restact_code, "unavailable");
      // The core cannot see what an action wrote, so it must not invite a blind retry.
      assert.equal(r.headers.get("retry-after"), null);
      ex.db.setFault("none");
      assert.equal(loansOf(await mine(ex, "alice")).length, 2, "nothing was returned");
    });
  });

  it("is a POST: a GET is refused 405", async () => {
    await withExample(async (ex) => {
      const r = await call(ex, "loans", "alice", "GET", "/act/loans:return");
      assert.equal(r.status, 405);
    });
  });
});

describe("discovery of the native verbs", () => {
  it("lists both verbs, with their kinds, to a signed-in member and to an anonymous caller", async () => {
    await withExample(async (ex) => {
      for (const who of ["alice", null]) {
        const r = await call(ex, "loans", who, "GET", "/.well-known/restact");
        assert.equal(r.status, 200);
        const verbs = (r.body as { verbs: { route: string; verb: { kind: string } }[] }).verbs;
        const kind = (route: string) => verbs.find((v) => v.route === route)?.verb.kind;
        assert.equal(kind("loans:mine"), "function", `as ${who}`);
        assert.equal(kind("loans:return"), "action", `as ${who}`);
      }
    });
  });
});

describe("an uploaded verb that composes loans:mine", () => {
  const CALLS = "&calls=loans:mine";
  // A member's verb is theirs alone until they open it.
  const OPEN = `${CALLS}&exec=public`;
  const deploy = (ex: Example, who: string, query = CALLS) =>
    call(
      ex,
      "loans",
      who,
      "POST",
      `/act/modules?verb=members/${who}:titles&kind=function${query}`,
      {
        body: TITLES_SOURCE,
        type: "text/javascript",
      },
    );
  // Under strict binding a verb hangs off an object its deployer owns, so the member creates one first.
  const anchor = (ex: Example, who: string) =>
    call(ex, "loans", who, "PUT", `/act/members/${who}`, {
      body: JSON.stringify({ name: who, $policy: { read: "owner", write: "owner" } }),
      type: JSON_TYPE,
    });
  const titles = (r: Reply) => {
    assert.equal(r.status, 200, r.text);
    // Parse the raw text, so this holds whatever type the reply is served as.
    return JSON.parse(r.text) as string[];
  };

  it("is deployed by an ordinary member over HTTP and returns the titles of the caller's loans", async () => {
    await withExample(async (ex) => {
      assert.equal((await anchor(ex, "alice")).status, 201);
      const d = await deploy(ex, "alice");
      assert.equal(d.status, 201, d.text);
      const r = await call(ex, "loans", "alice", "GET", "/act/members/alice:titles");
      assert.deepEqual(titles(r), ["Catan", "Azul"]);
    });
  });

  it("gives each caller their own loans, not those of the member who uploaded it", async () => {
    await withExample(async (ex) => {
      await anchor(ex, "alice");
      assert.equal((await deploy(ex, "alice", OPEN)).status, 201);
      const asBob = await call(ex, "loans", "bob", "GET", "/act/members/alice:titles");
      assert.deepEqual(titles(asBob), ["Wingspan"]);
      assert.doesNotMatch(asBob.text, /Catan|Azul/);
    });
  });

  it("is refused 403 forbidden for an anonymous caller: the composed native verb refuses, and no titles show", async () => {
    await withExample(async (ex) => {
      await anchor(ex, "alice");
      assert.equal((await deploy(ex, "alice", OPEN)).status, 201);
      const r = await call(ex, "loans", null, "GET", "/act/members/alice:titles");
      assert.equal(r.status, 403, r.text);
      assert.equal(problem(r).restact_code, "forbidden");
      // The detail tells the native verb's refusal from a policy refusal of the uploaded verb.
      assert.equal(problem(r).detail, "sign in to see your loans");
      assert.doesNotMatch(r.text, /Catan|Azul|Wingspan/);
    });
  });

  it("is refused 403 not-declared when it was deployed without calls=loans:mine", async () => {
    await withExample(async (ex) => {
      await anchor(ex, "alice");
      assert.equal((await deploy(ex, "alice", "")).status, 201);
      const r = await call(ex, "loans", "alice", "GET", "/act/members/alice:titles");
      assert.equal(r.status, 403);
      assert.equal(problem(r).restact_code, "not-declared");
      assert.doesNotMatch(r.text, /Catan|Azul/);
    });
  });

  it("cannot be deployed before the member has created their object: 409 object-binding", async () => {
    await withExample(async (ex) => {
      const r = await deploy(ex, "alice");
      assert.equal(r.status, 409, r.text);
      assert.equal(problem(r).restact_code, "object-binding");
    });
  });

  it("cannot be deployed under another member's object", async () => {
    await withExample(async (ex) => {
      await anchor(ex, "alice");
      const r = await call(
        ex,
        "loans",
        "bob",
        "POST",
        "/act/modules?verb=members/alice:titles&kind=function&calls=loans:mine",
        {
          body: TITLES_SOURCE,
          type: "text/javascript",
        },
      );
      assert.equal(r.status, 409, r.text);
      assert.equal(problem(r).restact_code, "object-binding");
    });
  });

  it("cannot be deployed at the root by a member who is not an operator", async () => {
    await withExample(async (ex) => {
      const r = await call(
        ex,
        "loans",
        "alice",
        "POST",
        "/act/modules?verb=:titles&kind=function&calls=loans:mine",
        {
          body: TITLES_SOURCE,
          type: "text/javascript",
        },
      );
      assert.equal(r.status, 403);
    });
  });

  it("cannot replace a native verb: the server provides loans:mine", async () => {
    await withExample(async (ex) => {
      const r = await call(
        ex,
        "loans",
        "alice",
        "POST",
        "/act/modules?verb=loans:mine&kind=function",
        {
          body: "function invoke() { return JSON.stringify([]); }",
          type: "text/javascript",
        },
      );
      assert.equal(r.status, 403);
      assert.equal(problem(r).restact_code, "forbidden");
      assert.equal(loansOf(await mine(ex, "alice")).length, 2, "the native verb still answers");
    });
  });
});

// Under strict binding a verb deploys on an anchor its deployer owns. If the host leaves /loans or /members absent, the
// first member to PUT it owns the namespace, and the club's own verbs can no longer be told from a member's.
describe("the club's namespaces: a member cannot take them", () => {
  const deployAt = (ex: Example, who: string, verb: string, source = TITLES_SOURCE) =>
    call(ex, "loans", who, "POST", `/act/modules?verb=${verb}&kind=function&calls=loans:mine`, {
      body: source,
      type: "text/javascript",
    });
  const putMember = (ex: Example, who: string) =>
    call(ex, "loans", who, "PUT", `/act/members/${who}`, {
      body: JSON.stringify({ name: who, $policy: { read: "owner", write: "owner" } }),
      type: JSON_TYPE,
    });

  it("refuses a member's PUT of /loans and of a verb on it, so discovery lists only the club's verbs", async () => {
    await withExample(async (ex) => {
      const put = await call(ex, "loans", "alice", "PUT", "/act/loans", {
        body: "{}",
        type: JSON_TYPE,
      });
      assert.equal(put.status, 403, put.text);
      assert.equal(problem(put).restact_code, "forbidden");
      const d = await deployAt(ex, "alice", "loans:all");
      assert.equal(d.status, 403, d.text);
      assert.equal(problem(d).restact_code, "forbidden");
      const disc = await call(ex, "loans", "bob", "GET", "/.well-known/restact");
      const routes = (disc.body as { verbs: { route: string }[] }).verbs.map((v) => v.route);
      assert.ok(routes.includes("loans:mine"), "the discovery read is intercepting");
      assert.ok(!routes.includes("loans:all"), "a member's verb must not sit beside the club's");
    });
  });

  it("refuses a member's PUT of /members and of a verb on it, so no member's code runs under another's object", async () => {
    await withExample(async (ex) => {
      const put = await call(ex, "loans", "bob", "PUT", "/act/members", {
        body: "{}",
        type: JSON_TYPE,
      });
      assert.equal(put.status, 403, put.text);
      assert.equal(problem(put).restact_code, "forbidden");
      const d = await deployAt(
        ex,
        "bob",
        "members/{id}:whoami",
        'function invoke() { return "bobs code ran"; }',
      );
      assert.equal(d.status, 403, d.text);
      assert.equal(problem(d).restact_code, "forbidden");
      await putMember(ex, "alice");
      const r = await call(ex, "loans", "alice", "GET", "/act/members/alice:whoami");
      assert.equal(r.status, 404, r.text);
      assert.doesNotMatch(r.text, /bobs code ran/);
    });
  });

  it("refuses a member's DELETE of /loans", async () => {
    await withExample(async (ex) => {
      const r = await call(ex, "loans", "alice", "DELETE", "/act/loans");
      assert.equal(r.status, 403, r.text);
      assert.equal((await mine(ex, "alice")).status, 200);
    });
  });

  it("still lets each member create their own object and deploy on it, and loans:mine answers", async () => {
    await withExample(async (ex) => {
      assert.equal((await mine(ex, "alice")).status, 200);
      assert.equal((await putMember(ex, "alice")).status, 201);
      const d = await deployAt(ex, "alice", "members/alice:titles");
      assert.equal(d.status, 201, d.text);
      assert.equal((await putMember(ex, "bob")).status, 201);
      assert.equal(
        (await call(ex, "loans", "alice", "GET", "/act/members/alice:titles")).status,
        200,
      );
    });
  });
});

describe("claimAnchors: the host's startup write of /loans and /members", () => {
  const ANCHORS = ["/loans", "/members"];
  const ownerOf = async (objects: ObjectStore, path: string) =>
    (await objects.getObject(path))?.owner;
  // The same store without a write method, as a host's read-only object store would be.
  const withoutPut = (o: ObjectStore): ObjectStore => ({
    consistency: o.consistency,
    atomicConditional: o.atomicConditional,
    getObject: (p, opts) => o.getObject(p, opts),
  });

  it("leaves both anchors owned by the club on a fresh store", async () => {
    const { objects } = memoryStore();
    await claimAnchors(objects);
    for (const path of ANCHORS) assert.equal(await ownerOf(objects, path), CLUB, path);
  });

  it("resolves on a second run over the same store and leaves the anchors unchanged", async () => {
    // A restart on a durable store: putObject with ifVersion null answers false because the object exists.
    const { objects } = memoryStore();
    await claimAnchors(objects);
    const before = await Promise.all(ANCHORS.map((p) => objects.getObject(p)));
    await claimAnchors(objects);
    assert.deepEqual(await Promise.all(ANCHORS.map((p) => objects.getObject(p))), before);
  });

  it("rejects naming the path when a member already owns /loans, and leaves their object alone", async () => {
    const { objects } = memoryStore();
    assert.ok(objects.putObject, "the in-memory store is writable, or this test proves nothing");
    await objects.putObject("/loans", { owner: "alice", members: {} }, null);
    await assert.rejects(claimAnchors(objects), /\/loans/);
    assert.equal(await ownerOf(objects, "/loans"), "alice");
  });

  it("rejects naming the path when a member already owns /members", async () => {
    const { objects } = memoryStore();
    assert.ok(objects.putObject);
    await objects.putObject("/members", { owner: "bob", members: {} }, null);
    await assert.rejects(claimAnchors(objects), /\/members/);
    assert.equal(await ownerOf(objects, "/members"), "bob");
  });

  it("rejects on a store with no putObject and no anchors, rather than skipping", async () => {
    const { objects } = memoryStore();
    const ro = withoutPut(objects);
    assert.equal(ro.putObject, undefined);
    await assert.rejects(claimAnchors(ro), Error);
    assert.equal(await ownerOf(objects, "/loans"), undefined);
  });

  it("resolves on a store with no putObject when the club already owns both anchors", async () => {
    const { objects } = memoryStore();
    await claimAnchors(objects);
    await claimAnchors(withoutPut(objects));
  });
});

describe("what the anchors do not protect", () => {
  // The anchors keep the namespaces, not the names below them: the first creator of a path owns it. The guide says so,
  // so this pins the behaviour it describes.
  it("lets a member create /members/<other> first, after which the other member's own PUT is refused 404", async () => {
    await withExample(async (ex) => {
      const put = (who: string) =>
        call(ex, "loans", who, "PUT", "/act/members/bob", {
          body: JSON.stringify({ name: "bob", $policy: { read: "owner", write: "owner" } }),
          type: JSON_TYPE,
        });
      assert.equal((await put("alice")).status, 201);
      // 404, not 403: the core hides an object the caller may not touch.
      assert.equal((await put("bob")).status, 404);
    });
  });
});

describe("the club's games as objects, from a read-only store of the host's own", () => {
  const row = (ex: Example, id: string, headers?: Record<string, string>) =>
    call(ex, "games", "alice", "GET", `/act/games/${id}`, { headers });

  it("serves a games row as an object with an ETag", async () => {
    await withExample(async (ex) => {
      const r = await row(ex, "1");
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.body, { title: "Catan", min_players: 3, max_players: 4 });
      assert.ok((r.headers.get("etag") ?? "") !== "", "an ETag");
    });
  });

  it("serves a signed-in member other than the first", async () => {
    await withExample(async (ex) => {
      const r = await call(ex, "games", "bob", "GET", "/act/games/3");
      assert.equal(r.status, 200);
      assert.equal((r.body as { title: string }).title, "Wingspan");
    });
  });

  it("answers a conditional GET with 304 and no body while the row is unchanged", async () => {
    await withExample(async (ex) => {
      const etag = (await row(ex, "1")).headers.get("etag") ?? "";
      const r = await row(ex, "1", { "if-none-match": etag });
      assert.equal(r.status, 304);
      assert.equal(r.text, "");
    });
  });

  it("answers 200 with the new row and a new ETag once the row changes in the database", async () => {
    await withExample(async (ex) => {
      const before = (await row(ex, "1")).headers.get("etag") ?? "";
      await ex.db.query("UPDATE games SET title = ? WHERE id = ?", ["Catan Seafarers", 1]);
      const r = await row(ex, "1", { "if-none-match": before });
      assert.equal(r.status, 200);
      assert.equal((r.body as { title: string }).title, "Catan Seafarers");
      assert.notEqual(r.headers.get("etag"), before);
    });
  });

  it("answers 404 for a row that is not there and for a path that is not a game id", async () => {
    await withExample(async (ex) => {
      for (const id of ["9999", "abc", "1/extra"]) {
        const r = await row(ex, id);
        assert.equal(r.status, 404, `games/${id}`);
      }
    });
  });

  it("does not expose the loans table", async () => {
    await withExample(async (ex) => {
      for (const path of ["/act/loans/1", "/act/loans"]) {
        const r = await call(ex, "games", "alice", "GET", path);
        assert.equal(r.status, 404, path);
        assert.doesNotMatch(r.text, /alice|bob/);
      }
    });
  });

  it("refuses a write, and the row is unchanged", async () => {
    await withExample(async (ex) => {
      for (const method of ["PUT", "POST", "DELETE"]) {
        const r = await call(ex, "games", "alice", method, "/act/games/1", {
          body: method === "DELETE" ? undefined : JSON.stringify({ title: "Mine now" }),
          type: JSON_TYPE,
        });
        assert.equal(r.status, 405, method);
        assert.equal(r.headers.get("allow"), "GET, HEAD, OPTIONS", method);
      }
      assert.equal(
        (await row(ex, "1")).text,
        JSON.stringify({ title: "Catan", min_players: 3, max_players: 4 }),
      );
      const creates = await call(ex, "games", "alice", "PUT", "/act/games/77", {
        body: "{}",
        type: JSON_TYPE,
      });
      assert.equal(creates.status, 405);
      assert.equal((await row(ex, "77")).status, 404);
    });
  });

  it("serves one row at one path: a leading zero is 404", async () => {
    await withExample(async (ex) => {
      assert.equal((await row(ex, "01")).status, 404);
      assert.equal((await row(ex, "1")).status, 200);
    });
  });

  it("takes no uploaded verbs: even the owner of a row is refused 405 method-not-allowed", async () => {
    await withExample(async (ex) => {
      const r = await call(
        ex,
        "games",
        CLUB,
        "POST",
        "/act/modules?verb=games/1:peek&kind=function",
        { body: 'function invoke() { return "x"; }', type: "text/javascript" },
      );
      assert.equal(r.status, 405, r.text);
      assert.equal(problem(r).restact_code, "method-not-allowed");
    });
  });
});
