// ADR 0032 section 1: the `webhooks` option and its construction errors, and what stays true while no pipeline exists
// (the token is not advertised and a gated verb is held 501). Without the option the two deploy parameters are unknown.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryLedger } from "../src/index.ts";
import { assertProblem } from "./helpers.ts";
import {
  dep,
  durableLedger,
  metaOf,
  PATH,
  putRef,
  ROUTE,
  refused,
  whRig,
} from "./webhook.helpers.ts";

const MAX_INPUT = 12 * 1024 * 1024;
const ledger = () => durableLedger();
const names = (cause: RegExp) => (e: unknown) => e instanceof TypeError && cause.test(e.message);

describe("createCore refuses a half-on webhooks option with a TypeError naming the cause (section 1)", () => {
  const cases: [string, () => unknown, RegExp][] = [
    [
      "httpVerbs absent",
      () => whRig({ httpVerbs: false, webhooks: { ledger: ledger() } }),
      /httpVerbs/,
    ],
    ["secrets absent", () => whRig({ secrets: null, webhooks: { ledger: ledger() } }), /secrets/],
    [
      "a ledger that is not durable",
      () => whRig({ webhooks: { ledger: memoryLedger() } }),
      /durable/,
    ],
    ["no ledger", () => whRig({ webhooks: {} }), /ledger/],
    ["webhooks that is not an object", () => whRig({ webhooks: "on" }), /webhooks/],
    ["webhooks that is an array", () => whRig({ webhooks: [] }), /webhooks/],
  ];
  for (const [name, mk, cause] of cases) {
    it(name, () => assert.throws(mk, names(cause)));
  }

  const bad: [string, Record<string, unknown>, RegExp][] = [
    ["maxBytes 0", { maxBytes: 0 }, /maxBytes/],
    ["maxBytes 1.5", { maxBytes: 1.5 }, /maxBytes/],
    ["maxBytes over the 12 MiB ceiling", { maxBytes: MAX_INPUT + 1 }, /maxBytes/],
    ["maxBytes a string", { maxBytes: "1024" }, /maxBytes/],
    ["deliveriesPerDay 0", { deliveriesPerDay: 0 }, /deliveriesPerDay/],
    ["deliveriesPerDay 1.5", { deliveriesPerDay: 1.5 }, /deliveriesPerDay/],
    ["deliveriesPerDay beyond a safe integer", { deliveriesPerDay: 2 ** 53 }, /deliveriesPerDay/],
    ["deliveriesPerDay a string", { deliveriesPerDay: "9" }, /deliveriesPerDay/],
    ["audit that is not a function", { audit: "console" }, /audit/],
  ];
  for (const [name, extra, cause] of bad) {
    it(name, () => {
      assert.throws(() => whRig({ webhooks: { ledger: ledger(), ...extra } }), names(cause));
    });
  }

  const good: [string, Record<string, unknown>][] = [
    ["a durable ledger alone", {}],
    ["maxBytes at the ceiling", { maxBytes: MAX_INPUT }],
    ["maxBytes of 1", { maxBytes: 1 }],
    ["deliveriesPerDay of 1", { deliveriesPerDay: 1 }],
    ["an audit function", { audit: () => {} }],
  ];
  for (const [name, extra] of good) {
    it(`${name} constructs`, () => {
      assert.doesNotThrow(() => whRig({ webhooks: { ledger: ledger(), ...extra } }));
    });
  }
});

describe("without the option, verify and verify_secret are unrecognized parameters", () => {
  const named = (b: Record<string, unknown>, param: string) =>
    (b.errors as { source?: { parameter?: string } }[] | undefined)?.some(
      (e) => e.source?.parameter === param,
    ) === true;

  it("verify is 400 invalid-input naming verify, and nothing is deployed", async () => {
    const r = whRig({ webhooks: null });
    await putRef(r);
    const b = await refused(r, await dep(r), 400, "invalid-input");
    assert.ok(named(b, "verify"), JSON.stringify(b));
    assert.match(String(b.detail), /unrecognized parameter verify/);
  });

  it("verify_secret alone is 400 invalid-input naming verify_secret, and nothing is deployed", async () => {
    const r = whRig({ webhooks: null });
    await putRef(r);
    const b = await refused(r, await dep(r, { over: { verify: undefined } }), 400, "invalid-input");
    assert.ok(named(b, "verify_secret"), JSON.stringify(b));
  });
});

describe("with the option, a gated verb is held until the token is advertised", () => {
  it("deploys 201, is 501 unsupported-feature naming webhook-verification, and is absent from discovery", async () => {
    const r = whRig();
    await putRef(r);
    const res = await dep(r);
    assert.equal(res.status, 201, await res.clone().text());
    const hit = await r.call("POST", PATH, { as: null, body: "x" });
    const b = await assertProblem(hit, 501, "unsupported-feature");
    assert.match(String(b.detail), /webhook-verification/);

    const target = "/restact/.well-known/restact";
    const doc = (await (
      await r.core.fetch(
        new Request(`http://localhost${target}`, { headers: { "x-as": "alice" } }),
        {},
        target,
      )
    ).json()) as {
      service: { features: string[]; httpVerbs?: { webhookSchemes?: unknown } };
      verbs?: { route: string }[];
    };
    assert.ok(!doc.service.features.includes("webhook-verification"));
    assert.equal(doc.service.httpVerbs?.webhookSchemes, undefined);
    assert.ok(!(doc.verbs ?? []).some((v) => v.route.replace(/^\//, "") === ROUTE));
    assert.equal(
      typeof (await metaOf(r)).httpVerb,
      "object",
      "the record is stored and shown by meta",
    );
  });
});
