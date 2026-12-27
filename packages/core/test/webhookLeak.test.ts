// ADR 0032 threat model: the key, the MAC and the body reach no response, audit record or console line.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertNoQuote } from "./leak.helpers.ts";
import {
  bindRef,
  type DRig,
  deliver,
  dRig,
  isRefusal,
  KEYS,
  LEAK,
  macOf,
  REF,
  SCHEMES,
  signed,
  WRONG_KEY,
} from "./webhookDelivery.helpers.ts";

const MARK = "BODY-MARKER-91c2";
const body = new TextEncoder().encode(MARK);

type Fault = [string, (r: DRig) => Promise<void>, Parameters<typeof deliver>[1]];
const FAULTS: Fault[] = [
  ["a mismatch", async () => {}, { key: WRONG_KEY }],
  ["a missing field", async () => {}, { headers: {} }],
  ["a wrong route", async () => {}, { path: "a/other" }],
  ["an oversized body", async () => {}, { length: 10_000 }],
  ["an unbound reference", (r) => bindRef(r, { verifiers: "[]" }), {}],
  ["an unreadable reference", (r) => bindRef(r, { policy: { read: ["role:x"] } }), {}],
  [
    "a backend that throws with the key in its message",
    async (r) => {
      r.flags.failResolve = true;
    },
    {},
  ],
  ["a short key", (r) => bindRef(r, { key: "short" }), { key: "short" }],
];

describe("nothing secret reaches a response, an audit record or the console", () => {
  for (const scheme of SCHEMES) {
    for (const sink of [true, false]) {
      for (const [name, arrange, d] of FAULTS) {
        it(`${scheme}, ${sink ? "sink" : "console"}: ${name}`, async () => {
          const warn = mock.method(console, "warn", () => {});
          try {
            const r = await dRig({ scheme, sink });
            await bindRef(r);
            await arrange(r);
            const { out } = await deliver(r, { body, ...d });
            assert.ok(isRefusal(out));
            const mac = macOf(scheme, KEYS[scheme], body);
            const forged = macOf(scheme, d?.key ?? WRONG_KEY, body);
            const seen = [
              await out.text(),
              JSON.stringify(r.audits),
              warn.mock.calls.map((c) => c.arguments.join(" ")).join("\n"),
            ].join("\n");
            for (const secret of [
              LEAK,
              MARK,
              mac.toString("hex"),
              mac.toString("base64"),
              forged.toString("hex"),
              forged.toString("base64"),
              signed(scheme, KEYS[scheme], body)[
                Object.keys(signed(scheme, KEYS[scheme], body))[0] as string
              ] as string,
            ]) {
              assert.ok(!seen.includes(secret), `${name} leaked ${secret.slice(0, 12)}`);
            }
            assertNoQuote([seen], KEYS[scheme], "the key");
            assertNoQuote([seen], WRONG_KEY, "the forger's key");
            assert.ok(!seen.includes(REF), `${name} named the reference path`);
            const key = d?.key ?? KEYS[scheme];
            const decoded = Buffer.from(key.replace(/^whsec_/, ""), "base64").length;
            for (const n of new Set([
              KEYS[scheme].length,
              key.length,
              decoded,
              Buffer.byteLength(key),
            ])) {
              assert.ok(!new RegExp(`\\b${n}\\b`).test(seen), `${name} carried a key length, ${n}`);
            }
          } finally {
            warn.mock.restore();
          }
        });
      }
    }
  }
});
