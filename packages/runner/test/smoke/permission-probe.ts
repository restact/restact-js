// Run by pool-child.ts as a separate process, with or without --allow-run: one call through a pool, then what came
// back, as one JSON line. The pool is the only code here that can need the permission.
import { createPool } from "../../src/node/index.ts";

const texts: string[] = [];
let ok = false;
try {
  const pool = createPool({
    size: 1,
    maxWorkers: 1,
    onEvent: (e) => texts.push(JSON.stringify(e)),
  });
  const o = await pool.invoke("function invoke(input) { return 'up'; }", new Uint8Array(), {
    deadlineMs: 8_000,
  });
  ok = o.ok;
  texts.push(JSON.stringify(o));
  await pool.close();
} catch (e) {
  texts.push(String(e));
}
console.log(`RESULT ${JSON.stringify({ ok, texts })}`);
process.exit(0);
