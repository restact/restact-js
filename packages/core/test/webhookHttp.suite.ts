// Signed webhook deliveries (ADR 0032) through a real adapter, on the Node pool and a durable SQLite ledger.
// Hono and Express each pass their own mount; the scenarios are shared. A verb's run is counted from its log line, so a
// replay, a forgery and a flood are each proven not to have run it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type {
  Core,
  CoreOptions,
  Principal,
  SecretAnswer,
  SecretsOptions,
  WebhookAudit,
  WebhooksOptions,
} from "../src/index.ts";
import { createCore, memorySecrets } from "../src/index.ts";
import type { Scheme } from "../src/webhook.ts";
import { ensureAnchor } from "./helpers.ts";
import { KEY, listing } from "./webhook.helpers.ts";
import { signed, WRONG_KEY } from "./webhookDelivery.helpers.ts";

export const BASE = "/restact";
// A store opened on a database file; the caller supplies it so core's tests import no other package's source.
export type OpenStore = (file: string) => {
  store: Pick<CoreOptions, "objects" | "verbs" | "artifacts"> & {
    ledger: WebhooksOptions["ledger"];
  };
  close(): void;
};
export type Mount = (core: Core) => Promise<{ origin: string; close(): Promise<void> }>;

const SCHEMES: Scheme[] = ["github", "stripe", "slack", "standard-webhooks"];
const REF = "/vault/db";
const route = (s: Scheme) => `hook/${s}:recv`;
const who = (sub: string | null): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});
const now = () => Math.floor(Date.now() / 1000);
const body = (s: string) => new TextEncoder().encode(s);
// The verb logs once per run and echoes what it was given, so the verified bytes are visible in the answer.
const VERB = `function handle(i) { log("webhook-ran"); return { body: "got:" + String(i) }; }`;

// One database file, one secrets backend, one run log and one audit log that outlive a core, as a host's restart
// keeps them.
function durable(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "restact-wh-"));
  const stops: (() => Promise<void>)[] = [];
  // Hooks run in registration order, so one hook stops every core before the directory goes.
  t.after(async () => {
    const errors: unknown[] = [];
    for (const stop of stops) {
      try {
        await stop();
      } catch (e) {
        errors.push(e);
      }
    }
    rmSync(dir, { recursive: true, force: true });
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "teardown failed");
  });
  const file = join(dir, "restact.db");
  const backend = memorySecrets();
  const lines: string[] = [];
  const audit: WebhookAudit[] = [];
  const reasons = () => audit.map((a) => a.reason);
  const runs = () => lines.filter((l) => l.includes("webhook-ran")).length;
  return { file, backend, lines, runs, audit, reasons, stops };
}
type Durable = ReturnType<typeof durable>;

async function boot(
  mount: Mount,
  open: OpenStore,
  d: Durable,
  webhooks: Partial<WebhooksOptions> = {},
  secrets: SecretsOptions = { mounts: ["vault/{id}"], backend: d.backend },
) {
  const { store: s, close: closeStore } = open(d.file);
  let pool: Awaited<ReturnType<typeof makePool>> | undefined;
  let srv: Awaited<ReturnType<Mount>> | undefined;
  let down = false;
  // Registered before anything below can throw, so the store handle is closed on a failed boot; each part stops even
  // when an earlier one throws.
  const stop = async () => {
    if (down) return;
    down = true;
    try {
      await srv?.close();
    } finally {
      try {
        await pool?.close();
      } finally {
        closeStore();
      }
    }
  };
  d.stops.push(stop);
  pool = await makePool({ onLog: (e: { line: string }) => d.lines.push(e.line) });
  const core = createCore({
    basePath: BASE,
    runner: pool as never,
    etagKey: "k".repeat(32),
    objects: s.objects,
    verbs: s.verbs,
    artifacts: s.artifacts,
    httpVerbs: {},
    secrets,
    webhooks: { ledger: s.ledger, audit: (r: WebhookAudit) => d.audit.push(r), ...webhooks },
    principal: {
      configured: true,
      identityFields: ["authorization"],
      challenge: 'Bearer realm="restact"',
      authenticate: (req: Request) => Promise.resolve({ principal: who(req.headers.get("x-as")) }),
    },
  } as unknown as CoreOptions);
  srv = await mount(core);
  const origin = srv.origin;
  const call = (path: string, init: RequestInit = {}) => fetch(`${origin}${BASE}${path}`, init);
  const alice = (path: string, init: RequestInit = {}) =>
    call(path, { ...init, headers: { "x-as": "alice", ...init.headers } });

  // One gated receiver, deployed as alice.
  async function receiver(s: Scheme) {
    await ensureAnchor((p, i) => alice(p, i), route(s));
    const q = new URLSearchParams({
      verb: route(s),
      kind: "action",
      http: "true",
      exec: "public",
      produces: "text/plain",
      verify: s,
      verify_secret: REF,
    });
    return alice(`/act/modules?${q}`, {
      method: "POST",
      headers: { "content-type": "text/javascript" },
      body: VERB,
    });
  }

  // The secret reference and one gated receiver per scheme, all as alice.
  async function setUp(schemes: Scheme[] = SCHEMES) {
    const json = { "content-type": "application/json" };
    const put = await alice(`/act${REF}`, {
      method: "PUT",
      headers: json,
      body: JSON.stringify({
        verifiers: listing(...schemes.map((s) => ({ route: route(s), owner: "alice" }))),
      }),
    });
    assert.ok(put.status < 300, await put.clone().text());
    const sealed = await alice(`/act${REF}:seal`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ value: KEY }),
    });
    assert.equal(sealed.status, 200, await sealed.clone().text());
    for (const s of schemes) {
      const res = await receiver(s);
      assert.equal(res.status, 201, await res.clone().text());
    }
  }

  // A delivery: no credential, the scheme's signature fields over `payload`, signed with `key` unless `headers` is
  // given.
  const deliver = (
    s: Scheme,
    payload: string,
    o: {
      key?: string;
      t?: number;
      id?: string;
      headers?: Record<string, string>;
      sign?: string;
    } = {},
  ) =>
    call(`/act/${route(s)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(o.headers ??
          signed(s, o.key ?? KEY, body(o.sign ?? payload), {
            t: o.t ?? now(),
            id: o.id ?? "msg_1",
          })),
      },
      body: payload,
    });
  return { call, alice, receiver, setUp, deliver, stop };
}

const problem = async (res: Response, status: number, code: string) => {
  const text = await res.text();
  assert.equal(res.status, status, text);
  assert.equal((JSON.parse(text) as { restact_code?: string }).restact_code, code, text);
  return JSON.parse(text) as { detail?: string };
};

export function webhookHttpSuite(label: string, mount: Mount, open: OpenStore) {
  describe(`${label}: signed webhook deliveries over HTTP`, () => {
    for (const s of SCHEMES) {
      it(`${s}: a signed delivery reaches the verb, which sees the body, and answers 200`, async (t) => {
        const d = durable(t);
        const h = await boot(mount, open, d);
        await h.setUp([s]);
        // Whitespace and raw UTF-8 are signed as sent, so an adapter that re-encodes or reformats the body fails.
        const payload = '{ "event" : "ping",\n  "name": "Zoë ☃ 日本" }';
        const res = await h.deliver(s, payload);
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(await res.text(), `got:${payload}`);
        assert.deepEqual(d.reasons(), [], "an accepted delivery is not audited");
        assert.equal(d.runs(), 1, "the verb ran once");
      });
    }

    for (const s of SCHEMES) {
      it(`${s}: the same delivery after a restart is a replay and the verb does not run again`, async (t) => {
        const d = durable(t);
        const first = await boot(mount, open, d);
        await first.setUp([s]);
        const at = now();
        assert.equal((await first.deliver(s, '{"n":1}', { t: at })).status, 200);
        assert.equal(d.runs(), 1);
        await first.stop();

        const second = await boot(mount, open, d);
        const again = await second.deliver(s, '{"n":1}', { t: at });
        assert.equal(again.status, 200, await again.clone().text());
        assert.equal(again.headers.get("restact-webhook-replay"), "1", "answered as a replay");
        assert.equal(await again.text(), "", "a replay carries no verb output");
        assert.equal(d.runs(), 1, "the verb ran once across both cores");
        assert.deepEqual(d.reasons(), ["replay"]);
        // The control: a different delivery on the reopened ledger still runs, so the replay was the ledger's answer.
        assert.equal((await second.deliver(s, '{"n":2}', { t: at })).status, 200);
        assert.equal(d.runs(), 2);
      });
    }

    describe("with the host's own secret lookup and no mount", () => {
      it("a delivery is verified with the host's value, and a refusal stops a deploy and the next delivery", async (t) => {
        const d = durable(t);
        let answer: SecretAnswer = { refuse: "denied" };
        const asked: string[] = [];
        const resolve = (q: { name: string; principal: Principal; use: { route: string } }) => {
          asked.push(`${q.name} ${q.principal.sub} ${q.use.route}`);
          return answer;
        };
        const h = await boot(mount, open, d, {}, { resolve });
        await problem(await h.receiver("github"), 403, "secret-denied");
        answer = { refuse: "not-bound" };
        await problem(await h.receiver("github"), 403, "secret-not-bound");

        answer = { value: KEY };
        const deployed = await h.receiver("github");
        assert.equal(deployed.status, 201, await deployed.clone().text());
        const res = await h.deliver("github", '{"n":1}');
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(await res.text(), 'got:{"n":1}');

        answer = { refuse: "denied" };
        await problem(await h.deliver("github", '{"n":2}'), 503, "unavailable");
        assert.equal(d.runs(), 1);
        assert.deepEqual(d.reasons(), ["secret-denied"]);
        assert.deepEqual(asked, Array(5).fill(`vault/db alice ${route("github")}`));

        for (const path of ["/secrets", "/secrets/vault/db"]) {
          await problem(await h.alice(path), 404, "not-found");
        }
      });
    });

    describe("a forged delivery is refused and the verb does not run", () => {
      for (const s of SCHEMES) {
        it(`${s}: a wrong secret, a tampered body and a missing signature are 403 signature-invalid`, async (t) => {
          const d = durable(t);
          const h = await boot(mount, open, d);
          await h.setUp([s]);
          const wrong = await problem(
            await h.deliver(s, '{"a":1}', { key: WRONG_KEY }),
            403,
            "signature-invalid",
          );
          assert.match(String(wrong.detail), /does not match/);
          await problem(
            await h.deliver(s, '{"a":2}', { sign: '{"a":1}' }),
            403,
            "signature-invalid",
          );
          await problem(await h.deliver(s, '{"a":1}', { headers: {} }), 403, "signature-invalid");
          // A caller's credential is no substitute for the signature.
          const bearer = await h.call(`/act/${route(s)}`, {
            method: "POST",
            headers: { "x-as": "alice", "content-type": "application/json" },
            body: '{"a":1}',
          });
          await problem(bearer, 403, "signature-invalid");
          assert.equal(d.runs(), 0, "no forged delivery ran the verb");
          // A second mismatch inside the throttle window is refused as rate-limited, still 403.
          assert.deepEqual(d.reasons(), [
            "mismatch",
            "rate-limited",
            "missing-header",
            "missing-header",
          ]);
          assert.equal(
            (await h.deliver(s, '{"a":1}')).status,
            200,
            "the genuine delivery still runs",
          );
          assert.equal(d.runs(), 1);
        });
      }

      for (const s of ["stripe", "slack", "standard-webhooks"] as const) {
        it(`${s}: a stale timestamp, correctly signed, is 403 signature-invalid`, async (t) => {
          const d = durable(t);
          const h = await boot(mount, open, d);
          await h.setUp([s]);
          const stale = await problem(
            await h.deliver(s, '{"a":1}', { t: now() - 3600 }),
            403,
            "signature-invalid",
          );
          assert.match(String(stale.detail), /stale/i);
          assert.deepEqual(d.reasons(), ["stale-timestamp"]);
          assert.equal(d.runs(), 0);
        });
      }
    });

    describe("a flood", () => {
      it("past deliveriesPerDay is 429 quota, the verb stops running and the server keeps serving", async (t) => {
        const d = durable(t);
        const h = await boot(mount, open, d, { deliveriesPerDay: 3 });
        await h.setUp(["github"]);
        const statuses: number[] = [];
        for (let i = 0; i < 8; i++) {
          const res = await h.deliver("github", `{"i":${i}}`);
          statuses.push(res.status);
          if (res.status !== 200) await problem(res, 429, "quota");
        }
        assert.deepEqual(statuses, [200, 200, 200, 429, 429, 429, 429, 429]);
        assert.equal(d.runs(), 3, "refused deliveries did not run");
        assert.deepEqual(d.reasons(), ["quota", "quota", "quota", "quota", "quota"]);
        const other = await h.alice(`/act${REF}`);
        assert.equal(other.status, 200, "an unrelated request is still served");
      });

      it("past the ledger caps is 503 unavailable, and the server keeps serving", async (t) => {
        const d = durable(t);
        const h = await boot(mount, open, d, { caps: { ownerCount: 2 } });
        await h.setUp(["github"]);
        assert.equal((await h.deliver("github", '{"i":0}')).status, 200);
        assert.equal((await h.deliver("github", '{"i":1}')).status, 200);
        for (let i = 2; i < 5; i++) {
          await problem(await h.deliver("github", `{"i":${i}}`), 503, "unavailable");
        }
        assert.equal(d.runs(), 2, "a delivery the ledger could not hold did not run");
        assert.deepEqual(
          d.reasons(),
          ["guard-full", "guard-full", "guard-full"],
          "the cap, not a ledger failure",
        );
        assert.equal((await h.alice(`/act${REF}`)).status, 200);
      });
    });
  });
}
