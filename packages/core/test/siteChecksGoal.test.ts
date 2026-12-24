// The goal of ADR 0049: a site puts one `check` on `/` with no `skip`, and nothing an uploader controls leaves the
// server unjudged. Each row is one exit, run with a harmless word, which goes out as usual, and then with the marker.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { calls } from "./compose.helpers.ts";
import { seed } from "./dataPlane.helpers.ts";
import { who } from "./invoke.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { enc, act as nativeAct, fn as nativeFn, VerbErrorClass } from "./native.helpers.ts";
import { backendOf, MOUNTS } from "./secrets.helpers.ts";
import {
  type Answer,
  type Deploy,
  imports,
  MARKER,
  mcpCall,
  put,
  type SiteResult,
  siteRig,
} from "./siteChecks.helpers.ts";
import { dep, KEY, putRef } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";

const WORD = "heron";
const PUBLIC = { read: ["public"], write: ["public"] };
const dec = (b: unknown) => new TextDecoder().decode(b as Uint8Array);
const NONE = new Uint8Array();

// What a client got: the status the exit means, and every piece of text that came with it.
type Got = { status: number; texts: string[] };
const unescaped = (s: string) =>
  s.replace(/%([0-9a-f]{2})/gi, (_, x: string) => String.fromCharCode(Number.parseInt(x, 16)));
async function http(res: Response): Promise<Got> {
  const fields = [...res.headers].flatMap(([k, v]) => [k, v, unescaped(v)]);
  return { status: res.status, texts: [res.statusText, ...fields, await res.text()] };
}

type World = Awaited<ReturnType<typeof world>>;
// One core with everything on and the one check.
async function world() {
  const cell = { word: WORD };
  const asked = { n: 0 };
  const check = ({ strings }: SiteResult) => {
    asked.n++;
    return strings !== null && !strings.some((s) => s.normalize("NFKC").includes(MARKER));
  };
  const Err = VerbErrorClass();
  const said = () => enc(JSON.stringify(cell.word));
  const r = siteRig({
    accessors: { implicitBinding: "allow" },
    mcp: true,
    secrets: { mounts: MOUNTS, backend: backendOf() },
    webhooks: { ledger: recordingLedger({ durable: true }).ledger, audit: () => {} },
    idempotency: { ledger: recordingLedger().ledger },
    nativeVerbs: [
      nativeFn("native/say:f", said),
      nativeFn("native/fail:f", () => {
        throw new Err("conflict", cell.word);
      }),
      nativeAct("native/do:h", said),
    ],
    siteChecks: [{ under: "/", check }],
  });
  return Object.assign(r, { cell, asked });
}

// Deploys `route` to answer from the word of the moment.
const verb = (w: World, route: string, f: (word: string) => Answer, o: Deploy = {}) =>
  put(w, route, () => f(w.cell.word), o);
const body = (word: string): Answer => ({ body: JSON.stringify(word) });
const FN = { kind: "function", http: false } as const;
const ACT = { kind: "action", http: false } as const;
const get = (w: World, path: string, headers: Record<string, string> = {}, method = "GET") =>
  w.call(method, path, { as: "alice", headers }).then(http);
const post = (w: World, path: string, headers: Record<string, string> = {}) =>
  w.call("POST", path, { as: "alice", body: "x", headers }).then(http);

// A parent at `route` that answers with its child's bytes, or passes the child's refusal on.
const passing = (w: World, route: string, child: string, o: Deploy) =>
  put(
    w,
    route,
    async (c) => {
      try {
        const call = { remainingMs: c.opts.deadlineMs as number };
        return { body: dec(await imports(c).compose.invoke(child, NONE, call)) };
      } catch (e) {
        const { code, message } = e as { code: string; message: string };
        return { raise: { code, message, minted: true } };
      }
    },
    { ...o, query: calls(child) },
  );

// Stores the word at `path`, as something other than this server's write path would.
async function holding(w: World, path: string) {
  const now = await w.inner.getObject(path);
  const members = { name: w.cell.word };
  if (!now) await seed(w.inner, path, { owner: "alice", policy: PUBLIC, members });
  else assert.ok(await w.inner.putObject?.(path, { ...now, members }, now.version));
}
const OBJ = "/toys/ball";
const put_ = (w: World, path: string) =>
  w.call("PUT", path, { as: "alice", body: { name: w.cell.word } }).then(http);

async function tool(w: World, name: string, args: object): Promise<Got> {
  const { sent, result } = await mcpCall(w, name, args);
  return { status: result.isError ? (result.structuredContent?.status ?? 0) : 200, texts: [sent] };
}

type Row = {
  exit: "function" | "error" | "object" | "response" | "action";
  name: string;
  setup?: (w: World) => Promise<unknown>;
  // One request for the word of the moment.
  send: (w: World) => Promise<Got>;
  // The control's status, 200 unless given, and the refusal's, 422 unless given.
  usual?: number;
  refused?: number;
  // The control's answer holds no content: a HEAD, a 304.
  mute?: boolean;
};

// No row for `Cache-Control`: the server admits no text of the verb's own there.
const fnRow = (name: string, send: Row["send"], more: Partial<Row> = {}): Row => ({
  exit: "function",
  name,
  setup: (w) => verb(w, "f/a:f", body, FN),
  send,
  ...more,
});

// The header cases of an HTTP verb's answer.
const field = (
  name: string,
  header: (word: string) => [string, string],
  o: Deploy = {},
  more: Partial<Row> & { status?: number } = {},
): Row => ({
  exit: "response",
  name,
  setup: (w) =>
    verb(
      w,
      "r/a:h",
      (x) => ({
        ...(more.status ? { status: more.status } : {}),
        body: '"x"',
        fields: [header(x)],
      }),
      o,
    ),
  send: (w) => (o.kind === "function" ? get(w, "/r/a:h") : post(w, "/r/a:h")),
  ...more,
});

// A verified delivery; each word is its own, so none replays another.
async function delivery(w: World): Promise<Got> {
  const payload = new TextEncoder().encode(`payload ${w.cell.word}`);
  const headers = {
    "content-type": "application/octet-stream",
    ...signed("github", KEY, payload, { t: Math.floor(Date.now() / 1000) }),
  };
  return http(await w.call("POST", "/a/b:v", { as: "bob", body: payload, headers }));
}

const ROWS: Row[] = [
  fnRow("GET", (w) => get(w, "/f/a:f")),
  fnRow("HEAD", (w) => get(w, "/f/a:f", {}, "HEAD"), { mute: true }),
  // `*` stands for any tag the client holds.
  fnRow("an old tag", (w) => get(w, "/f/a:f", { "if-none-match": "*" }), {
    usual: 304,
    mute: true,
  }),
  fnRow("an inherited address", (w) => get(w, "/f/a/deep/er:f")),
  {
    exit: "function",
    name: "a composed child passed on",
    setup: async (w) => {
      await verb(w, "f/kid:f", body, FN);
      await passing(w, "f/parent:f", "f/kid:f", FN);
    },
    send: (w) => get(w, "/f/parent:f"),
  },
  fnRow("call_function", (w) => tool(w, "call_function", { route: "f/a:f" })),
  fnRow("core.invoke", async (w) => {
    const out = await w.core.invoke("f/a:f", NONE, { principal: who("alice") });
    return out.ok
      ? { status: 200, texts: [out.contentType, dec(out.output)] }
      : { status: out.status, texts: [JSON.stringify(out)] };
  }),
  { exit: "function", name: "native", send: (w) => get(w, "/native/say:f") },

  {
    exit: "error",
    name: "a thrown text",
    setup: (w) => verb(w, "e/a:f", (x) => ({ raise: { code: "oops", message: x } }), FN),
    send: (w) => get(w, "/e/a:f"),
    usual: 422,
  },
  {
    exit: "error",
    name: "a thrown code",
    setup: (w) => verb(w, "e/a:f", (x) => ({ raise: { code: x, message: "oops" } }), FN),
    send: (w) => get(w, "/e/a:f"),
    usual: 422,
  },
  {
    exit: "error",
    name: "a refused setter",
    setup: (w) => verb(w, "e/set:h", (x) => ({ body: '"x"', fields: [[`x-${x}`, "1"]] })),
    send: (w) => post(w, "/e/set:h"),
    usual: 500,
  },
  {
    exit: "error",
    name: "a child's error passed on",
    setup: async (w) => {
      await verb(w, "e/kid:f", (x) => ({ raise: { code: "oops", message: x } }), FN);
      await passing(w, "e/parent:f", "e/kid:f", FN);
    },
    send: (w) => get(w, "/e/parent:f"),
    usual: 422,
  },
  {
    exit: "error",
    name: "a native VerbError",
    send: (w) => get(w, "/native/fail:f"),
    usual: 409,
  },

  ...(
    [
      ["GET", (w: World) => get(w, OBJ), {}],
      ["HEAD", (w: World) => get(w, OBJ, {}, "HEAD"), { mute: true }],
      [
        "an old tag",
        (w: World) => get(w, OBJ, { "if-none-match": "*" }),
        { usual: 304, mute: true },
      ],
      ["?meta=policy", (w: World) => get(w, `${OBJ}?meta=policy`), {}],
      ["get_object", (w: World) => tool(w, "get_object", { path: OBJ }), {}],
    ] as const
  ).map(
    ([name, send, more]): Row => ({
      exit: "object",
      name,
      ...more,
      send: async (w) => {
        await holding(w, OBJ);
        return send(w);
      },
    }),
  ),
  {
    exit: "object",
    name: "a read an accessor takes",
    setup: async (w) => {
      await seed(w.inner, "/acc/one", { owner: "alice", policy: PUBLIC, members: {} });
      await verb(w, "acc/one:get", body, FN);
    },
    send: (w) => get(w, "/acc/one"),
  },
  {
    exit: "object",
    name: "PUT that creates",
    send: (w) => put_(w, `/toys/new-${w.cell.word}-${w.asked.n}`),
    usual: 201,
    refused: 201,
  },
  {
    exit: "object",
    name: "PUT that updates",
    setup: (w) => seed(w.inner, OBJ, { owner: "alice", policy: PUBLIC, members: {} }),
    send: (w) => put_(w, OBJ),
    refused: 204,
  },

  {
    exit: "response",
    name: "the body",
    setup: (w) => verb(w, "r/a:h", body),
    send: (w) => post(w, "/r/a:h"),
  },
  field("Content-Language", (x) => ["Content-Language", x]),
  field("Content-Disposition", (x) => ["Content-Disposition", `attachment; filename="${x}"`]),
  // The first letter is escaped, so only the decoded name holds the word.
  field("an encoded filename*", (x) => [
    "Content-Disposition",
    `attachment; filename*=UTF-8''%${x.charCodeAt(0).toString(16)}${x.slice(1)}`,
  ]),
  field(
    "Location",
    (x) => ["Location", `/${x}`],
    { query: "redirects=same-origin" },
    { status: 303, usual: 303 },
  ),
  {
    exit: "response",
    name: "a 404",
    setup: (w) => verb(w, "r/a:h", (x) => ({ status: 404, body: JSON.stringify(x) })),
    send: (w) => post(w, "/r/a:h"),
    usual: 404,
  },
  {
    // `strings` is null for these bytes, so the check refuses them: the control sends the word as text.
    exit: "response",
    name: "a binary body",
    setup: (w) =>
      put(
        w,
        "r/a:h",
        () =>
          w.cell.word === MARKER
            ? { body: new Uint8Array([0xff, ...enc(MARKER)]) }
            : { body: w.cell.word },
        { produces: "text/plain" },
      ),
    send: (w) => post(w, "/r/a:h"),
  },
  {
    exit: "response",
    name: "a webhook delivery",
    setup: async (w) => {
      await putRef(w);
      w.verbs.set("hook", () => body(w.cell.word));
      const res = await dep(w, { src: "hook" });
      assert.equal(res.status, 201, await res.clone().text());
    },
    send: delivery,
  },
  {
    exit: "response",
    name: "an HTTP child passed on",
    setup: async (w) => {
      await verb(w, "r/kid:h", body);
      await passing(w, "r/parent:h", "r/kid:h", ACT);
    },
    send: (w) => post(w, "/r/parent:h"),
  },

  {
    exit: "action",
    name: "uploaded",
    setup: (w) => verb(w, "x/a:h", body, ACT),
    send: (w) => post(w, "/x/a:h"),
  },
  { exit: "action", name: "native", send: (w) => post(w, "/native/do:h") },
  {
    exit: "action",
    name: "by accessor",
    setup: async (w) => {
      await seed(w.inner, "/acc/two", { owner: "alice", policy: PUBLIC, members: {} });
      await verb(w, "acc/two:update", body, ACT);
    },
    send: (w) => put_(w, "/acc/two"),
  },
  {
    exit: "action",
    name: "call_action",
    setup: (w) => verb(w, "x/a:h", body, ACT),
    send: (w) => tool(w, "call_action", { route: "x/a:h" }),
  },
  {
    exit: "action",
    name: "with an Idempotency-Key",
    setup: (w) => verb(w, "x/a:h", body, ACT),
    send: (w) => post(w, "/x/a:h", { "idempotency-key": `key-${w.cell.word}` }),
  },
];

describe("one check on a whole site", () => {
  for (const exit of ["function", "error", "object", "response", "action"] as const) {
    describe(exit, () => {
      for (const row of ROWS.filter((x) => x.exit === exit)) {
        it(row.name, async () => {
          // the accessor rig's binding warning
          mock.method(console, "warn", () => {});
          const w = await world();
          await row.setup?.(w);

          const control = await row.send(w);
          assert.equal(control.status, row.usual ?? 200, `control: ${control.texts.join(" | ")}`);
          if (!row.mute) {
            assert.ok(
              control.texts.some((s) => s.includes(WORD)),
              `control: the word goes out: ${control.texts.join(" | ")}`,
            );
          }

          w.cell.word = MARKER;
          const before = w.asked.n;
          const got = await row.send(w);
          const all = got.texts.join(" | ");
          assert.ok(!all.includes(MARKER), `the marker left the server: ${all}`);
          assert.equal(got.status, row.refused ?? 422, all);
          assert.ok(w.asked.n > before, "the check judged it");
        });
      }
    });
  }
});
