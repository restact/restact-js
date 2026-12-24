// ADR 0049 over HTTP, shared by the Hono and Express adapters: the contract's two-hour club evening on one route and a
// word check on the whole site.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { Core, CoreOptions, Principal } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";
import type { SitePrepareCall, SiteResult } from "../src/types.ts";
import { MARKER, PLAN, RESULT_REFUSED, SKIP } from "./siteChecks.helpers.ts";

const BASE = "/restact";

type Served = { origin: string; close(): Promise<void> };
export type SiteChecksAdapter = { name: string; serve(core: Core): Promise<Served> };

const ALICE: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

type Game = { id: string; minutes: number };
// The club's bounded projection of the catalog: IDs and durations only, null for a malformed row or a repeated ID.
function gameRows(value: unknown): Game[] | null {
  if (!Array.isArray(value) || value.length > 32) return null;
  const rows: Game[] = [];
  for (const g of value) {
    if (typeof g?.id !== "string" || !Number.isInteger(g.minutes) || g.minutes <= 0) return null;
    if (rows.some((r) => r.id === g.id)) return null;
    rows.push({ id: g.id, minutes: g.minutes });
  }
  return rows;
}

// The contract's example.
async function clubEvening({ read }: SitePrepareCall) {
  const games = gameRows(await read({ path: "lineup", member: "games", owner: "admin" }));
  if (games === null) return null;
  const minutes = new Map(games.map((g) => [g.id, g.minutes]));
  return {
    maxBytes: 512,
    input: games,
    accept(ids: unknown) {
      return (
        Array.isArray(ids) &&
        ids.length <= 5 &&
        new Set(ids).size === ids.length &&
        ids.every((id) => minutes.has(id)) &&
        ids.reduce((sum: number, id) => sum + (minutes.get(id) as number), 0) <= 120
      );
    },
  };
}

const banned = new RegExp(MARKER, "i");
const noBannedWords = ({ strings }: SiteResult) =>
  strings !== null && !strings.some((text) => banned.test(text.normalize("NFKC")));

const games = (second: number) => [
  { id: "ada", minutes: 45, notes: "not part of the ranking input" },
  { id: "bel", minutes: second },
];

type Runner = CoreOptions["runner"];
type ResponseImport = { setHeader(name: string, value: string): void; setStatus(n: number): void };
// Without a runner, a verb answers with its own source, so a test sets the answer by deploying it.
async function coreOf(runner?: Runner, more: unknown[] = [], httpVerbs = false) {
  const m = memoryStore();
  const version = await m.objects.putObject?.(
    "/lineup",
    { owner: "admin", members: { games: games(75) }, policy: { read: ["public"] } } as never,
    null,
  );
  assert.equal(typeof version, "string", "the catalog is stored");
  const inputs: string[] = [];
  const echo = {
    preempts: true,
    httpFrames: true,
    invoke: (source: string, input: Uint8Array, opts: { http?: boolean; imports?: unknown }) => {
      inputs.push(dec(input));
      // An HTTP verb's answer is its source too; one that names "lost" answers 404.
      if (opts.http) {
        const { response } = opts.imports as { response: ResponseImport };
        response.setHeader("content-language", "en");
        if (source.includes("lost")) response.setStatus(404);
      }
      return Promise.resolve({ ok: true as const, value: enc(source) });
    },
  };
  const hooks = { prepared: 0 };
  const core = createCore({
    basePath: BASE,
    runner: runner ?? (echo as unknown as Runner),
    etagKey: "k".repeat(32),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    objectBinding: "implicit",
    principal: {
      configured: true,
      identityFields: ["authorization"],
      challenge: "Bearer",
      authenticate: () => Promise.resolve({ principal: ALICE }),
    },
    siteChecks: [
      { under: "/", check: noBannedWords, skip: SKIP },
      {
        route: PLAN,
        prepare: (call: SitePrepareCall) => {
          hooks.prepared++;
          return clubEvening(call);
        },
      },
      ...more,
    ],
    ...(httpVerbs ? { httpVerbs: {} } : {}),
    ...(runner ? { requestTimeoutMs: 120_000 } : {}),
  } as unknown as CoreOptions);
  async function saveCatalog(second: number) {
    const rec = await m.objects.getObject("/lineup");
    assert.ok(rec);
    const next = { ...rec, members: { games: games(second) } };
    assert.ok(await m.objects.putObject?.("/lineup", next, rec.version));
  }
  return { core, inputs, hooks, saveCatalog };
}

export function siteChecksSuite(a: SiteChecksAdapter) {
  const open: Served[] = [];
  after(async () => {
    for (const s of open) await s.close();
  });

  async function boot(runner?: Runner, more?: unknown[], httpVerbs?: boolean) {
    const c = await coreOf(runner, more, httpVerbs);
    const srv = await a.serve(c.core);
    open.push(srv);
    const send = (route: string, init: RequestInit = {}) =>
      fetch(`${srv.origin}${BASE}/act/${route}`, init);
    const deploy = async (route: string, src: string, query = "") => {
      const res = await fetch(
        `${srv.origin}${BASE}/act/modules?verb=${encodeURIComponent(route)}&kind=function${query}`,
        { method: "POST", headers: { "content-type": "application/javascript" }, body: src },
      );
      assert.ok(res.status === 200 || res.status === 201, `${route}: ${await res.clone().text()}`);
    };
    return { ...c, origin: srv.origin, send, deploy };
  }

  async function refused(res: Response) {
    assert.equal(res.status, 422, await res.clone().text());
    assert.equal(res.headers.get("etag"), null);
    assert.match(res.headers.get("cache-control") ?? "", /\bprivate\b/);
    const body = (await res.json()) as { restact_code: string; detail: string };
    assert.equal(body.restact_code, "result-refused");
    assert.equal(body.detail, RESULT_REFUSED);
  }

  // The word check again, on stored objects, which the site-wide one skips.
  const OBJECTS = [{ under: "notes", check: noBannedWords, skip: ["actions"] }];
  async function notes() {
    const s = await boot(undefined, OBJECTS);
    const url = (path: string) => `${s.origin}${BASE}/act/${path}`;
    const save = (path: string, body: unknown) =>
      fetch(url(path), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const read = (path: string, init: RequestInit = {}) => fetch(url(path), init);
    return { save, read };
  }
  const isPrivate = (res: Response) =>
    assert.match(res.headers.get("cache-control") ?? "", /\bprivate\b/);

  // An HTTP action at open:do, whose answer the site-wide word check judges.
  async function httpAction() {
    const s = await boot(undefined, [], true);
    const deploy = async (src: string) => {
      const res = await fetch(
        `${s.origin}${BASE}/act/modules?verb=${encodeURIComponent("open:do")}&kind=action&http=true`,
        { method: "POST", headers: { "content-type": "application/javascript" }, body: src },
      );
      assert.ok(res.status === 200 || res.status === 201, await res.clone().text());
    };
    const run = () => s.send("open:do", { method: "POST", body: "x" });
    return { deploy, run };
  }

  describe(`site checks over HTTP (${a.name})`, () => {
    for (const [status, word] of [
      [200, "a heron"],
      [404, "a lost heron"],
    ] as const) {
      it(`an HTTP action's ${status} is sent when accepted and refused with the marker`, async () => {
        const s = await httpAction();
        await s.deploy(JSON.stringify([word]));
        const res = await s.run();
        assert.equal(res.status, status, await res.clone().text());
        assert.equal(await res.text(), JSON.stringify([word]));
        assert.equal(res.headers.get("content-language"), "en");
        await s.deploy(JSON.stringify([`${word} ${MARKER}`]));
        const out = await s.run();
        assert.equal(out.headers.get("content-language"), null);
        await refused(out);
      });
    }

    it("an action's answer is sent when accepted and refused with the marker", async () => {
      const s = await boot(undefined, [{ under: "open", check: noBannedWords, skip: ["objects"] }]);
      const deploy = async (word: string) => {
        const res = await fetch(
          `${s.origin}${BASE}/act/modules?verb=${encodeURIComponent("open:act")}&kind=action`,
          {
            method: "POST",
            headers: { "content-type": "application/javascript" },
            body: JSON.stringify([word]),
          },
        );
        assert.ok(res.status === 200 || res.status === 201, await res.clone().text());
      };
      const run = () => s.send("open:act", { method: "POST", body: "x" });
      await deploy("a heron");
      const res = await run();
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), '["a heron"]');
      await deploy(`a ${MARKER}`);
      await refused(await run());
    });

    it("an accepted object is written and read with its body and tag", async () => {
      const s = await notes();
      const created = await s.save("notes/one", { text: "a heron" });
      assert.equal(created.status, 201, await created.clone().text());
      assert.equal(await created.text(), '{"text":"a heron"}');
      const tag = created.headers.get("etag") as string;
      assert.ok(tag);
      const got = await s.read("notes/one");
      assert.equal(got.status, 200);
      assert.equal(await got.text(), '{"text":"a heron"}');
      assert.equal(got.headers.get("etag"), tag);
      isPrivate(got);
      const head = await s.read("notes/one", { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("etag"), tag);
      const same = await s.read("notes/one", { headers: { "if-none-match": tag } });
      assert.equal(same.status, 304);
      isPrivate(same);
      const updated = await s.save("notes/one", { text: "a wren" });
      assert.equal(updated.status, 200, await updated.clone().text());
      assert.equal(await updated.text(), '{"text":"a wren"}');
    });

    it("a refused object is stored, answered with nothing and refused to a reader", async () => {
      const s = await notes();
      for (const status of [201, 204]) {
        const written = await s.save("notes/two", { text: MARKER });
        assert.equal(written.status, status, await written.clone().text());
        assert.equal(await written.text(), "");
        assert.equal(written.headers.get("content-type"), null);
        assert.equal(written.headers.get("etag"), null);
        isPrivate(written);
      }
      await refused(await s.read("notes/two"));
      const head = await s.read("notes/two", { method: "HEAD" });
      assert.equal(head.status, 422);
      assert.equal(head.headers.get("etag"), null);
      assert.equal(await head.text(), "");
      await refused(await s.read("notes/two", { headers: { "if-none-match": "*" } }));
    });

    it("an answer within the list and the time is sent, from the catalog's rows", async () => {
      const s = await boot();
      await s.deploy(PLAN, '["ada","bel"]');
      const res = await s.send(PLAN);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), '["ada","bel"]');
      assert.match(res.headers.get("cache-control") ?? "", /\bprivate\b/);
      assert.ok(res.headers.get("etag"));
      assert.equal(s.hooks.prepared, 1);
      assert.deepEqual(
        s.inputs.map((i) => JSON.parse(i)),
        [
          [
            { id: "ada", minutes: 45 },
            { id: "bel", minutes: 75 },
          ],
        ],
      );
    });

    it("an answer outside the list is refused to GET and HEAD", async () => {
      const s = await boot();
      await s.deploy(PLAN, '["ada","zed"]');
      await refused(await s.send(PLAN));
      const head = await s.send(PLAN, { method: "HEAD" });
      assert.equal(head.status, 422);
      assert.equal(head.headers.get("etag"), null);
      assert.equal(await head.text(), "");
      assert.equal(s.inputs.length, 2, "the guest ran for both");
    });

    it("a conditional GET after the catalog changed is refused, not 304", async () => {
      const s = await boot();
      await s.deploy(PLAN, '["ada","bel"]');
      const first = await s.send(PLAN);
      assert.equal(first.status, 200, await first.clone().text());
      const headers = { "if-none-match": first.headers.get("etag") ?? "" };
      assert.equal((await s.send(PLAN, { headers })).status, 304, "control: unchanged");
      await s.saveCatalog(76);
      await refused(await s.send(PLAN, { headers }));
    });

    it("a POST to the covered function is a private 405", async () => {
      const s = await boot();
      await s.deploy(PLAN, '["ada"]');
      const res = await s.send(PLAN, { method: "POST", body: "x" });
      assert.equal(res.status, 405, await res.clone().text());
      assert.match(res.headers.get("cache-control") ?? "", /\bprivate\b/);
      assert.equal(s.hooks.prepared, 0);
    });

    it("an async check accepts and refuses", async () => {
      let asked = 0;
      const check = async ({ strings }: SiteResult) => {
        asked++;
        await new Promise((f) => setImmediate(f));
        return !strings?.includes("a crow");
      };
      const s = await boot(undefined, [{ under: "open", check, skip: SKIP }]);
      await s.deploy("open:say", JSON.stringify(["a heron"]));
      const res = await s.send("open:say");
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), '["a heron"]');
      await s.deploy("open:say", JSON.stringify(["a crow"]));
      await refused(await s.send("open:say"));
      assert.equal(asked, 2);
    });

    it("the word check holds on the whole site", async () => {
      const s = await boot();
      await s.deploy("open:say", JSON.stringify(["a heron"]));
      assert.equal((await s.send("open:say")).status, 200);
      await s.deploy("open:say", JSON.stringify([`a ${MARKER}`]));
      await refused(await s.send("open:say"));
      assert.equal(s.hooks.prepared, 0, "no preparation covers it");
    });
  });
}

// The ranking script runs for real, so the input the hook prepared reaches a guest.
export function rankingOnThePool(a: SiteChecksAdapter) {
  describe(`a ranking script on the Node pool (${a.name})`, () => {
    it("ranks the prepared rows, and the two-hour limit holds", async () => {
      const pool = await makePool();
      let srv: Served | undefined;
      try {
        const c = await coreOf(pool as never);
        srv = await a.serve(c.core);
        const route = encodeURIComponent(PLAN);
        const deployed = await fetch(
          `${srv.origin}${BASE}/act/modules?verb=${route}&kind=function&wall_ms=30000`,
          {
            method: "POST",
            headers: { "content-type": "application/javascript" },
            body: "function invoke(input) { return JSON.stringify(JSON.parse(input).map((g) => g.id)); }",
          },
        );
        assert.equal(deployed.status, 201, await deployed.clone().text());
        const url = `${srv.origin}${BASE}/act/${PLAN}`;
        const res = await fetch(url);
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(await res.text(), '["ada","bel"]');
        await c.saveCatalog(76);
        assert.equal((await fetch(url)).status, 422);
      } finally {
        await srv?.close();
        await pool.close();
      }
    });
  });
}
