// Runs one unbounded-loop scenario and prints {code, minted, ms}. It lives in a child process because an
// unfixed in-process loop is synchronous: it would hang the test runner past any test timeout.
import { bytes, makeRunner, verb } from "../invoke-helpers.ts";

const scenarios: Record<string, string> = {
  "clock-loop": "for (;;) Date.now()",
  "host.log-loop": "for (;;) log('x')",
};
const body = scenarios[process.argv[2] ?? ""];
if (!body) throw new Error(`unknown scenario ${process.argv[2]}`);

const r = await makeRunner();
const t0 = performance.now();
const o = await r.invoke(verb(body), bytes(""), { deadlineMs: 200 });
const ms = performance.now() - t0;
console.log(JSON.stringify(o.ok ? { ok: true, ms } : { ...o.error, ms }));
