// A host failure ends the invocation for every import, result-typed or not: the verb's catch does not run, so it
// cannot log or loop after the call. An embedder's `{code, message}` refusal stays a catchable err. Both drivers.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Imports, LogEntry, Outcome } from "./contract.ts";
import { busy, bytes, fail, makeRunner, ok, text, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const D = 30_000;
type Call = (
  src: string,
  imports: Imports,
  onLog: (e: LogEntry) => void,
  ms?: number,
) => Promise<Outcome<Uint8Array>>;
const drivers: { name: string; make: () => Promise<{ call: Call; close(): Promise<void> }> }[] = [
  {
    name: "in process",
    make: async () => {
      const r = await makeRunner();
      return {
        call: (src, imports, onLog, ms) =>
          r.invoke(src, bytes(""), { deadlineMs: ms ?? D, imports, onLog, http: true }),
        close: () => r.close(),
      };
    },
  },
  {
    name: "pool",
    make: async () => {
      const p = await makePool();
      return {
        call: (src, imports, onLog, ms) =>
          p.invoke(src, bytes(""), { deadlineMs: ms ?? D, imports, onLog, http: true }),
        close: () => p.close(),
      };
    },
  },
];

const boom = () => {
  throw new Error("host bug");
};
const cases: [string, string, Imports][] = [
  ["object.set", "obj.set('k', 'v')", { object: { set: boom } }],
  ["request.header", "request.header('x')", { request: { header: boom } }],
  ["response.setStatus", "response.setStatus(201)", { response: { setStatus: boom } }],
];

for (const d of drivers) {
  for (const [name, call, imports] of cases) {
    test(`${d.name}: a host failure in ${name} ends the invocation, the verb's catch does not run`, async () => {
      const { call: run, close } = await d.make();
      try {
        const lines: string[] = [];
        const e = fail(
          await run(
            verb(`try { ${call} } catch (e) { log('caught') } return 'ran'`),
            imports,
            (l) => lines.push(l.line),
          ),
        );
        assert.equal(e.code, "host-error");
        assert.equal(e.minted, true);
        assert.ok(
          !lines.some((l) => l.includes("caught")),
          `the catch ran: ${JSON.stringify(lines)}`,
        );
      } finally {
        await close();
      }
    });

    test(`${d.name}: a refusal from ${name} is still caught by the verb`, async () => {
      const { call: run, close } = await d.make();
      try {
        const [iface, fn] = name.split(".") as [string, string];
        const refused: Imports = {
          [iface]: {
            [fn]: () => {
              throw { code: "invalid-input", message: "no" };
            },
          },
        };
        const o = await run(
          verb(`try { ${call} } catch (e) { return 'caught' } return 'ran'`),
          refused,
          () => {},
        );
        assert.equal(text(ok(o)), "caught");
      } finally {
        await close();
      }
    });
  }

  test(`${d.name}: a deadline passed inside an import ends the invocation, the verb's catch does not run`, async () => {
    const { call: run, close } = await d.make();
    try {
      const lines: string[] = [];
      const slow = {
        object: {
          set: () => {
            busy(600);
          },
        },
      };
      const e = fail(
        await run(
          verb("try { obj.set('k', 'v') } catch (e) { log('caught') } return 'ran'"),
          slow,
          (l) => lines.push(l.line),
          300,
        ),
      );
      assert.equal(e.code, "timeout");
      assert.ok(
        !lines.some((l) => l.includes("caught")),
        `the catch ran: ${JSON.stringify(lines)}`,
      );
    } finally {
      await close();
    }
  });
}
