// Runs the scripted calls and prints one line per call: who asked, what, the status, and the part of the answer that matters.
import { call, createExample, TITLES_SOURCE } from "./example.ts";

const ex = await createExample();
const JSON_TYPE = "application/json";

async function show(
  which: "loans" | "games",
  who: string | null,
  method: string,
  path: string,
  opts: { body?: string; type?: string; headers?: Record<string, string> } = {},
) {
  const r = await call(ex, which, who, method, path, opts);
  // An ETag depends on the per-run key, so the transcript only says whether one came back.
  const etag = r.headers.get("etag");
  const gist = typeof r.body === "string" ? r.text : JSON.stringify(r.body).slice(0, 110);
  console.log(`${(who ?? "anon").padEnd(5)} ${method.padEnd(6)} ${path}`);
  console.log(`      ${r.status}  ${gist}${etag ? "  (with an ETag)" : ""}`);
  return r;
}

async function run() {
  await show("loans", "alice", "GET", "/act/loans:mine");
  await show("loans", "bob", "GET", "/act/loans:mine");
  await show("loans", null, "GET", "/act/loans:mine");
  await show("loans", "alice", "POST", "/act/loans:return", {
    body: '{"loan":1}',
    type: JSON_TYPE,
  });
  await show("loans", "alice", "POST", "/act/loans:return", {
    body: '{"loan":1}',
    type: JSON_TYPE,
  });
  await show("loans", "alice", "POST", "/act/loans:return", {
    body: '{"loan":2}',
    type: JSON_TYPE,
  });
  await show("loans", "alice", "GET", "/act/loans:mine");

  // A member's verb hangs off an object the member owns: PUT the object, then deploy the verb at a route under it.
  // The verb is the member's alone unless `exec=public` lets others run it.
  await show("loans", "alice", "PUT", "/act/members/alice", {
    body: JSON.stringify({ name: "alice", $policy: { read: "owner", write: "owner" } }),
    type: JSON_TYPE,
  });
  await show(
    "loans",
    "alice",
    "POST",
    "/act/modules?verb=members/alice:titles&kind=function&calls=loans:mine&exec=public",
    {
      body: TITLES_SOURCE,
      type: "text/javascript",
    },
  );
  await show("loans", "alice", "GET", "/act/members/alice:titles");
  await show("loans", "bob", "GET", "/act/members/alice:titles");

  const row = await show("games", "alice", "GET", "/act/games/1");
  await show("games", "alice", "GET", "/act/games/1", {
    headers: { "if-none-match": row.headers.get("etag") ?? "" },
  });
  await show("games", "alice", "PUT", "/act/games/1", {
    body: '{"title":"Mine now"}',
    type: JSON_TYPE,
  });
  await show("games", "alice", "GET", "/act/games/9999");
}

try {
  await run();
} finally {
  await ex.close();
}
