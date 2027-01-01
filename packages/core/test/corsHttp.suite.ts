// ADR 0048 over HTTP, shared by the Hono and Express adapters: restactCors in front of the core, and the bare
// mount beside it as the control for what the core itself answers. Case numbers are those of the #705 test list.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { Core, CoreOptions, Principal, PrincipalProvider } from "../src/index.ts";
import { createCore, memoryLedger, memoryStore } from "../src/index.ts";
import {
  MCP_REQUEST_FIELDS,
  METHODS,
  REQUEST_FIELDS,
  RESPONSE_FIELDS,
  selected,
} from "./cors.helpers.ts";
import { DISCOVERY, spyStore } from "./helpers.ts";
import { enc, fn } from "./native.helpers.ts";
import { backendOf } from "./secrets.helpers.ts";

const BASE = "/restact";
const OK = "https://app.example";

type Served = { origin: string; port: number; close(): Promise<void> };
export type CorsAdapter = {
  name: string;
  // With `helper`, restactCors is mounted in front. Between it and the core sits a middleware that answers 429 on a
  // path ending /limited and throws on one ending /boom.
  serve(core: Core, o: { helper: boolean }): Promise<Served>;
  raw(port: number, lines: string[]): Promise<{ status: number; head: string; body: string }>;
};

const person = (sub: string): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});

type Opts = {
  provider?: "refuse" | "throw";
  origins?: string[] | null; // null leaves the option out
  compute?: boolean;
  features?: "http" | "webhooks";
  mcp?: false; // the facet is on by default
};

// A real core over memoryStore() with spies on the stores and a count of the provider's calls.
async function coreOf(o: Opts = {}) {
  const m = memoryStore();
  const objects = spyStore(m.objects);
  const verbs = spyStore(m.verbs);
  await m.objects.putObject?.(
    "/pets",
    { owner: "alice", members: {}, policy: { read: ["public"], write: ["owner"] } } as never,
    null,
  );
  const auth = { calls: 0 };
  // x-sub picks the caller, alice by default; "refuse" and "boom" are the provider's two failures.
  const provider: PrincipalProvider = {
    configured: true,
    identityFields: ["authorization"],
    challenge: 'Bearer realm="restact"',
    authenticate: (req: Request) => {
      auth.calls++;
      const sub = req.headers.get("x-sub") ?? "alice";
      if (o.provider === "throw" || sub === "boom") throw new Error("provider down");
      if (o.provider === "refuse" || sub === "refuse") {
        return Promise.resolve({ refuse: "unauthorized" as const });
      }
      return Promise.resolve({ principal: person(sub) });
    },
  };
  const http = o.features !== undefined;
  const core = createCore({
    basePath: BASE,
    runner: {
      preempts: true,
      computeUnits: o.compute === true,
      ...(http ? { httpFrames: true } : {}),
      invoke: (_s: string, input: Uint8Array) =>
        Promise.resolve({ ok: true as const, value: input, computeUnits: 12 }),
    },
    etagKey: "k".repeat(32),
    objects,
    verbs,
    artifacts: m.artifacts,
    principal: provider,
    objectBinding: "implicit",
    mcp: o.mcp ?? { maxRequestBytes: 256 },
    nativeVerbs: [fn("pets:feed", () => enc("fed"))],
    ...(o.origins === null ? {} : { origins: o.origins ?? [OK] }),
    ...(http ? { httpVerbs: {} } : {}),
    ...(o.features === "webhooks"
      ? {
          secrets: { backend: backendOf() },
          webhooks: { ledger: { ...memoryLedger(), durable: true } },
        }
      : {}),
  } as unknown as CoreOptions);
  return { core, objects, verbs, auth, store: m.objects };
}

const list = (v: string | null) => (v ?? "").split(",").map((s) => s.trim());
const sorted = (v: readonly string[]) => [...v].sort();
const corsFields = (h: Headers) => [...h.keys()].filter((k) => k.startsWith("access-control-"));
const varyNames = (res: Response) =>
  list(res.headers.get("vary"))
    .filter(Boolean)
    .map((s) => s.toLowerCase());

type Init = { method?: string; headers?: Record<string, string>; body?: string };
const preflightHeaders = (origin: string, method = "PUT") => ({
  origin,
  "access-control-request-method": method,
});
const JSON_TYPE = { "content-type": "application/json" };

export function corsSuite(a: CorsAdapter) {
  const open: Served[] = [];
  after(async () => {
    for (const s of open) await s.close();
  });

  async function boot(o: Opts & { helper?: boolean; wrap?: (c: Core) => Core } = {}) {
    const c = await coreOf(o);
    const srv = await a.serve(o.wrap ? o.wrap(c.core) : c.core, { helper: o.helper ?? true });
    open.push(srv);
    const send = async (path: string, init: Init = {}) => {
      const res = await fetch(`${srv.origin}${path}`, init);
      // Case 13, on every answer of the suite: credentials are never allowed.
      assert.equal(res.headers.get("access-control-allow-credentials"), null, path);
      return res;
    };
    const preflight = (path: string, origin = OK, method = "PUT") =>
      send(path, { method: "OPTIONS", headers: preflightHeaders(origin, method) });
    return { ...c, srv, send, preflight };
  }

  // The origin and the expose list, as ADR 0048 puts them on every answer to a listed origin.
  function assertExposed(res: Response, expose: string | null, what: string) {
    assert.equal(res.headers.get("access-control-allow-origin"), OK, what);
    assert.ok(res.headers.get("access-control-expose-headers"), `${what}: no expose list`);
    if (expose !== null) {
      assert.equal(res.headers.get("access-control-expose-headers"), expose, what);
    }
    assert.ok(varyNames(res).includes("origin"), `${what}: Vary lacks Origin`);
  }

  const PATHS = [
    BASE,
    `${BASE}/act/pets`,
    `${BASE}/act/none`,
    `${BASE}/act/pets:feed`,
    DISCOVERY,
    `${BASE}/mcp`,
    `${BASE}/nothing`,
  ];

  describe(`CORS over HTTP (${a.name})`, () => {
    it("1: a preflight from a listed origin is 204 with that origin on every path under the base", async () => {
      const b = await boot();
      // The last path is one whose own OPTIONS is 404, so the 204 there is the helper's.
      assert.equal((await b.send(`${BASE}/nothing`, { method: "OPTIONS" })).status, 404);
      for (const p of PATHS) {
        const res = await b.preflight(p);
        assert.equal(res.status, 204, p);
        assert.equal(res.headers.get("access-control-allow-origin"), OK, p);
        assert.ok(varyNames(res).includes("origin"), `${p}: Vary lacks Origin`);
      }
    });

    for (const provider of ["refuse", "throw"] as const) {
      it(`2: a preflight is 204 when the provider would ${provider}, and reaches neither it nor a store`, async () => {
        const b = await boot({ provider });
        const before = [b.objects.calls.length, b.verbs.calls.length];
        for (const p of PATHS) assert.equal((await b.preflight(p)).status, 204, p);
        assert.equal(b.auth.calls, 0, "the provider was called");
        assert.deepEqual([b.objects.calls.length, b.verbs.calls.length], before);
        // The control: the counter moves for a request that does reach the core.
        await b.send(`${BASE}/act/pets`, { headers: { origin: OK } });
        assert.equal(b.auth.calls, 1);
      });
    }

    it("3: the preflight names each requested method", async () => {
      const b = await boot();
      for (const m of METHODS) {
        const res = await b.preflight(`${BASE}/act/pets`, OK, m);
        assert.ok(list(res.headers.get("access-control-allow-methods")).includes(m), m);
      }
    });

    for (const [name, features, tokens] of [
      ["neither HTTP verbs nor webhooks", undefined, []],
      ["HTTP verbs", "http", ["verb-http-handler"]],
      ["HTTP verbs and webhooks", "webhooks", ["verb-http-handler", "webhook-verification"]],
    ] as const) {
      it(`4, 5: with ${name}, both lists are the registry rows that discovery's features select`, async () => {
        const b = await boot(features ? { features } : {});
        const doc = (await (await b.send(DISCOVERY)).json()) as {
          service: { features: string[] };
        };
        const have = doc.service.features;
        // Guards the configuration, so the webhook and HTTP verb rows are really switched on and off.
        for (const t of ["verb-http-handler", "webhook-verification"]) {
          assert.equal(have.includes(t), (tokens as readonly string[]).includes(t), t);
        }
        const res = await b.preflight(`${BASE}/act/pets`);
        const allow = list(res.headers.get("access-control-allow-headers"));
        const expose = list(res.headers.get("access-control-expose-headers"));
        assert.deepEqual(sorted(allow), sorted(selected(REQUEST_FIELDS, have)));
        assert.deepEqual(sorted(expose), sorted(selected(RESPONSE_FIELDS, have)));
      });
    }

    it("the MCP request fields are allowed only while the facet is on, and the facet changes nothing else", async () => {
      const on = await boot();
      const off = await boot({ mcp: false });
      for (const p of [`${BASE}/mcp`, `${BASE}/act/pets`]) {
        const [a, b] = await Promise.all(
          [on, off].map(async (s) => {
            const res = await s.preflight(p, OK, "POST");
            assert.equal(res.status, 204, p);
            const {
              "access-control-allow-headers": allow,
              date: _,
              ...rest
            } = Object.fromEntries(res.headers);
            return { allow: list(allow ?? null), rest };
          }),
        );
        for (const f of MCP_REQUEST_FIELDS) assert.ok(!b?.allow.includes(f), `${p}: ${f}`);
        assert.deepEqual(a?.allow, [...(b?.allow ?? []), ...MCP_REQUEST_FIELDS], p);
        assert.deepEqual(a?.rest, b?.rest, p);
      }
    });

    it("exposes the measured field on a fresh call only to the authorized caller", async () => {
      const b = await boot({ compute: true });
      const path = `${BASE}/act/pets:cost`;
      const deploy = await b.send(`${BASE}/act/modules?verb=pets%3Acost&kind=action&exec=public`, {
        method: "POST",
        headers: { "content-type": "text/javascript" },
        body: "source",
      });
      assert.equal(deploy.status, 201, await deploy.clone().text());
      for (const sub of ["alice", "bob"]) {
        const res = await b.send(path, {
          method: "POST",
          headers: { origin: OK, prefer: "restact-compute-units", "x-sub": sub },
          body: "data",
        });
        assert.ok(
          list(res.headers.get("access-control-expose-headers")).includes("Restact-Compute-Units"),
        );
        assert.equal(res.headers.get("restact-compute-units"), sub === "alice" ? "12" : null);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), "data");
        if (sub === "alice") assert.equal(res.headers.get("cache-control"), "no-store");
      }
    });

    it("6: the origin and one expose list are on every status, refusals included", async () => {
      const b = await boot();
      const tag = (await b.send(`${BASE}/act/pets`)).headers.get("etag") ?? "";
      assert.ok(tag, "no ETag to revalidate");
      const cases: [number, string, Init][] = [
        [200, `${BASE}/act/pets`, {}],
        [200, `${BASE}/act/pets`, { method: "HEAD" }],
        [200, DISCOVERY, {}],
        [201, `${BASE}/act/pets/rex`, { method: "PUT", headers: JSON_TYPE, body: "{}" }],
        [304, `${BASE}/act/pets`, { headers: { "if-none-match": tag } }],
        [400, `${BASE}/act/pets/tom`, { method: "PUT", headers: JSON_TYPE, body: "{" }],
        [401, `${BASE}/act/pets`, { headers: { "x-sub": "refuse" } }],
        [
          403,
          `${BASE}/act/pets`,
          { method: "PUT", headers: { ...JSON_TYPE, "x-sub": "bob" }, body: "{}" },
        ],
        [404, `${BASE}/act/none`, {}],
        [405, `${BASE}/act/pets:feed`, { method: "POST" }],
        [413, `${BASE}/mcp`, { method: "POST", headers: JSON_TYPE, body: " ".repeat(1024) }],
        [503, `${BASE}/act/pets`, { headers: { "x-sub": "boom" } }],
      ];
      const expose = (await b.preflight(BASE)).headers.get("access-control-expose-headers");
      for (const [status, path, init] of cases) {
        const what = `${init.method ?? "GET"} ${path} ${status}`;
        const res = await b.send(path, { ...init, headers: { ...init.headers, origin: OK } });
        assert.equal(res.status, status, what);
        assertExposed(res, expose, what);
      }
    });

    it("7: a refusal or a throw from middleware behind the helper carries both fields", async () => {
      const b = await boot();
      for (const [status, path] of [
        [429, `${BASE}/act/limited`],
        [500, `${BASE}/act/boom`],
      ] as const) {
        const res = await b.send(path, { headers: { origin: OK } });
        assert.equal(res.status, status, path);
        assertExposed(res, null, path);
      }
      assert.equal(b.auth.calls, 0, "the core was reached, so the middleware did not answer");
    });

    it("8: a preflight with an unknown, repeated or malformed Host is the core's refusal", async () => {
      const b = await boot({ provider: "throw" });
      const own = `127.0.0.1:${b.srv.port}`;
      const send = (hosts: string[]) =>
        a.raw(b.srv.port, [
          `OPTIONS ${BASE}/act/pets HTTP/1.1`,
          ...hosts.map((h) => `Host: ${h}`),
          `Origin: ${OK}`,
          "Access-Control-Request-Method: PUT",
          "Connection: close",
        ]);
      // The control: the same request with a good Host is answered by the helper.
      const good = await send([own]);
      assert.equal(good.status, 204, good.head);
      assert.match(good.head, /^access-control-allow-origin:/im);
      for (const [status, hosts] of [
        [403, ["evil.example"]],
        [400, [own, "evil.example"]],
        [400, ["a b"]],
      ] as const) {
        const res = await send([...hosts]);
        assert.equal(res.status, status, `${hosts}: ${res.head}`);
        // The origin itself may be named, as on any refusal to a listed origin; the preflight grant may not.
        assert.doesNotMatch(res.head, /^access-control-allow-(methods|headers):/im, String(hosts));
      }
      assert.equal(b.auth.calls, 0);
    });

    it("9: an OPTIONS that is not a preflight keeps the core's status and Allow", async () => {
      const b = await boot();
      const bare = await boot({ helper: false });
      const path = `${BASE}/act/pets`;
      for (const [name, headers, listed] of [
        ["neither field", {}, false],
        ["Origin only", { origin: OK }, true],
        ["Access-Control-Request-Method only", { "access-control-request-method": "PUT" }, false],
      ] as [string, Record<string, string>, boolean][]) {
        const res = await b.send(path, { method: "OPTIONS", headers });
        const core = await bare.send(path, { method: "OPTIONS", headers });
        assert.ok(core.headers.get("allow"), "the core sends no Allow here");
        assert.equal(res.status, core.status, name);
        assert.equal(res.headers.get("allow"), core.headers.get("allow"), name);
        assert.ok(varyNames(res).includes("origin"), `${name}: the helper is not mounted`);
        if (listed) assertExposed(res, null, name);
        else assert.deepEqual(corsFields(res.headers), [], name);
      }
    });

    const UNLISTED = [
      "https://evil.example",
      "null",
      `${OK}, ${OK}`,
      `${OK}, https://evil.example`,
      "https://APP.example",
      "HTTPS://app.example",
      `${OK}:8443`,
      `${OK}:443`,
      "http://app.example",
    ];

    it("10: an unlisted origin gets no CORS field, on a preflight or on any other request", async () => {
      const b = await boot();
      const bare = await boot({ helper: false });
      const path = `${BASE}/act/pets`;
      for (const origin of UNLISTED) {
        for (const init of [
          { method: "OPTIONS", headers: preflightHeaders(origin) },
          { headers: { origin } },
        ] as Init[]) {
          const res = await b.send(path, init);
          const what = `${init.method ?? "GET"} from ${origin}`;
          assert.equal(res.status, (await bare.send(path, init)).status, what);
          assert.deepEqual(corsFields(res.headers), [], what);
          assert.ok(varyNames(res).includes("origin"), `${what}: the helper is not mounted`);
        }
      }
    });

    for (const [name, origins] of [
      ["absent", null],
      ["empty", []],
    ] as const) {
      it(`11: with origins ${name}, no origin gets a CORS field`, async () => {
        const b = await boot({ origins: origins && [...origins] });
        const path = `${BASE}/act/pets`;
        for (const origin of [OK, "null", b.srv.origin]) {
          const pre = await b.preflight(path, origin);
          assert.ok(pre.headers.get("allow"), `${origin}: not the core's OPTIONS`);
          for (const res of [pre, await b.send(path, { headers: { origin } })]) {
            assert.deepEqual(corsFields(res.headers), [], origin);
            assert.ok(varyNames(res).includes("origin"), "the helper is not mounted");
          }
        }
      });
    }

    const WRITES: [string, string, string | undefined][] = [
      ["PUT", `${BASE}/act/pets/rex`, "{}"],
      ["DELETE", `${BASE}/act/pets`, undefined],
      ["PATCH", `${BASE}/act/pets`, "{}"],
      ["POST", `${BASE}/act/pets:feed`, "{}"],
    ];

    // Without the helper this holds today; with it, the helper has not widened `origins`.
    for (const helper of [false, true]) {
      it(`12: an unsafe request from an unlisted origin is still 403 and changes nothing (helper: ${helper})`, async () => {
        const b = await boot({ helper });
        const before = await b.store.getObject("/pets");
        for (const [method, path, body] of WRITES) {
          const res = await b.send(path, {
            method,
            headers: { ...JSON_TYPE, origin: "https://evil.example" },
            body,
          });
          assert.equal(res.status, 403, method);
          assert.equal(((await res.json()) as { restact_code: string }).restact_code, "forbidden");
        }
        assert.deepEqual(await b.store.getObject("/pets"), before);
        assert.ok(!(await b.store.getObject("/pets/rex")), "the refused PUT was stored");
        assert.equal(b.auth.calls, 0);
      });
    }

    it("12: the same write from a listed origin is accepted, and the page can read the answer", async () => {
      const b = await boot();
      const res = await b.send(`${BASE}/act/pets/rex`, {
        method: "PUT",
        headers: { ...JSON_TYPE, origin: OK },
        body: "{}",
      });
      assert.equal(res.status, 201);
      assert.ok(await b.store.getObject("/pets/rex"));
      assertExposed(res, null, "PUT");
    });

    it("13: a credentialed request from a listed origin gets the origin and never Allow-Credentials", async () => {
      const b = await boot();
      const path = `${BASE}/act/pets`;
      for (const res of [
        await b.preflight(path),
        await b.send(path, {
          headers: { origin: OK, cookie: "s=1", authorization: "Bearer t" },
        }),
      ]) {
        // send() asserts that Allow-Credentials is absent.
        assert.equal(res.headers.get("access-control-allow-origin"), OK);
      }
    });

    it("14: Vary keeps every name the core sends and adds Origin once", async () => {
      const b = await boot();
      const bare = await boot({ helper: false });
      let names = 0;
      for (const [path, headers] of [
        [`${BASE}/act/pets`, {}],
        [DISCOVERY, {}],
        [`${BASE}/act/pets`, { "x-sub": "refuse" }],
        [`${BASE}/act/pets:feed`, {}],
        [`${BASE}/act/none`, {}],
      ] as [string, Record<string, string>][]) {
        for (const origin of [OK, "https://evil.example", undefined]) {
          const init = { headers: { ...headers, ...(origin ? { origin } : {}) } };
          const got = varyNames(await b.send(path, init));
          const core = varyNames(await bare.send(path, init));
          const what = `${path} ${origin}: ${got}`;
          names += core.length;
          for (const n of core) assert.ok(got.includes(n), `${what} lacks ${n}`);
          assert.equal(got.filter((n) => n === "origin").length, 1, what);
        }
      }
      assert.ok(names > 0, "the core sent no Vary at all, so nothing was compared");
    });

    it("15: a core wrapped by spreading behaves the same", async () => {
      const b = await boot({ wrap: (c) => ({ ...c }) });
      assert.equal((await b.preflight(`${BASE}/act/pets`)).status, 204);
      const res = await b.send(`${BASE}/act/pets`, { headers: { origin: OK } });
      assert.equal(res.status, 200);
      assertExposed(res, null, "GET");
    });

    it("16: without the helper no CORS field is sent", async () => {
      const b = await boot({ helper: false });
      const path = `${BASE}/act/pets`;
      for (const [res, status] of [
        [await b.preflight(path), 204],
        [await b.send(path, { headers: { origin: OK } }), 200],
        [await b.send(`${BASE}/act/none`, { headers: { origin: OK } }), 404],
      ] as const) {
        assert.equal(res.status, status);
        assert.deepEqual(corsFields(res.headers), []);
      }
    });
  });
}
