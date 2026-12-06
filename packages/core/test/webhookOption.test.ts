// ADR 0032 section 1: the `webhooks` option and its construction errors. Without the option the two deploy parameters
// are unknown. What the option turns on (the token, the pipeline) is in webhookToken.test.ts and webhookReplay.test.ts.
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
