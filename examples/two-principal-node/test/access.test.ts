// Runs the commands of docs/access.md, block by block and in page order, against a core on a loopback port.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { SignJWT } from "jose";

const page = readFileSync(new URL("../../../docs/access.md", import.meta.url), "utf8");

// The sh blocks between a heading and the next one.
function blocks(heading: string): string[] {
  const at = page.indexOf(`\n${heading}\n`);
  assert.ok(at >= 0, `the page has the heading ${heading}`);
  const rest = page.slice(at + heading.length + 2);
  const end = rest.search(/^#{2,3} /m);
  const section = end < 0 ? rest : rest.slice(0, end);
  return [...section.matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map((m) => m[1] as string);
}
const SAFE = blocks("### Change a rule safely");
const ONE = blocks("### Share with one person");
const GROUP = blocks("### Share with a group");

const key = crypto.getRandomValues(new Uint8Array(32));
const token = (sub: string, groups: string[]) =>
  new SignJWT({ groups })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("local")
    .setAudience("restact")
    .setSubject(sub)
    .setExpirationTime("1h")
    .sign(key);

// Where the page's commands run, since one of them saves a file.
const cwd = mkdtempSync(join(tmpdir(), "access-page-"));
let server: Server;
const env: Record<string, string> = {};
// The If-Match of every PUT the core received.
const guards: (string | null)[] = [];

before(async () => {
  const core = createCore({
    basePath: "/restact",
    // The page's commands call no verb.
    runner: { invoke: () => Promise.reject(new Error("no verb runs here")) } as never,
    trustedVerbs: true,
    ...memoryStore(),
    etagKey: crypto.getRandomValues(new Uint8Array(32)),
    principal: bearerProvider({ issuer: "local", audience: "restact", algorithms: ["HS256"], key }),
  });
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [name, vs] of Object.entries(req.headersDistinct))
      for (const v of vs ?? []) headers.append(name, v);
    if (req.method === "PUT") guards.push(headers.get("if-match"));
    const out = await core.fetch(
      new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method as string,
        headers,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      }),
      {},
      req.url as string,
    );
    res.writeHead(out.status, [...out.headers].flat());
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  env.BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}/restact`;
  env.ANN = await token("ann", ["team"]);
  env.BOB = await token("bob", ["team"]);
  env.CARL = await token("carl", []);
});
after(async () => {
  rmSync(cwd, { recursive: true });
  await new Promise((ok) => server.close(ok));
});

// Git for Windows normally puts only Git's cmd directory on PATH. Use its Bash
// and Unix utilities for the guide blocks, even when the caller uses PowerShell.
function shell() {
  const path = process.env.PATH ?? "";
  if (process.platform === "win32") {
    const roots = path
      .split(delimiter)
      .filter((dir) => dir && existsSync(join(dir, "git.exe")))
      .map((dir) => dirname(dir));
    if (process.env.ProgramFiles) roots.push(join(process.env.ProgramFiles, "Git"));
    if (process.env.LOCALAPPDATA) roots.push(join(process.env.LOCALAPPDATA, "Programs", "Git"));
    for (const root of roots) {
      const bash = join(root, "bin", "bash.exe");
      if (existsSync(bash))
        return {
          bash,
          path: [join(root, "mingw64/bin"), join(root, "usr/bin"), path].join(delimiter),
        };
    }
  }
  return { bash: "bash", path };
}
const { bash, path } = shell();
const sh = promisify(execFile);
// The status of each answer the block printed.
// A plain shell, as a reader's is: it goes on after a command that failed. `over` replaces a token.
async function runs(
  block: string | undefined,
  over: Record<string, string> = {},
): Promise<{ statuses: number[]; out: string }> {
  assert.ok(block, "the page has the block");
  const { stdout } = await sh(bash, ["-c", block], {
    cwd,
    env: { PATH: path, ...env, ...over },
  }).catch((e: { stderr?: string; stdout?: string }) => {
    // A refused read leaves the shell's required tag unset. Surface other failures,
    // including a missing Bash, rather than treating them as an empty response.
    if (!e.stderr?.includes("ETAG: no tag")) throw e;
    return { stdout: e.stdout ?? "" };
  });
  return {
    statuses: [...stdout.matchAll(/^HTTP\/1\.1 (\d{3})/gm)].map((m) => Number(m[1])),
    out: stdout,
  };
}
const as = async (who: "ANN" | "BOB" | "CARL" | null, path: string, body?: unknown, more = {}) => {
  const res = await fetch(`${env.BASE}/act/${path}`, {
    method: body === undefined ? "GET" : "PUT",
    headers: {
      ...(who ? { authorization: `Bearer ${env[who]}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...more,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, etag: res.headers.get("etag"), text: await res.text() };
};

describe("docs/access.md", { concurrency: false }, () => {
  it("has the blocks this test runs, and no others", () => {
    assert.deepEqual([SAFE.length, ONE.length, GROUP.length], [1, 3, 3]);
    assert.equal(page.match(/^```sh$/gm)?.length, 7);
  });

  it("Share with one person: Ann's note is hers alone", async () => {
    assert.deepEqual((await runs(ONE[0])).statuses, [201]);
    assert.equal((await as("ANN", "notes/plan")).status, 200);
    assert.equal((await as("BOB", "notes/plan")).status, 404);
    assert.equal((await as(null, "notes/plan")).status, 404);
  });

  it("Share with one person: Bob reads it, Carl does not, and Bob cannot write", async () => {
    const r = await runs(ONE[1]);
    assert.deepEqual(r.statuses, [204, 200]);
    assert.match(r.out, /Launch in May/);
    assert.equal((await as("ANN", "notes/plan")).status, 200);
    assert.equal((await as("CARL", "notes/plan")).status, 404);
    assert.equal((await as("BOB", "notes/plan", { text: "x" })).status, 403);
  });

  it("Share with one person: the write rule it names lets Bob write", async () => {
    const $policy = { read: ["owner", "sub:bob"], write: ["owner", "sub:bob"] };
    assert.equal((await as("ANN", "notes/plan", { $policy })).status, 204);
    assert.equal((await as("BOB", "notes/plan", { seen: true })).status, 200);
  });

  it("Share with one person: Ann takes it back", async () => {
    assert.deepEqual((await runs(ONE[2])).statuses, [204]);
    assert.equal((await as("BOB", "notes/plan")).status, 404);
    assert.equal((await as("ANN", "notes/plan")).status, 200);
  });

  it("Share with a group: members read and write, others see nothing, and only Ann deletes", async () => {
    assert.deepEqual((await runs(GROUP[0])).statuses, [201]);
    assert.equal((await as("CARL", "team/agenda")).status, 404);
    assert.deepEqual((await runs(GROUP[1])).statuses, [200]);
    assert.match((await as("ANN", "team/agenda")).text, /Hiring/);
    const saved = JSON.parse(readFileSync(join(cwd, "agenda.json"), "utf8"));
    assert.deepEqual(saved.items, ["Budget"], "the list and the tag come from one read");
    const { etag } = await as("BOB", "team/agenda");
    assert.equal((await as("ANN", "team/agenda", { items: ["Rooms"] })).status, 200);
    const late = await as("BOB", "team/agenda", { items: ["x"] }, { "if-match": etag as string });
    assert.equal(late.status, 412);
    assert.match((await as("ANN", "team/agenda")).text, /Rooms/);
    const del = await fetch(`${env.BASE}/act/team/agenda`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${env.BOB}` },
    });
    assert.equal(del.status, 403);
  });

  it("Share with a group: Bob's minutes are his, and the team reads them", async () => {
    assert.deepEqual((await runs(GROUP[2])).statuses, [201]);
    assert.equal((await as("ANN", "team/minutes")).status, 200);
    assert.equal((await as("ANN", "team/minutes", { text: "x" })).status, 403);
    assert.equal((await as("CARL", "team/minutes")).status, 404);
  });

  it("Change a rule safely: the new rule holds, and a tag from before it gets 412", async () => {
    const old = (await as("ANN", "notes/plan")).etag as string;
    guards.length = 0;
    assert.deepEqual((await runs(SAFE[0])).statuses, [204]);
    assert.deepEqual(guards, [old]);
    assert.equal((await as("BOB", "notes/plan")).status, 200);
    assert.equal((await as("CARL", "notes/plan")).status, 200);
    const late = await as(
      "ANN",
      "notes/plan",
      { $policy: { read: ["owner"] } },
      { "if-match": old },
    );
    assert.equal(late.status, 412);
    assert.equal((await as("CARL", "notes/plan")).status, 200, "the refused rule was not stored");
  });

  it("Change a rule safely: without a tag nothing is sent, and a policy alone repairs the rule", async () => {
    const only = { $policy: { read: ["sub:bob"] } };
    assert.equal((await as("ANN", "notes/plan", only)).status, 204);
    guards.length = 0;
    assert.deepEqual((await runs(SAFE[0])).statuses, []);
    assert.deepEqual(guards, []);
    assert.equal((await as("CARL", "notes/plan")).status, 404);
    assert.equal((await as("ANN", "notes/plan", { $policy: { read: ["owner"] } })).status, 204);
    assert.equal((await as("ANN", "notes/plan")).status, 200);
    assert.deepEqual((await runs(GROUP[1], { BOB: "expired" })).statuses, []);
  });

  it("Change a rule safely: a tag read just before does not show that the copy of the rule is old", async () => {
    const set = (read: string[], more = {}) => as("ANN", "notes/plan", { $policy: { read } }, more);
    assert.equal((await set(["owner", "sub:bob"])).status, 204);
    assert.equal((await set(["owner"])).status, 204);
    assert.equal((await as("BOB", "notes/plan")).status, 404);
    const tag = (await as("ANN", "notes/plan")).etag as string;
    assert.equal((await set(["owner", "sub:bob"], { "if-match": tag })).status, 204);
    assert.equal((await as("BOB", "notes/plan")).status, 200);
    assert.equal((await set(["owner"])).status, 204);
  });

  // A core of its own for a rule that depends on the host's options.
  const host = (store: ReturnType<typeof memoryStore>, options: object) => {
    const core = createCore({
      basePath: "/restact",
      runner: { invoke: () => Promise.reject(new Error("no verb runs here")) } as never,
      trustedVerbs: true,
      ...store,
      etagKey: new Uint8Array(32).fill(7),
      ...options,
    } as never);
    return async (
      who: string | null,
      method: string,
      path: string,
      body?: string,
      type = "json",
    ) => {
      const url = `/restact/${path}`;
      const headers = {
        ...(who ? { authorization: `Bearer ${env[who]}` } : {}),
        ...(body === undefined
          ? {}
          : { "content-type": type === "json" ? "application/json" : type }),
      };
      const init = { method, headers, ...(body === undefined ? {} : { body }) };
      return (await core.fetch(new Request(`http://localhost${url}`, init), {}, url)).status;
    };
  };
  const signIn = () =>
    bearerProvider({ issuer: "local", audience: "restact", algorithms: ["HS256"], key });

  it("an object without a recorded owner: owner matches whoever is not signed in", async () => {
    const store = memoryStore();
    const nobody = { sub: null, roles: [], groups: [], scopes: [], claims: new Map() };
    const before = host(store, {
      principal: {
        configured: false,
        identityFields: [],
        challenge: "Bearer",
        authenticate: async () => ({ principal: nobody }),
      },
    });
    const body = JSON.stringify({ n: 1, $policy: { read: ["owner"] } });
    assert.equal(await before(null, "PUT", "act/old", body), 201);
    const now = host(store, { principal: signIn() });
    assert.equal(await now(null, "GET", "act/old"), 200);
    assert.equal(await now("ANN", "GET", "act/old"), 404);
  });

  it("a refused person still reads what is public, without the sign-in", async () => {
    const at = host(memoryStore(), {
      principal: signIn(),
      refuseSubject: (s: string) => s === "bob",
    });
    const body = JSON.stringify({ n: 1, $policy: { read: ["public"] } });
    assert.equal(await at("ANN", "PUT", "act/open", body), 201);
    assert.equal(await at("BOB", "GET", "act/open"), 401);
    assert.equal(await at(null, "GET", "act/open"), 200);
  });

  it("with accessors, a get verb's execute list decides a plain read", async () => {
    const at = host(memoryStore(), { principal: signIn(), accessors: true });
    const body = JSON.stringify({ n: 1, $policy: { read: ["public"] } });
    assert.equal(await at("ANN", "PUT", "act/box", body), 201);
    assert.equal(await at("BOB", "GET", "act/box"), 200);
    const verb = "act/modules?verb=box:get&kind=function&exec=owner";
    assert.equal(await at("ANN", "POST", verb, "function invoke() {}", "text/javascript"), 201);
    assert.equal(await at("BOB", "GET", "act/box"), 403);
  });

  const call = (who: "ANN" | "BOB" | "CARL", method: string, path: string, body?: string) =>
    fetch(`${env.BASE}/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${env[who]}`,
        ...(body === undefined ? {} : { "content-type": "text/javascript" }),
      },
      ...(body === undefined ? {} : { body }),
    });
  const VERB = "act/modules?verb=desk:v&kind=action&exec=public&description=Tidies";

  it("adding a verb needs its object, and its policy shows to whoever may read it", async () => {
    assert.equal((await as("ANN", "desk", { n: 1 })).status, 201);
    assert.ok((await call("BOB", "POST", VERB, "function invoke() {}")).status >= 400);
    assert.equal((await call("ANN", "POST", VERB, "function invoke() {}")).status, 201);
    assert.equal((await as("BOB", "desk:v/policy")).status, 403);
    const found = await (await call("BOB", "GET", ".well-known/restact")).text();
    assert.match(found, /Tidies/, "who may call it finds it, with its description");
    assert.equal((await as("ANN", "desk:v/policy", { read: ["sub:bob"] })).status, 200);
    assert.match((await as("BOB", "desk:v/policy")).text, /sub:bob/);
  });

  it("public never lets an anonymous caller write, and a verb keeps others from deleting its object", async () => {
    const $policy = { read: ["public"], write: ["public"], delete: ["public"] };
    assert.equal((await as("ANN", "desk", { $policy })).status, 204);
    assert.equal((await as(null, "desk", { n: 2 })).status, 401);
    assert.equal((await call("BOB", "DELETE", "act/desk")).status, 403);
  });

  it("an owner outside the object's write list can neither change nor remove the verbs on it", async () => {
    const out = { read: ["owner"], write: ["sub:bob"] };
    assert.equal((await as("ANN", "desk", { $policy: out })).status, 204);
    assert.equal((await as("ANN", "desk:v/policy", { execute: ["owner"] })).status, 403);
    assert.equal((await call("ANN", "DELETE", "act/desk:v/code")).status, 403);
    const back = { read: ["owner"], write: ["owner"] };
    assert.equal((await as("ANN", "desk", { $policy: back })).status, 204);
    assert.equal((await call("ANN", "DELETE", "act/desk")).status, 204);
    assert.equal((await as("ANN", "desk:v/policy")).status, 404, "its verb went with it");
  });

  it("a policy names read and holds no empty list, and what it leaves out is the owner's", async () => {
    for (const $policy of [{}, { write: ["owner"] }, { read: [] }])
      assert.equal((await as("ANN", "strict", { $policy })).status, 400);
    assert.equal((await as("ANN", "strict", { $policy: { read: ["public"] } })).status, 201);
    assert.equal((await as("BOB", "strict")).status, 200);
    assert.equal((await as("BOB", "strict", { n: 1 })).status, 403);
    assert.equal((await call("BOB", "DELETE", "act/strict")).status, 403);
  });

  it("owning an object does not reserve the paths below it", async () => {
    assert.equal((await as("ANN", "shelf", { $policy: { read: ["owner"] } })).status, 201);
    assert.equal((await as("CARL", "shelf/x", { n: 1 })).status, 201);
  });

  it("an object does not take the rule of the one above it, and prop: is refused", async () => {
    const $policy = { read: ["owner", "group:team"] };
    assert.equal((await as("ANN", "club", { $policy })).status, 201);
    assert.equal(
      (await as("ANN", "club/private", { n: 1, $policy: { read: ["owner"] } })).status,
      201,
    );
    assert.equal((await as("BOB", "club/private")).status, 404);
    assert.equal((await as("ANN", "club/p", { $policy: { read: ["prop:members"] } })).status, 400);
  });
});
